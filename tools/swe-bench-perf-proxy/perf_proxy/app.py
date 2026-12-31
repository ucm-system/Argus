"""FastAPI application for the transparent streaming LLM performance proxy."""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse

from . import __version__
from .config import ProxyConfig
from .metrics import MetricsRegistry
from .observers import ObserverState, build_record, parse_sse_json
from .sse import SSEParser
from .store import FILTER_KEYS, TraceStore
from .tokenizer import load_tokenizer_counter

logger = logging.getLogger("swebench_perf_proxy")

HOP_BY_HOP = {
    "connection",
    "content-length",
    "content-encoding",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}


def classify_api(path: str) -> str:
    p = path.rstrip("/").lower()
    if p.endswith("/chat/completions"):
        return "openai_chat"
    if p.endswith("/responses"):
        return "openai_responses"
    if p.endswith("/completions"):
        return "openai_completions"
    if p.endswith("/messages"):
        return "anthropic_messages"
    if p.endswith("/models"):
        return "models"
    return "other"


def split_route(path: str) -> tuple[str, str]:
    """Return (route_token, forwarded_path). ``/r/<token>/v1/...`` strips prefix."""
    if path.startswith("/r/"):
        parts = path.split("/", 3)
        if len(parts) >= 3 and parts[2]:
            token = parts[2]
            rest = parts[3] if len(parts) > 3 else ""
            return token, "/" + rest
    return "", path or "/"


def _response_headers(response: httpx.Response, request_id: str) -> list[tuple[str, str]]:
    result: list[tuple[str, str]] = []
    has_type = False
    for key, value in response.headers.multi_items():
        lower = key.lower()
        if lower in HOP_BY_HOP or lower == "x-request-id":
            continue
        if lower == "content-type":
            has_type = True
        result.append((key, value))
    if not has_type:
        result.append(("content-type", "application/json"))
    result.append(("x-request-id", request_id))
    return result


def _extract_request_text(payload: dict[str, Any]) -> str:
    """Extract prompt text from OpenAI/Anthropic request JSON for tokenizer fallback."""
    parts: list[str] = []
    system = payload.get("system")
    if isinstance(system, str) and system:
        parts.append(system)
    messages = payload.get("messages")
    if isinstance(messages, list):
        for msg in messages:
            if not isinstance(msg, dict):
                continue
            content = msg.get("content")
            if isinstance(content, str) and content:
                parts.append(content)
            elif isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and isinstance(item.get("text"), str):
                        parts.append(item["text"])
            tool_calls = msg.get("tool_calls")
            if isinstance(tool_calls, list):
                for tc in tool_calls:
                    if isinstance(tc, dict):
                        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                        if isinstance(fn.get("name"), str):
                            parts.append(fn["name"])
                        if isinstance(fn.get("arguments"), str):
                            parts.append(fn["arguments"])
    prompt = payload.get("prompt")
    if isinstance(prompt, str) and prompt:
        parts.append(prompt)
    inp = payload.get("input")
    if isinstance(inp, str) and inp:
        parts.append(inp)
    return "\n".join(parts)


def _request_headers(request: Request, config: ProxyConfig) -> dict[str, str]:
    headers: dict[str, str] = {}
    for key, value in request.headers.items():
        lower = key.lower()
        if lower in HOP_BY_HOP or lower in {"host", "accept-encoding", "x-swe-proxy-token"}:
            continue
        if lower.startswith("x-swe-"):
            # Internal identity headers are consumed by the proxy, not sent upstream.
            continue
        headers[key] = value
    # Avoid compressed response forwarding headers/bytes mismatch.
    headers["accept-encoding"] = "identity"
    if config.upstream_authorization:
        headers["authorization"] = config.upstream_authorization
    return headers


def create_app(config: ProxyConfig, *, http_client: httpx.AsyncClient | None = None) -> FastAPI:
    config.validate()
    config.ensure_dirs()
    store = TraceStore(config.data_dir + "/requests.jsonl")
    metrics = MetricsRegistry()
    tokenizer = load_tokenizer_counter(config.tokenizer_path) if config.tokenizer_path else None
    own_client = http_client is None
    client = http_client or httpx.AsyncClient(
        limits=httpx.Limits(max_connections=config.max_connections, max_keepalive_connections=50),
        timeout=httpx.Timeout(
            config.read_timeout_seconds,
            connect=config.connect_timeout_seconds,
            write=config.write_timeout_seconds,
            pool=config.pool_timeout_seconds,
        ),
        trust_env=False,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            yield
        finally:
            if own_client:
                await client.aclose()

    app = FastAPI(title="swe-bench-perf-proxy", version=__version__, lifespan=lifespan)
    app.state.config = config
    app.state.store = store
    app.state.metrics = metrics
    app.state.client = client

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "service": "swe-bench-perf-proxy", "version": __version__}

    @app.get("/readyz")
    async def readyz() -> dict[str, Any]:
        return {"status": "ready", "version": __version__}

    @app.get("/metrics", response_class=PlainTextResponse)
    async def prometheus_metrics() -> str:
        return metrics.render()

    @app.get("/v1/summaries")
    async def summaries(request: Request) -> dict[str, Any]:
        if not _summary_authorized(request, config):
            return JSONResponse(status_code=401, content={"error": {"message": "invalid proxy token"}})
        filters = {key: value for key, value in request.query_params.items() if key in FILTER_KEYS and value}
        return store.summarize(filters)

    @app.get("/v1/requests")
    async def perf_requests(request: Request) -> Any:
        if not _summary_authorized(request, config):
            return JSONResponse(status_code=401, content={"error": {"message": "invalid proxy token"}})
        filters = {key: value for key, value in request.query_params.items() if key in FILTER_KEYS and value}
        records = [
            rec
            for rec in store.records()
            if all(str(rec.get(key)) == value for key, value in filters.items())
        ]
        return {"filters": filters, "count": len(records), "records": records}

    def _summary_authorized(request: Request, cfg: ProxyConfig) -> bool:
        if not cfg.proxy_auth_token:
            return True
        return hmac.compare_digest(request.headers.get("x-swe-proxy-token", ""), cfg.proxy_auth_token)

    @app.api_route(
        "/{full_path:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    )
    async def forward(full_path: str, request: Request) -> Any:
        started_perf = time.perf_counter()
        request_id = uuid.uuid4().hex
        original_path = request.url.path or "/"
        route_token, fwd_path = split_route(original_path)
        api = classify_api(fwd_path)
        context = config.context_for(route_token, request.headers)
        metrics.request_started(api)

        model = ""
        stream_requested = False
        body = b""
        request_text: str | None = None
        finished_local = {"done": False}

        def emit(
            state: ObserverState,
            finished_perf: float,
            *,
            status: int,
            error_type: str | None = None,
            response_bytes: int = 0,
            stream_chunk_count: int = 0,
        ) -> dict[str, Any]:
            rec = build_record(
                state,
                started_perf=started_perf,
                finished_perf=finished_perf,
                request_id=request_id,
                route_token=route_token,
                context=context,
                method=request.method,
                path=fwd_path,
                api=api,
                stream_requested=stream_requested,
                status=status,
                error_type=error_type or "",
                request_bytes=len(body),
                response_bytes=response_bytes,
                stream_chunk_count=stream_chunk_count,
                tokenizer=tokenizer,
                request_text=request_text,
            )
            finished_local["done"] = True
            store.append(rec)
            metrics.record(rec)
            return rec

        def local_error(state: ObserverState, status: int, error_type: str, message: str) -> JSONResponse:
            emit(state, time.perf_counter(), status=status, error_type=error_type)
            return JSONResponse(
                status_code=status,
                content={"error": {"message": message, "type": error_type, "request_id": request_id}},
            )

        state = ObserverState(api=api, stream=False, started_perf=started_perf, model=model)
        try:
            if config.proxy_auth_token and not hmac.compare_digest(
                request.headers.get("x-swe-proxy-token", ""), config.proxy_auth_token
            ):
                return local_error(state, 401, "proxy_auth_failed", "invalid proxy token")

            content_length = request.headers.get("content-length")
            if content_length and content_length.isdigit() and int(content_length) > config.max_request_bytes:
                return local_error(state, 413, "request_too_large", "request body too large")
            if request.method not in {"GET", "HEAD", "OPTIONS"}:
                body = await request.body()
                if len(body) > config.max_request_bytes:
                    return local_error(state, 413, "request_too_large", "request body too large")
            if body:
                try:
                    value = json.loads(body.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    value = None
                if isinstance(value, dict):
                    if isinstance(value.get("model"), str):
                        model = value["model"]
                        state.model = model
                    stream_requested = bool(value.get("stream", False))
                    if tokenizer is not None:
                        request_text = _extract_request_text(value)

            upstream_url = config.upstream_url.rstrip("/") + fwd_path
            if request.url.query:
                upstream_url += "?" + request.url.query
            request_headers = _request_headers(request, config)
            try:
                upstream_request = client.build_request(
                    request.method,
                    upstream_url,
                    headers=request_headers,
                    content=body if body else None,
                )
                upstream_response = await client.send(upstream_request, stream=True)
            except httpx.TimeoutException:
                return local_error(state, 504, "timeout", "upstream request timed out")
            except httpx.RequestError:
                return local_error(state, 502, "network", "upstream request failed")
            except Exception:
                logger.exception("failed to open upstream request")
                return local_error(state, 502, "proxy_connect_error", "upstream request failed")

            content_type = upstream_response.headers.get("content-type", "").lower()
            is_sse = "text/event-stream" in content_type
            http_error = f"http_{upstream_response.status_code // 100}xx" if upstream_response.status_code >= 400 else ""
            parse_enabled = is_sse and not http_error
            state.stream = parse_enabled
            parser = SSEParser() if parse_enabled else None
            finished = False
            response_bytes = 0
            chunk_count = 0
            collected = bytearray()
            response_headers = _response_headers(upstream_response, request_id)
            stream_done_seen = False

            def finish(error_type: str | None = None) -> None:
                nonlocal finished
                if finished:
                    return
                finished = True
                emit(
                    state,
                    time.perf_counter(),
                    status=upstream_response.status_code,
                    error_type=error_type or http_error or None,
                    response_bytes=response_bytes,
                    stream_chunk_count=chunk_count,
                )

            def handle_event(event: str, data: str, at: float) -> None:
                nonlocal stream_done_seen
                if data.strip() == "[DONE]":
                    stream_done_seen = True
                obj = parse_sse_json(event, data)
                if obj is not None:
                    state.handle_object(event, obj, at)

            def client_closed_after_upstream_completion() -> bool:
                # litellm closes its HTTP stream as soon as it has consumed the
                # chunk carrying finish_reason (sometimes before reading
                # [DONE]). That is a successful request, not a proxy error.
                return stream_done_seen or state.finish_reason is not None

            async def stream_body():
                nonlocal response_bytes, chunk_count
                try:
                    async for chunk in upstream_response.aiter_bytes():
                        if not chunk:
                            continue
                        at = time.perf_counter()
                        response_bytes += len(chunk)
                        chunk_count += 1
                        if parse_enabled and parser is not None:
                            for event in parser.feed(chunk, at):
                                handle_event(event.event, event.data, event.timestamp)
                        elif not is_sse and not http_error:
                            if len(collected) < config.max_nonstream_response_bytes:
                                remaining = config.max_nonstream_response_bytes - len(collected)
                                collected.extend(chunk[:remaining])
                        yield chunk
                    ended = time.perf_counter()
                    if parse_enabled and parser is not None:
                        for event in parser.finish(ended):
                            handle_event(event.event, event.data, event.timestamp)
                    elif not is_sse and not http_error and collected:
                        try:
                            obj = json.loads(bytes(collected).decode("utf-8"))
                        except (UnicodeDecodeError, json.JSONDecodeError):
                            obj = None
                        if isinstance(obj, dict):
                            state.handle_object("", obj, None)
                    finish()
                except asyncio.CancelledError:
                    finish(None if client_closed_after_upstream_completion() else "client_disconnected")
                    raise
                except GeneratorExit:
                    finish(None if client_closed_after_upstream_completion() else "client_disconnected")
                    raise
                except httpx.TimeoutException:
                    finish("timeout")
                    raise
                except httpx.RequestError:
                    finish("network")
                    raise
                except Exception:
                    logger.exception("streaming proxy error")
                    finish("proxy_stream_error")
                    raise
                finally:
                    await upstream_response.aclose()

            return StreamingResponse(
                stream_body(),
                status_code=upstream_response.status_code,
                headers=dict(response_headers),
            )
        except Exception:
            # Ensure an unexpected local failure doesn't leave an in-flight
            # gauge behind or lose the request from the trace.
            if not finished_local.get("done"):
                finished_local["done"] = True
                try:
                    emit(state, time.perf_counter(), status=500, error_type="proxy_error")
                except Exception:
                    logger.exception("failed to record local proxy error")
            raise

    return app

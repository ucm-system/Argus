from __future__ import annotations

import asyncio
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import httpx
import uvicorn
from fastapi import FastAPI
from fastapi.responses import StreamingResponse

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from perf_proxy.app import classify_api, create_app, split_route
from perf_proxy.config import ProxyConfig
from perf_proxy.observers import ObserverState, build_record
from perf_proxy.sse import SSEParser


class DelayedStream(httpx.AsyncByteStream):
    def __init__(self, chunks: list[tuple[float, bytes]]):
        self.chunks = chunks

    async def __aiter__(self):
        for delay, chunk in self.chunks:
            if delay:
                await asyncio.sleep(delay)
            yield chunk

    async def aclose(self) -> None:
        return None


def sse_json(obj: dict, event: str | None = None) -> bytes:
    prefix = f"event: {event}\n" if event else ""
    return (prefix + "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")


def chat_chunk(delta: dict, finish: str | None = None, usage: dict | None = None) -> bytes:
    obj: dict = {"id": "cmpl-test", "object": "chat.completion.chunk", "model": "test-model", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
    if usage is not None:
        obj["usage"] = usage
    return sse_json(obj)


CHAT_CHUNKS = [
    (0.0, chat_chunk({"role": "assistant"})),
    (0.07, chat_chunk({"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "run_tests", "arguments": ""}}]})),
    (0.03, chat_chunk({"content": "Hel"})),
    (0.03, chat_chunk({"content": "lo"}, finish="stop")),
    (0.01, sse_json({"id": "cmpl-test", "object": "chat.completion.chunk", "model": "test-model", "choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 3, "prompt_tokens_details": {"cached_tokens": 4}}})),
    (0.0, b"data: [DONE]\n\n"),
]


def raw_chat_bytes(chunks=CHAT_CHUNKS) -> bytes:
    return b"".join(chunk for _, chunk in chunks)


async def _call(app, method: str, path: str, **kwargs):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://proxy") as client:
        return await client.request(method, path, **kwargs)


class Recorder:
    def __init__(self, handler):
        self.handler = handler
        self.requests: list[httpx.Request] = []
        self.client: httpx.AsyncClient | None = None

    async def __aenter__(self):
        async def wrapped(request: httpx.Request) -> httpx.Response:
            self.requests.append(request)
            return await self.handler(request)

        self.client = httpx.AsyncClient(transport=httpx.MockTransport(wrapped))
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if self.client is not None:
            await self.client.aclose()


class SSEParserTests(unittest.TestCase):
    def test_split_multibyte_crlf_and_multiline_data(self):
        parser = SSEParser()
        events = []
        payload = "event: custom\r\ndata: 你好\r\ndata: world\r\n\r\n: ping\n\n".encode("utf-8")
        # Deliberately split inside a multibyte character and inside CRLF.
        for i in range(0, len(payload), 2):
            events.extend(parser.feed(payload[i : i + 2], 1.0 + i / 1000.0))
        events.extend(parser.finish(2.0))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].event, "custom")
        self.assertEqual(events[0].data, "你好\nworld")

    def test_parser_done_and_comment(self):
        parser = SSEParser()
        self.assertEqual(parser.feed(b": keepalive\n\ndata: [DONE]\n\n", 1.0)[0].data, "[DONE]")
        self.assertEqual(parser.feed(b"", 2.0), [])


class ObserverTests(unittest.TestCase):
    def test_openai_tool_call_first_visible_and_content(self):
        started = 100.0
        state = ObserverState(api="openai_chat", stream=True, started_perf=started)
        state.handle_object("", {"choices": [{"delta": {"role": "assistant"}}]}, started + 0.01)
        self.assertIsNone(state.first_any)
        state.handle_object(
            "",
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "c1", "function": {"name": "bash"}}]}}]},
            started + 0.05,
        )
        state.handle_object("", {"choices": [{"delta": {"content": "hi"}}]}, started + 0.08)
        state.handle_object(
            "",
            {"choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 3, "prompt_tokens_details": {"cached_tokens": 2}}},
            started + 0.10,
        )
        rec = build_record(
            state,
            started_perf=started,
            finished_perf=started + 0.10,
            request_id="r1",
            route_token="tok",
            context={"task_id": "t1"},
            method="POST",
            path="/v1/chat/completions",
            api="openai_chat",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=4,
        )
        self.assertAlmostEqual(rec["ttft_ms"], 50.0, places=2)
        self.assertAlmostEqual(rec["ttft_visible_ms"], 50.0, places=2)
        self.assertAlmostEqual(rec["ttft_content_ms"], 80.0, places=2)
        self.assertIsNone(rec["ttft_reasoning_ms"])
        self.assertAlmostEqual(rec["tpot_ms"], (100 - 50) / (3 - 1), places=2)
        self.assertEqual(rec["inter_chunk_ms"], [30.0])
        self.assertEqual(rec["input_tokens"], 9)
        self.assertEqual(rec["output_tokens"], 3)
        self.assertEqual(rec["cached_tokens"], 2)
        self.assertEqual(rec["tool_call_count"], 1)
        self.assertEqual(rec["stream"], True)

    def test_anthropic_thinking_and_usage(self):
        started = 200.0
        state = ObserverState(api="anthropic_messages", stream=True, started_perf=started)
        state.handle_object("message_start", {"type": "message_start", "message": {"model": "claude-x", "usage": {"input_tokens": 20, "output_tokens": 0}}}, started + 0.02)
        state.handle_object("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking"}}, started + 0.03)
        state.handle_object("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "plan"}}, started + 0.04)
        state.handle_object("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "answer"}}, started + 0.09)
        state.handle_object("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 7}}, started + 0.11)
        state.handle_object("message_stop", {"type": "message_stop"}, started + 0.12)
        rec = build_record(
            state,
            started_perf=started,
            finished_perf=started + 0.12,
            request_id="r2",
            route_token="",
            context={},
            method="POST",
            path="/v1/messages",
            api="anthropic_messages",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=6,
        )
        self.assertEqual(rec["model"], "claude-x")
        self.assertEqual(rec["ttft_ms"], 40.0)
        self.assertEqual(rec["ttft_reasoning_ms"], 40.0)
        self.assertEqual(rec["ttft_visible_ms"], 90.0)
        self.assertAlmostEqual(rec["tpot_ms"], (120 - 40) / (7 - 1), places=2)
        self.assertEqual(rec["input_tokens"], 20)
        self.assertEqual(rec["output_tokens"], 7)
        self.assertEqual(rec["finish_reason"], "end_turn")
        self.assertEqual(rec["tool_call_count"], 0)

    def test_responses_api_events_and_usage(self):
        started = 300.0
        state = ObserverState(api="openai_responses", stream=True, started_perf=started)
        state.handle_object("response.output_text.delta", {"type": "response.output_text.delta", "delta": "ok"}, started + 0.03)
        state.handle_object("response.reasoning_summary_text.delta", {"type": "response.reasoning_summary_text.delta", "delta": "why"}, started + 0.05)
        state.handle_object(
            "response.completed",
            {
                "type": "response.completed",
                "response": {
                    "model": "gpt-test",
                    "status": "completed",
                    "usage": {
                        "input_tokens": 11,
                        "output_tokens": 4,
                        "input_tokens_details": {"cached_tokens": 3},
                    },
                },
            },
            started + 0.09,
        )
        rec = build_record(
            state,
            started_perf=started,
            finished_perf=started + 0.09,
            request_id="r-responses",
            route_token="",
            context={},
            method="POST",
            path="/v1/responses",
            api="openai_responses",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=3,
        )
        self.assertEqual(rec["model"], "gpt-test")
        self.assertEqual(rec["ttft_ms"], 30.0)
        self.assertEqual(rec["ttft_reasoning_ms"], 50.0)
        self.assertEqual(rec["input_tokens"], 11)
        self.assertEqual(rec["output_tokens"], 4)
        self.assertEqual(rec["cached_tokens"], 3)
        self.assertAlmostEqual(rec["tpot_ms"], (90 - 30) / (4 - 1), places=2)

    def test_streaming_without_usage_has_ttft_but_no_tpot(self):
        state = ObserverState(api="openai_chat", stream=True, started_perf=20.0)
        state.handle_object("", {"choices": [{"delta": {"content": "hi"}}]}, 20.05)
        rec = build_record(
            state,
            started_perf=20.0,
            finished_perf=20.20,
            request_id="r-no-usage",
            route_token="",
            context={},
            method="POST",
            path="/v1/chat/completions",
            api="openai_chat",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=2,
        )
        self.assertEqual(rec["ttft_ms"], 50.0)
        self.assertIsNone(rec["tpot_ms"])
        self.assertIsNone(rec["output_tokens"])
        self.assertEqual(rec["token_count_source"], "missing")

    def test_tokenizer_fallback_fills_output_tokens_and_tpot(self):
        state = ObserverState(api="openai_chat", stream=True, started_perf=40.0)
        state.handle_object("", {"choices": [{"delta": {"content": "hello world"}}]}, 40.05)
        rec = build_record(
            state,
            started_perf=40.0,
            finished_perf=40.20,
            request_id="r-tokenizer",
            route_token="",
            context={},
            method="POST",
            path="/v1/chat/completions",
            api="openai_chat",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=1,
            tokenizer=lambda text: len(text.split()),
        )
        self.assertEqual(rec["output_tokens"], 2)
        self.assertEqual(rec["token_count_source"], "tokenizer")
        self.assertIsNotNone(rec["tpot_ms"])
        self.assertAlmostEqual(rec["tpot_ms"], (200 - 50) / (2 - 1), places=2)

    @unittest.skipUnless(
        os.environ.get("SWE_BENCH_TEST_TOKENIZER") and Path(os.environ["SWE_BENCH_TEST_TOKENIZER"]).exists(),
        "set SWE_BENCH_TEST_TOKENIZER to a local tokenizer/model directory",
    )
    def test_local_tokenizer_loading(self):
        from perf_proxy.tokenizer import load_tokenizer_counter

        counter = load_tokenizer_counter(os.environ["SWE_BENCH_TEST_TOKENIZER"])
        self.assertGreater(counter("def fixed():\n    return True\n"), 1)

    def test_sse_error_event_classification(self):
        state = ObserverState(api="anthropic_messages", stream=True, started_perf=30.0)
        state.handle_object(
            "error",
            {"type": "error", "error": {"type": "overloaded_error", "message": "busy"}},
            30.02,
        )
        rec = build_record(
            state,
            started_perf=30.0,
            finished_perf=30.03,
            request_id="r-error",
            route_token="",
            context={},
            method="POST",
            path="/v1/messages",
            api="anthropic_messages",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=1,
        )
        self.assertEqual(rec["error_type"], "overloaded_error")
        self.assertIsNone(rec["ttft_ms"])

    def test_non_stream_and_missing_usage_are_null_not_fabricated(self):
        state = ObserverState(api="openai_chat", stream=False, started_perf=10.0)
        state.handle_object("", {"model": "m", "choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 5, "completion_tokens": 2}}, None)
        rec = build_record(
            state,
            started_perf=10.0,
            finished_perf=10.1,
            request_id="r3",
            route_token="",
            context={},
            method="POST",
            path="/v1/chat/completions",
            api="openai_chat",
            stream_requested=False,
            status=200,
            error_type="",
            request_bytes=1,
            response_bytes=1,
            stream_chunk_count=1,
        )
        self.assertIsNone(rec["ttft_ms"])
        self.assertIsNone(rec["tpot_ms"])
        self.assertEqual(rec["input_tokens"], 5)
        self.assertEqual(rec["output_tokens"], 2)
        self.assertEqual(rec["stream"], False)


class ProxyFlowTests(unittest.TestCase):
    def test_streaming_passthrough_metrics_summary_and_route_prefix(self):
        async def run():
            tmp = tempfile.TemporaryDirectory()
            self.addCleanup(tmp.cleanup)
            seen: dict = {}

            async def upstream(request: httpx.Request) -> httpx.Response:
                seen["path"] = request.url.path
                seen["query"] = request.url.query.decode()
                seen["headers"] = dict(request.headers)
                seen["body"] = await request.aread()
                return httpx.Response(200, headers={"content-type": "text/event-stream", "x-upstream": "yes"}, stream=DelayedStream(CHAT_CHUNKS))

            async with Recorder(upstream) as rec:
                config = ProxyConfig(
                    upstream_url="http://upstream.test",
                    data_dir=tmp.name,
                    routes={"tok": {"task_id": "task-from-route", "attempt_no": "1", "runner_seq": "2", "instance_id": "inst-1"}},
                )
                app = create_app(config, http_client=rec.client)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://proxy") as client:
                    response = await client.post(
                        "/r/tok/v1/chat/completions?trace=1",
                        headers={"authorization": "Bearer upstream-key", "x-swe-agent-run-id": "run-9", "x-swe-task-id": "header-override"},
                        content=b'{"model":"test-model","stream":true,"messages":[]}',
                    )
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.content, raw_chat_bytes())
                    self.assertEqual(response.headers.get("content-type"), "text/event-stream")
                    self.assertEqual(response.headers.get("x-upstream"), "yes")
                    self.assertTrue(response.headers.get("x-request-id"))

                    summary = await client.get("/v1/summaries", params={"task_id": "header-override"})
                    body = summary.json()
                    self.assertEqual(body["total_requests"], 1)
                    self.assertEqual(body["error_requests"], 0)
                    self.assertEqual(body["metrics"]["ttft_ms"]["count"], 1)
                    self.assertGreater(body["metrics"]["ttft_ms"]["p50"], 40.0)
                    self.assertGreater(body["metrics"]["tpot_ms"]["p50"], 0.0)
                    self.assertEqual(body["tokens"]["input_tokens"], 12)
                    self.assertEqual(body["tokens"]["output_tokens"], 3)
                    self.assertEqual(body["tokens"]["cached_tokens"], 4)

                    raw_requests = await client.get("/v1/requests", params={"task_id": "header-override"})
                    raw_body = raw_requests.json()
                    self.assertEqual(raw_body["count"], 1)
                    self.assertEqual(raw_body["records"][0]["instance_id"], "inst-1")
                    self.assertEqual(raw_body["records"][0]["route_id"], app.state.store.records()[0]["route_id"])

                    prom = await client.get("/metrics")
                    text = prom.text
                    self.assertIn('swebench_llm_requests_total{api="openai_chat",model="test-model",status="200",stream="true"} 1', text)
                    self.assertIn("swebench_llm_ttft_seconds_bucket", text)
                    self.assertIn("swebench_llm_tpot_seconds_count", text)
                    self.assertIn('swebench_llm_tokens_total{api="openai_chat",kind="cached",model="test-model"} 4', text)

            self.assertEqual(seen["path"], "/v1/chat/completions")
            self.assertEqual(seen["query"], "trace=1")
            self.assertEqual(seen["headers"].get("authorization"), "Bearer upstream-key")
            self.assertEqual(seen["headers"].get("accept-encoding"), "identity")
            self.assertNotIn("x-swe-task-id", seen["headers"])
            self.assertEqual(json.loads(seen["body"])["stream"], True)
            records = app.state.store.records()
            self.assertEqual(len(records), 1)
            recd = records[0]
            self.assertEqual(recd["task_id"], "header-override")
            self.assertEqual(recd["attempt_no"], "1")
            self.assertEqual(recd["runner_seq"], "2")
            self.assertEqual(recd["instance_id"], "inst-1")
            self.assertEqual(recd["agent_run_id"], "run-9")
            self.assertNotIn("route_token", recd)
            self.assertTrue(recd["route_id"])
            self.assertEqual(recd["model"], "test-model")
            self.assertEqual(recd["input_tokens"], 12)
            self.assertEqual(recd["output_tokens"], 3)
            self.assertEqual(recd["cached_tokens"], 4)
            self.assertEqual(recd["tool_call_count"], 1)
            self.assertGreater(recd["ttft_ms"], 40.0)
            self.assertGreaterEqual(recd["ttft_content_ms"], recd["ttft_ms"])
            self.assertAlmostEqual(recd["tpot_ms"], (recd["e2e_ms"] - recd["ttft_ms"]) / (recd["output_tokens"] - 1), places=2)
            self.assertEqual(len(rec.requests), 1)

        asyncio.run(run())

    def test_non_stream_json_and_error_passthrough(self):
        async def run():
            tmp = tempfile.TemporaryDirectory()
            self.addCleanup(tmp.cleanup)
            mode = {"error": False}

            async def upstream(request: httpx.Request) -> httpx.Response:
                if mode["error"]:
                    return httpx.Response(503, headers={"content-type": "application/json"}, json={"error": {"message": "overloaded"}})
                return httpx.Response(
                    200,
                    headers={"content-type": "application/json"},
                    json={"model": "m2", "choices": [{"message": {"content": "hi"}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 8, "completion_tokens": 2}},
                )

            async with Recorder(upstream) as rec:
                app = create_app(ProxyConfig(upstream_url="http://upstream.test", data_dir=tmp.name), http_client=rec.client)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://proxy") as client:
                    r = await client.post("/v1/chat/completions", json={"model": "m2", "stream": False, "messages": []})
                    self.assertEqual(r.status_code, 200)
                    self.assertEqual(r.json()["model"], "m2")
                    recd = app.state.store.records()[0]
                    self.assertIsNone(recd["ttft_ms"])
                    self.assertIsNone(recd["tpot_ms"])
                    self.assertEqual(recd["input_tokens"], 8)
                    self.assertEqual(recd["output_tokens"], 2)
                    self.assertEqual(recd["stream"], False)

                    mode["error"] = True
                    r = await client.post("/v1/chat/completions", json={"model": "m2", "messages": []})
                    self.assertEqual(r.status_code, 503)
                    self.assertEqual(r.json()["error"]["message"], "overloaded")
                    recd = app.state.store.records()[1]
                    self.assertEqual(recd["status"], 503)
                    self.assertEqual(recd["error_type"], "http_5xx")
                    self.assertIsNone(recd["ttft_ms"])
                    summary = (await client.get("/v1/summaries")).json()
                    self.assertEqual(summary["total_requests"], 2)
                    self.assertEqual(summary["error_requests"], 1)
                    prom = (await client.get("/metrics")).text
                    self.assertIn("swebench_llm_errors_total", prom)

        asyncio.run(run())

    def test_auth_failure_is_recorded_and_upstream_not_called(self):
        async def run():
            tmp = tempfile.TemporaryDirectory()
            self.addCleanup(tmp.cleanup)
            called = {"n": 0}

            async def upstream(request: httpx.Request) -> httpx.Response:
                called["n"] += 1
                return httpx.Response(200, json={"ok": True})

            async with Recorder(upstream) as rec:
                config = ProxyConfig(upstream_url="http://upstream.test", data_dir=tmp.name, proxy_auth_token="secret")
                app = create_app(config, http_client=rec.client)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://proxy") as client:
                    r = await client.post("/v1/chat/completions", json={"model": "m"})
                    self.assertEqual(r.status_code, 401)
                    self.assertEqual(called["n"], 0)
                    r = await client.post("/v1/chat/completions", headers={"x-swe-proxy-token": "secret"}, json={"model": "m"})
                    self.assertEqual(r.status_code, 200)
                    self.assertEqual(called["n"], 1)
                    self.assertEqual(app.state.store.records()[0]["error_type"], "proxy_auth_failed")
                    self.assertEqual(app.state.store.records()[0]["status"], 401)
                    self.assertEqual(app.state.store.records()[1]["status"], 200)

        asyncio.run(run())


class HelperTests(unittest.TestCase):
    def test_classify_and_route_split(self):
        self.assertEqual(classify_api("/v1/chat/completions"), "openai_chat")
        self.assertEqual(classify_api("/v1/completions"), "openai_completions")
        self.assertEqual(classify_api("/v1/responses"), "openai_responses")
        self.assertEqual(classify_api("/v1/messages"), "anthropic_messages")
        self.assertEqual(classify_api("/v1/models"), "models")
        self.assertEqual(split_route("/r/tok/v1/chat/completions"), ("tok", "/v1/chat/completions"))
        self.assertEqual(split_route("/v1/chat/completions"), ("", "/v1/chat/completions"))
        self.assertEqual(split_route("/r/tok"), ("tok", "/"))


class RealStreamingTests(unittest.TestCase):
    def test_real_http_streaming_is_incremental(self):
        """Use real uvicorn sockets because httpx's ASGITransport buffers bodies."""
        with tempfile.TemporaryDirectory() as tmp:
            def free_port() -> int:
                sock = socket.socket()
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
                sock.close()
                return port

            upstream_app = FastAPI()

            @upstream_app.post("/v1/chat/completions")
            async def upstream_chat():
                async def gen():
                    for i in range(5):
                        await asyncio.sleep(0.06)
                        chunk = {"model": "m", "choices": [{"delta": {"content": f"t{i}"}}]}
                        if i == 4:
                            chunk["usage"] = {"prompt_tokens": 5, "completion_tokens": 5}
                        yield ("data: " + json.dumps(chunk) + "\n\n").encode()
                    yield b"data: [DONE]\n\n"

                return StreamingResponse(gen(), media_type="text/event-stream")

            upstream_port, proxy_port = free_port(), free_port()
            proxy_app = create_app(
                ProxyConfig(upstream_url=f"http://127.0.0.1:{upstream_port}", data_dir=tmp)
            )
            upstream_server = uvicorn.Server(
                uvicorn.Config(upstream_app, host="127.0.0.1", port=upstream_port, log_level="warning", access_log=False)
            )
            proxy_server = uvicorn.Server(
                uvicorn.Config(proxy_app, host="127.0.0.1", port=proxy_port, log_level="warning", access_log=False)
            )

            async def serve():
                await asyncio.gather(upstream_server.serve(), proxy_server.serve())

            thread = threading.Thread(target=lambda: asyncio.run(serve()), daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline and not (upstream_server.started and proxy_server.started):
                    time.sleep(0.03)
                self.assertTrue(upstream_server.started and proxy_server.started, "uvicorn servers did not start")

                started = time.perf_counter()
                first_chunk_at = None
                body = []
                with httpx.Client(timeout=10, trust_env=False) as client:
                    with client.stream(
                        "POST",
                        f"http://127.0.0.1:{proxy_port}/v1/chat/completions",
                        json={"model": "m", "stream": True, "messages": []},
                    ) as response:
                        self.assertEqual(response.status_code, 200)
                        self.assertIn("text/event-stream", response.headers.get("content-type", ""))
                        for chunk in response.iter_raw():
                            if chunk and first_chunk_at is None:
                                first_chunk_at = time.perf_counter() - started
                            body.append(chunk)
                total = time.perf_counter() - started
                self.assertIsNotNone(first_chunk_at)
                self.assertLess(first_chunk_at, total - 0.12, "proxy buffered the whole upstream stream")
                self.assertIn(b"data: [DONE]", b"".join(body))
                self.assertLess(first_chunk_at, 0.5)
                self.assertGreater(total, 0.25)

                records = proxy_app.state.store.records()
                self.assertEqual(len(records), 1)
                rec = records[0]
                self.assertEqual(rec["status"], 200)
                self.assertEqual(rec["output_tokens"], 5)
                self.assertGreater(rec["ttft_ms"], 30)
                self.assertLess(rec["ttft_ms"], rec["e2e_ms"])
                self.assertIsNotNone(rec["tpot_ms"])
            finally:
                upstream_server.should_exit = True
                proxy_server.should_exit = True
                thread.join(timeout=8)
                self.assertFalse(thread.is_alive(), "uvicorn test servers did not stop")

    def test_client_close_after_finish_reason_is_not_error(self):
        """litellm-like early close after finish_reason must stay a success (#418)."""
        with tempfile.TemporaryDirectory() as tmp:
            def free_port() -> int:
                sock = socket.socket()
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
                sock.close()
                return port

            upstream_app = FastAPI()

            @upstream_app.post("/v1/chat/completions")
            async def upstream_chat():
                async def gen():
                    first = {"model": "m", "choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "bash", "arguments": "{}"}}]}, "finish_reason": None}]}
                    yield ("data: " + json.dumps(first) + "\n\n").encode()
                    done = {"model": "m", "choices": [{"delta": {}, "finish_reason": "tool_calls"}]}
                    yield ("data: " + json.dumps(done) + "\n\n").encode()
                    await asyncio.sleep(0.6)
                    yield b"data: [DONE]\n\n"

                return StreamingResponse(gen(), media_type="text/event-stream")

            upstream_port, proxy_port = free_port(), free_port()
            proxy_app = create_app(
                ProxyConfig(upstream_url=f"http://127.0.0.1:{upstream_port}", data_dir=tmp)
            )
            upstream_server = uvicorn.Server(
                uvicorn.Config(upstream_app, host="127.0.0.1", port=upstream_port, log_level="warning", access_log=False)
            )
            proxy_server = uvicorn.Server(
                uvicorn.Config(proxy_app, host="127.0.0.1", port=proxy_port, log_level="warning", access_log=False)
            )

            async def serve():
                await asyncio.gather(upstream_server.serve(), proxy_server.serve())

            thread = threading.Thread(target=lambda: asyncio.run(serve()), daemon=True)
            thread.start()
            try:
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline and not (upstream_server.started and proxy_server.started):
                    time.sleep(0.03)
                self.assertTrue(upstream_server.started and proxy_server.started, "uvicorn servers did not start")
                with httpx.Client(timeout=10, trust_env=False) as client:
                    with client.stream(
                        "POST",
                        f"http://127.0.0.1:{proxy_port}/v1/chat/completions",
                        json={"model": "m", "stream": True, "messages": []},
                    ) as response:
                        self.assertEqual(response.status_code, 200)
                        seen = bytearray()
                        for chunk in response.iter_raw():
                            seen.extend(chunk)
                            if b"finish_reason" in seen and b"tool_calls" in seen:
                                break  # litellm-style close before [DONE]/EOF
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not proxy_app.state.store.records():
                    time.sleep(0.03)
                records = proxy_app.state.store.records()
                self.assertEqual(len(records), 1)
                rec = records[0]
                self.assertEqual(rec["status"], 200)
                self.assertEqual(rec["finish_reason"], "tool_calls")
                self.assertIsNone(rec["error_type"], f"正常完成的流不应标错误: {rec}")
                summary = proxy_app.state.store.summarize()
                self.assertEqual(summary["error_requests"], 0)
                self.assertEqual(summary["error_rate"], 0)
            finally:
                upstream_server.should_exit = True
                proxy_server.should_exit = True
                thread.join(timeout=8)
                self.assertFalse(thread.is_alive(), "uvicorn test servers did not stop")


class CacheAndLengthSummaryTests(unittest.TestCase):
    def test_cache_hit_rate_length_by_turn_and_concurrency(self):
        from perf_proxy.store import TraceStore

        with tempfile.TemporaryDirectory() as td:
            store = TraceStore(Path(td) / "requests.jsonl")
            # Turn 1: 1000 input, 200 cached (20% hit), 100 output
            s1 = ObserverState(api="openai_chat", stream=True, started_perf=100.0, model="m1")
            s1.prompt_tokens = 1000
            s1.cached_tokens = 200
            s1.completion_tokens = 100
            s1.first_any = 100.2
            r1 = build_record(
                s1,
                started_perf=100.0,
                finished_perf=101.0,
                request_id="req1",
                route_token="",
                context={"task_id": "t1", "instance_id": "i1", "turn": "1"},
                method="POST",
                path="/v1/chat/completions",
                api="openai_chat",
                stream_requested=True,
                status=200,
                error_type="",
                request_bytes=4000,
                response_bytes=500,
                stream_chunk_count=10,
            )
            r1["started_at"] = "2026-12-31T00:00:00.000000Z"
            r1["finished_at"] = "2026-12-31T00:00:02.000000Z"
            self.assertAlmostEqual(r1["cache_hit_rate"], 0.2, places=5)
            self.assertEqual(r1["total_tokens"], 1100)
            self.assertEqual(r1["uncached_input_tokens"], 800)

            # Turn 2 overlapping with Turn 1: 3000 input, 2400 cached (80% hit), 200 output
            s2 = ObserverState(api="openai_chat", stream=True, started_perf=100.5, model="m1")
            s2.prompt_tokens = 3000
            s2.cached_tokens = 2400
            s2.completion_tokens = 200
            s2.first_any = 100.6
            r2 = build_record(
                s2,
                started_perf=100.5,
                finished_perf=102.5,
                request_id="req2",
                route_token="",
                context={"task_id": "t1", "instance_id": "i1", "turn": "2"},
                method="POST",
                path="/v1/chat/completions",
                api="openai_chat",
                stream_requested=True,
                status=200,
                error_type="",
                request_bytes=12000,
                response_bytes=800,
                stream_chunk_count=20,
            )
            r2["started_at"] = "2026-12-31T00:00:01.000000Z"
            r2["finished_at"] = "2026-12-31T00:00:03.000000Z"
            store.append(r1)
            store.append(r2)

            summary = store.summarize({"task_id": "t1"})
            self.assertEqual(summary["metrics"]["input_tokens"]["avg"], 2000.0)
            self.assertEqual(summary["metrics"]["input_tokens"]["min"], 1000.0)
            self.assertEqual(summary["metrics"]["input_tokens"]["max"], 3000.0)
            # Weighted hit rate: (200 + 2400) / (1000 + 3000) = 0.65
            self.assertAlmostEqual(summary["cache"]["weighted_hit_rate"], 0.65, places=5)
            self.assertEqual(summary["cache"]["reported_requests"], 2)
            self.assertAlmostEqual(summary["cache"]["first_turn"]["weighted_hit_rate"], 0.2, places=5)
            self.assertAlmostEqual(summary["cache"]["followup_turns"]["weighted_hit_rate"], 0.8, places=5)
            self.assertEqual(summary["by_turn"]["1"]["avg_input_tokens"], 1000.0)
            self.assertEqual(summary["by_turn"]["2"]["avg_input_tokens"], 3000.0)
            self.assertEqual(summary["concurrency"]["peak"], 2)
            self.assertGreater(summary["concurrency"]["measured"], 1.0)

    def test_input_tokenizer_fallback_when_usage_missing(self):
        s = ObserverState(api="openai_chat", stream=True, started_perf=10.0, model="m1")
        s.first_any = 10.1
        s.output_text_parts.append("hello world")
        rec = build_record(
            s,
            started_perf=10.0,
            finished_perf=10.5,
            request_id="req3",
            route_token="",
            context={},
            method="POST",
            path="/v1/chat/completions",
            api="openai_chat",
            stream_requested=True,
            status=200,
            error_type="",
            request_bytes=100,
            response_bytes=50,
            stream_chunk_count=2,
            tokenizer=lambda text: len(text.split()),
            request_text="one two three four five",
        )
        self.assertEqual(rec["input_tokens"], 5)
        self.assertEqual(rec["input_token_count_source"], "tokenizer")
        self.assertEqual(rec["output_tokens"], 2)
        self.assertEqual(rec["total_tokens"], 7)
        self.assertIsNone(rec["cache_hit_rate"])


if __name__ == "__main__":
    unittest.main()

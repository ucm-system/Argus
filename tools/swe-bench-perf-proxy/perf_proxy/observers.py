"""Protocol observers for LLM SSE timing and usage.

Timing field names and the TPOT formula are aligned with EvalScope 1.12.0's
``BenchmarkData.finalize`` (Apache-2.0, ModelScope):
    tpot = (e2e - ttft) / (completion_tokens - 1), completion_tokens > 1

The proxy records an explicit first-token family because SWE agents commonly
start with tool calls and EvalScope's chat parser only treats content/reasoning
as observable output:
  * ttft_ms              = first token-bearing event of any kind (headline)
  * ttft_visible_ms      = first content / tool-call output
  * ttft_content_ms      = first visible text content
  * ttft_reasoning_ms    = first reasoning/thinking output
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from typing import Any


def _now_ms(started: float, at: float) -> float:
    return max(0.0, (at - started) * 1000.0)


@dataclass
class ObserverState:
    api: str
    stream: bool
    started_perf: float
    model: str = ""
    finish_reason: str | None = None
    stream_error: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    cached_tokens: int | None = None
    reasoning_tokens: int | None = None
    first_any: float | None = None
    first_visible: float | None = None
    first_content: float | None = None
    first_reasoning: float | None = None
    last_token: float | None = None
    inter_chunk_ms: list[float] = field(default_factory=list)
    tool_call_count: int = 0
    tool_indices: set[str] = field(default_factory=set)
    tool_blocks: set[str] = field(default_factory=set)
    output_text_parts: list[str] = field(default_factory=list)

    def _append_output(self, value: Any) -> None:
        if isinstance(value, str) and value:
            self.output_text_parts.append(value)

    def _mark(self, at: float, kind: str) -> None:
        if self.first_any is None:
            self.first_any = at
        if kind in {"content", "tool"} and self.first_visible is None:
            self.first_visible = at
        if kind == "content" and self.first_content is None:
            self.first_content = at
        if kind == "reasoning" and self.first_reasoning is None:
            self.first_reasoning = at
        if self.last_token is not None:
            gap = (at - self.last_token) * 1000.0
            if gap >= 0:
                self.inter_chunk_ms.append(round(gap, 6))
        self.last_token = at

    @staticmethod
    def _nonempty(value: Any) -> bool:
        return isinstance(value, str) and value != ""

    def _set_usage(self, usage: dict[str, Any]) -> None:
        if not isinstance(usage, dict):
            return
        if "prompt_tokens" in usage and isinstance(usage["prompt_tokens"], int):
            self.prompt_tokens = usage["prompt_tokens"]
        if "input_tokens" in usage and isinstance(usage["input_tokens"], int):
            self.prompt_tokens = usage["input_tokens"]
        if "completion_tokens" in usage and isinstance(usage["completion_tokens"], int):
            self.completion_tokens = usage["completion_tokens"]
        if "output_tokens" in usage and isinstance(usage["output_tokens"], int):
            # Anthropic message_delta usage.output_tokens is cumulative/final.
            if self.completion_tokens is None or self.api == "anthropic_messages":
                self.completion_tokens = usage["output_tokens"]
        details = usage.get("prompt_tokens_details")
        if isinstance(details, dict) and isinstance(details.get("cached_tokens"), int):
            self.cached_tokens = details["cached_tokens"]
        details = usage.get("input_tokens_details")
        if isinstance(details, dict) and isinstance(details.get("cached_tokens"), int):
            self.cached_tokens = details["cached_tokens"]
        if isinstance(usage.get("cache_read_input_tokens"), int):
            self.cached_tokens = usage["cache_read_input_tokens"]
        details = usage.get("output_tokens_details")
        if isinstance(details, dict) and isinstance(details.get("reasoning_tokens"), int):
            self.reasoning_tokens = details["reasoning_tokens"]

    def _tool_openai(self, item: Any, at: float) -> bool:
        if not isinstance(item, dict):
            return False
        idx = str(item.get("index", len(self.tool_indices)))
        fn = item.get("function") if isinstance(item.get("function"), dict) else {}
        name = fn.get("name")
        args = fn.get("arguments")
        self._append_output(name)
        self._append_output(args)
        if self._nonempty(name) or self._nonempty(args) or self._nonempty(item.get("id")):
            self.tool_indices.add(idx)
            self.tool_call_count = max(self.tool_call_count, len(self.tool_indices))
            self._mark(at, "tool")
            return True
        return False

    def _chat_delta(self, delta: Any, at: float) -> None:
        if not isinstance(delta, dict):
            return
        content = delta.get("content")
        if self._nonempty(content):
            self._append_output(content)
            self._mark(at, "content")
        reasoning = delta.get("reasoning_content")
        if not self._nonempty(reasoning):
            reasoning = delta.get("reasoning")
        if self._nonempty(reasoning):
            self._append_output(reasoning)
            self._mark(at, "reasoning")
        details = delta.get("reasoning_details")
        if isinstance(details, list):
            if any(
                isinstance(d, dict)
                and any(self._nonempty(d.get(key)) for key in ("text", "summary"))
                for d in details
            ):
                self._mark(at, "reasoning")
        refusal = delta.get("refusal")
        if self._nonempty(refusal):
            self._append_output(refusal)
            self._mark(at, "content")
        tool_calls = delta.get("tool_calls")
        if isinstance(tool_calls, list):
            for item in tool_calls:
                self._tool_openai(item, at)
        function_call = delta.get("function_call")
        if isinstance(function_call, dict):
            self._tool_openai({"index": 0, "function": function_call}, at)

    def _chat_object(self, obj: dict[str, Any], at: float | None) -> None:
        if not isinstance(obj, dict):
            return
        if self._nonempty(obj.get("model")):
            self.model = str(obj["model"])
        choices = obj.get("choices")
        if isinstance(choices, list):
            for choice in choices:
                if not isinstance(choice, dict):
                    continue
                if choice.get("finish_reason") is not None:
                    self.finish_reason = str(choice["finish_reason"])
                delta = choice.get("delta")
                if isinstance(delta, dict) and at is not None:
                    self._chat_delta(delta, at)
                text = choice.get("text")
                if self._nonempty(text) and at is not None:
                    self._append_output(text)
                    self._mark(at, "content")
                message = choice.get("message")
                if isinstance(message, dict):
                    # Non-streaming chat completion: usage only; no TTFT.
                    content = message.get("content")
                    if self._nonempty(content):
                        self._append_output(content)
                    if isinstance(message.get("tool_calls"), list):
                        self.tool_call_count = max(self.tool_call_count, len(message["tool_calls"]))
                        for tool in message["tool_calls"]:
                            if not isinstance(tool, dict):
                                continue
                            fn = tool.get("function") if isinstance(tool.get("function"), dict) else {}
                            self._append_output(fn.get("name"))
                            self._append_output(fn.get("arguments"))
        usage = obj.get("usage")
        if isinstance(usage, dict):
            self._set_usage(usage)

    def _responses_object(self, event: str, obj: dict[str, Any], at: float | None) -> None:
        typ = str(obj.get("type") or event or "")
        if self._nonempty(obj.get("model")):
            self.model = str(obj["model"])
        if typ == "response.output_text.delta" and self._nonempty(obj.get("delta")) and at is not None:
            self._append_output(obj.get("delta"))
            self._mark(at, "content")
        elif ".delta" in typ and at is not None:
            delta = obj.get("delta")
            if self._nonempty(delta):
                self._append_output(delta)
                if "reasoning" in typ:
                    self._mark(at, "reasoning")
                elif "function_call" in typ or "custom_tool_call" in typ or "tool_call" in typ:
                    self._mark(at, "tool")
                elif "output_text" in typ or "text" in typ:
                    self._mark(at, "content")
                else:
                    self._mark(at, "content")
        if typ in {"response.output_item.added", "response.output_item.done"}:
            item = obj.get("item")
            if isinstance(item, dict) and item.get("type") in {"function_call", "custom_tool_call", "tool_call"}:
                key = str(item.get("id") or item.get("call_id") or len(self.tool_blocks))
                self.tool_blocks.add(key)
                self.tool_call_count = max(self.tool_call_count, len(self.tool_blocks))
                if at is not None:
                    self._mark(at, "tool")
        if typ in {"response.completed", "response.incomplete", "response.failed", "response.created"}:
            if typ == "response.failed":
                self.stream_error = "response_failed"
            response = obj.get("response") if isinstance(obj.get("response"), dict) else {}
            if self._nonempty(response.get("model")):
                self.model = str(response["model"])
            if response.get("status") is not None:
                self.finish_reason = str(response.get("status"))
            self._set_usage(response.get("usage") or {})
            # A non-streaming /v1/responses JSON object can arrive as top-level response.
            if obj.get("output") is not None and at is None:
                pass
        if isinstance(obj.get("usage"), dict):
            self._set_usage(obj["usage"])
        if at is None and isinstance(obj.get("output"), list):
            for item in obj["output"]:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "message":
                    for part in item.get("content") or []:
                        if isinstance(part, dict) and part.get("type") == "output_text":
                            self._append_output(part.get("text"))
                elif item.get("type") in {"function_call", "custom_tool_call", "tool_call"}:
                    self._append_output(item.get("name"))
                    self._append_output(item.get("arguments") or item.get("input"))
        if typ in {"response.output_text.done"} and self._nonempty(obj.get("text")):
            # already counted from deltas; don't double count
            pass

    def _anthropic_object(self, event: str, obj: dict[str, Any], at: float | None) -> None:
        typ = str(obj.get("type") or event or "")
        if self._nonempty(obj.get("model")):
            self.model = str(obj["model"])
        if typ == "message_start":
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
            if self._nonempty(msg.get("model")):
                self.model = str(msg["model"])
            self._set_usage(msg.get("usage") or {})
        elif typ == "content_block_start":
            block = obj.get("content_block") if isinstance(obj.get("content_block"), dict) else {}
            if block.get("type") == "tool_use":
                key = str(block.get("id") or obj.get("index", len(self.tool_blocks)))
                self.tool_blocks.add(key)
                self.tool_call_count = max(self.tool_call_count, len(self.tool_blocks))
                if self._nonempty(block.get("name")) and at is not None:
                    self._mark(at, "tool")
        elif typ == "content_block_delta":
            delta = obj.get("delta") if isinstance(obj.get("delta"), dict) else {}
            dtype = delta.get("type")
            if at is not None:
                if dtype == "text_delta" and self._nonempty(delta.get("text")):
                    self._append_output(delta.get("text"))
                    self._mark(at, "content")
                elif dtype == "thinking_delta" and self._nonempty(delta.get("thinking")):
                    self._append_output(delta.get("thinking"))
                    self._mark(at, "reasoning")
                elif dtype == "input_json_delta" and self._nonempty(delta.get("partial_json")):
                    self._append_output(delta.get("partial_json"))
                    self._mark(at, "tool")
                elif self._nonempty(delta.get("text")):
                    self._append_output(delta.get("text"))
                    self._mark(at, "content")
        elif typ == "message_delta":
            delta = obj.get("delta") if isinstance(obj.get("delta"), dict) else {}
            if delta.get("stop_reason") is not None:
                self.finish_reason = str(delta["stop_reason"])
            self._set_usage(obj.get("usage") or {})
        elif typ == "message_stop":
            pass
        elif at is None and isinstance(obj.get("content"), list):
            for block in obj["content"]:
                if not isinstance(block, dict):
                    continue
                if block.get("type") in {"text", "thinking"}:
                    self._append_output(block.get("text") or block.get("thinking"))
                elif block.get("type") == "tool_use":
                    self._append_output(block.get("name"))
                    self._append_output(json.dumps(block.get("input") or {}, ensure_ascii=False))

    def handle_object(self, event: str, obj: dict[str, Any], at: float | None) -> None:
        if not isinstance(obj, dict):
            return
        typ = str(obj.get("type") or event or "")
        if event == "error" or typ == "error":
            error = obj.get("error") if isinstance(obj.get("error"), dict) else {}
            self.stream_error = str(error.get("type") or error.get("code") or "sse_error")
            return
        if self._nonempty(obj.get("model")):
            self.model = str(obj["model"])
        if self.api == "anthropic_messages":
            self._anthropic_object(event, obj, at)
            return
        if self.api == "openai_responses":
            self._responses_object(event, obj, at)
            return
        self._chat_object(obj, at)


def parse_sse_json(event: str, data: str) -> dict[str, Any] | None:
    payload = data.strip()
    if not payload or payload == "[DONE]":
        return None
    try:
        value = json.loads(payload)
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None


def percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    pos = q * (len(ordered) - 1)
    lo = int(pos)
    hi = min(lo + 1, len(ordered) - 1)
    frac = pos - lo
    return ordered[lo] * (1 - frac) + ordered[hi] * frac


def rounded(value: float | None, digits: int = 5) -> float | None:
    if value is None or not math.isfinite(value):
        return None
    return round(value, digits)


def build_record(
    state: ObserverState,
    *,
    started_perf: float,
    finished_perf: float,
    request_id: str,
    route_token: str,
    context: dict[str, str],
    method: str,
    path: str,
    api: str,
    stream_requested: bool,
    status: int,
    error_type: str,
    request_bytes: int,
    response_bytes: int,
    stream_chunk_count: int,
    upstream_headers: bool = False,
    tokenizer=None,
    request_text: str | None = None,
) -> dict[str, Any]:
    e2e_ms = _now_ms(started_perf, finished_perf)

    def first_ms(value: float | None) -> float | None:
        return rounded(_now_ms(started_perf, value)) if value is not None else None

    ttft_any = first_ms(state.first_any)
    ttft_visible = first_ms(state.first_visible)
    ttft_content = first_ms(state.first_content)
    ttft_reasoning = first_ms(state.first_reasoning)
    is_stream = bool(state.stream)
    prompt_tokens = state.prompt_tokens
    input_token_count_source = "usage" if prompt_tokens is not None else "missing"
    if prompt_tokens is None and tokenizer is not None and request_text:
        try:
            prompt_tokens = int(tokenizer(request_text))
            input_token_count_source = "tokenizer"
        except Exception:
            prompt_tokens = None
    completion_tokens = state.completion_tokens
    token_count_source = "usage" if completion_tokens is not None else "missing"
    if completion_tokens is None and tokenizer is not None:
        joined = "".join(state.output_text_parts)
        if joined:
            try:
                completion_tokens = int(tokenizer(joined))
                token_count_source = "tokenizer"
            except Exception:
                completion_tokens = None
    total_tokens = (
        prompt_tokens + completion_tokens
        if prompt_tokens is not None and completion_tokens is not None
        else None
    )
    cache_hit_rate = None
    uncached_input_tokens = None
    if state.cached_tokens is not None and prompt_tokens is not None and prompt_tokens > 0:
        cache_hit_rate = rounded(max(0.0, min(1.0, state.cached_tokens / prompt_tokens)), 6)
        uncached_input_tokens = max(0, prompt_tokens - state.cached_tokens)
    tpot = None
    if (
        is_stream
        and ttft_any is not None
        and completion_tokens is not None
        and completion_tokens > 1
        and e2e_ms >= ttft_any
    ):
        tpot = (e2e_ms - ttft_any) / (completion_tokens - 1)
    decode_ms = round(e2e_ms - ttft_any, 5) if ttft_any is not None else None
    output_tps = None
    if (
        completion_tokens is not None
        and completion_tokens > 1
        and decode_ms is not None
        and decode_ms > 0
    ):
        output_tps = (completion_tokens - 1) / (decode_ms / 1000.0)
    prefill_tps = None
    if prompt_tokens is not None and prompt_tokens > 0 and ttft_any is not None and ttft_any > 0:
        prefill_tps = prompt_tokens / (ttft_any / 1000.0)
    record: dict[str, Any] = {
        "request_id": request_id,
        "route_id": _route_hash(route_token),
        **{k: context[k] for k in ("task_id", "attempt_no", "runner_seq", "instance_id", "agent_run_id", "turn") if k in context},
        "method": method,
        "path": path,
        "api": api,
        "model": state.model or "unknown",
        "stream": bool(is_stream),
        "status": status,
        "error_type": (error_type or state.stream_error or None),
        "request_bytes": request_bytes,
        "response_bytes": response_bytes,
        "stream_chunk_count": stream_chunk_count,
        "ttft_ms": rounded(ttft_any),
        "ttft_visible_ms": rounded(ttft_visible),
        "ttft_content_ms": rounded(ttft_content),
        "ttft_reasoning_ms": rounded(ttft_reasoning),
        "tpot_ms": rounded(tpot),
        "e2e_ms": rounded(e2e_ms),
        "decode_ms": decode_ms,
        "output_tps": rounded(output_tps, 3),
        "prefill_tps": rounded(prefill_tps, 3),
        "inter_chunk_ms": state.inter_chunk_ms,
        "inter_chunk_avg_ms": rounded(
            sum(state.inter_chunk_ms) / len(state.inter_chunk_ms) if state.inter_chunk_ms else None
        ),
        "inter_chunk_count": len(state.inter_chunk_ms),
        "input_tokens": prompt_tokens,
        "output_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "cached_tokens": state.cached_tokens,
        "uncached_input_tokens": uncached_input_tokens,
        "cache_hit_rate": cache_hit_rate,
        "reasoning_tokens": state.reasoning_tokens,
        "token_count_source": token_count_source,
        "input_token_count_source": input_token_count_source,
        "finish_reason": state.finish_reason,
        "tool_call_count": state.tool_call_count,
        "started_at": _iso_now(started_perf),
        "finished_at": _iso_now(finished_perf),
    }
    return record


def _route_hash(token: str) -> str | None:
    if not token:
        return None
    import hashlib

    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


def _iso_now(perf: float) -> str:
    # Map the monotonic perf value back to wall-clock for trace timestamps.
    import time
    from datetime import datetime, timezone

    return datetime.fromtimestamp(time.time() - (time.perf_counter() - perf), tz=timezone.utc).isoformat().replace(
        "+00:00", "Z"
    )

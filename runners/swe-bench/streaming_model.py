"""Streaming mini-swe-agent model adapter.

mini-swe-agent's stock LitellmModel calls ``litellm.completion`` without
``stream=True``. This Runner needs streaming so the perf proxy can observe
TTFT / TPOT for every model call. The adapter asks the OpenAI-compatible
upstream for SSE chunks and lets litellm rebuild a normal ModelResponse, so the
rest of mini-swe-agent (tool calls, messages, trajectories) is unchanged.
"""
from __future__ import annotations

import os

os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "True")
os.environ.setdefault("MSWEA_COST_TRACKING", "ignore_errors")

import litellm  # noqa: E402
from minisweagent.models.litellm_model import LitellmModel  # noqa: E402
from minisweagent.models.utils.actions_toolcall import BASH_TOOL  # noqa: E402

# litellm's provider-resolution fallback prints an ANSI "Provider List" banner
# plus blank lines to stdout on every miss (observed once per model call in the
# Runner). It is purely debug guidance; suppress it so Runner logs contain only
# real Runner/agent output. Exceptions are still raised normally.
litellm.suppress_debug_info = True


class StreamingLitellmModel(LitellmModel):
    """LitellmModel variant that consumes SSE and returns a full response."""

    def _query(self, messages: list[dict[str, str]], **kwargs):
        options = dict(self.config.model_kwargs | kwargs)
        options.pop("stream", None)
        turn = getattr(self, "_swe_turn", 0) + 1
        self._swe_turn = turn
        extra_headers = dict(options.get("extra_headers") or {})
        extra_headers["X-Swe-Turn"] = str(turn)
        options["extra_headers"] = extra_headers
        stream = litellm.completion(
            model=self.config.model_name,
            messages=messages,
            tools=[BASH_TOOL],
            stream=True,
            **options,
        )
        try:
            chunks = list(stream)
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                close()
        if not chunks:
            raise RuntimeError("streaming model returned no chunks")
        response = litellm.stream_chunk_builder(chunks, messages=messages)
        if response is None:
            raise RuntimeError("litellm.stream_chunk_builder returned None")
        return response

    def _calculate_cost(self, response) -> dict[str, float]:
        # Cost accounting is not meaningful for arbitrary internal endpoints
        # and must never trigger a network/model-cost-registry lookup here.
        return {"cost": 0.0}

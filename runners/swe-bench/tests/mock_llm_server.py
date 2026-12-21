#!/usr/bin/env python3
"""Standalone mock OpenAI-compatible SSE server for local container E2E.

It intentionally returns streaming tool calls without usage, causing
swe-bench-perf-proxy to exercise its local tokenizer fallback. Each pair of
calls makes mini-swe-agent create a mock patch then submit it via the normal
COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT protocol.
"""
from __future__ import annotations

import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PATCH = "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-old\n+new\n"
COMMAND_CREATE = "python -c \"open('patch.txt','w').write(" + repr(PATCH) + ")\""
COMMAND_SUBMIT = (
    "python -c \"print('COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT'); "
    "print(open('patch.txt').read(), end='')\""
)


class State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.calls = 0


def make_handler(state: State):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            pass

        def do_POST(self) -> None:
            length = int(self.headers.get("content-length", "0"))
            raw = self.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                body = {}
            with state.lock:
                state.calls += 1
                n = state.calls
            command = COMMAND_CREATE if n % 2 == 1 else COMMAND_SUBMIT
            tool_call = {
                "index": 0,
                "id": f"call_{n}",
                "type": "function",
                "function": {"name": "bash", "arguments": json.dumps({"command": command})},
            }
            if not body.get("stream", False):
                payload = {
                    "id": f"chatcmpl-{n}",
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": "mock-model",
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": None, "tool_calls": [tool_call]}, "finish_reason": "tool_calls"}],
                }
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            args = tool_call["function"]["arguments"]
            tool_call["function"]["arguments"] = ""
            base = {
                "id": f"chatcmpl-{n}",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "mock-model",
            }
            chunks = [
                {**base, "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [tool_call]}, "finish_reason": None}]},
                {**base, "choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[: len(args) // 2]}}]}, "finish_reason": None}]},
                {**base, "choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[len(args) // 2 :]}}]}, "finish_reason": None}]},
                {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
            ]
            for chunk in chunks:
                self.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.015)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=9000)
    args = parser.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(State()))
    print(f"mock LLM listening on {args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()


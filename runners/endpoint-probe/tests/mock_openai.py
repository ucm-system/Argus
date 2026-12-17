#!/usr/bin/env python3
"""endpoint-probe 离线冒烟用的最小 OpenAI 兼容 mock 服务（仅测试使用）。

运行期镜像不依赖 Python；这只是宿主测试脚本用标准库起的本地 HTTP 服务。

- GET  /v1/models            -> {"data":[{"id":"mock-model"}]}
- POST /v1/chat/completions  -> stream=true 返回带 data: 的 SSE；stream=false 返回非空 content
- --fail-mt N --fail-status S -> 当请求体 max_tokens == N 时返回 HTTP S（错误 JSON），用于故障用例
- 所有请求以 JSONL 追加写入 --requests 指定的文件，供测试断言请求次数与请求体
"""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse


class MockHandler(BaseHTTPRequestHandler):
    request_log = ""
    fail_mt = -1
    fail_status = 500

    def log_message(self, fmt, *args):  # 静默访问日志，避免污染测试输出
        pass

    def _record(self, method, path, body):
        entry = {
            "method": method,
            "path": path,
            "body": body,
            "authorization": self.headers.get("Authorization"),
        }
        with open(self.request_log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def _send_bytes(self, status, content_type, payload):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _send_json(self, status, value):
        self._send_bytes(status, "application/json", json.dumps(value).encode("utf-8"))

    def do_GET(self):
        path = urlparse(self.path).path
        self._record("GET", path, None)
        if path == "/v1/models":
            self._send_json(200, {"object": "list", "data": [{"id": "mock-model"}]})
        else:
            self._send_json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        path = urlparse(self.path).path
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else None
        except (ValueError, UnicodeDecodeError):
            body = None
        self._record("POST", path, body)

        if path != "/v1/chat/completions":
            self._send_json(404, {"error": {"message": "not found"}})
            return
        if (
            self.fail_status
            and body is not None
            and body.get("max_tokens") == self.fail_mt
        ):
            self._send_json(self.fail_status, {"error": {"message": "mock failure"}})
            return

        if body is not None and body.get("stream") is True:
            payload = (
                'data: {"id":"mock","object":"chat.completion.chunk",'
                '"choices":[{"delta":{"content":"ok"}}]}\n\n'
                "data: [DONE]\n\n"
            ).encode("utf-8")
            self._send_bytes(200, "text/event-stream", payload)
        else:
            self._send_json(
                200,
                {
                    "id": "mock",
                    "object": "chat.completion",
                    "choices": [
                        {"message": {"role": "assistant", "content": "ok"}}
                    ],
                },
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port-file", required=True)
    parser.add_argument("--requests", required=True)
    parser.add_argument("--fail-mt", type=int, default=-1)
    parser.add_argument("--fail-status", type=int, default=500)
    args = parser.parse_args()

    MockHandler.request_log = args.requests
    MockHandler.fail_mt = args.fail_mt
    MockHandler.fail_status = args.fail_status
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    server.daemon_threads = True
    with open(args.port_file, "w", encoding="utf-8") as handle:
        handle.write(str(server.server_address[1]))
        handle.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

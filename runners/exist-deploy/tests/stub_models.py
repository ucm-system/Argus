#!/usr/bin/env python3
"""exist-deploy 回归测试用的最小 /models stub（返回多个模型，供 #369 复现/防回归）。

模型列表特意超过管道缓冲区（约 160 KiB），这样旧的 `sed | head -n 1` 在
set -o pipefail 下稳定触发 SIGPIPE(141)，而不是靠调度运气。
"""
import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODELS = ["stub-first-model"] + [
    f"stub-extra-{i:04d}-" + ("x" * 64) for i in range(1, 2048)
]
MODELS_REQUESTS = 0
COUNTER_LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        global MODELS_REQUESTS
        path = self.path.split("?", 1)[0].rstrip("/")
        if path == "/__requests":
            with COUNTER_LOCK:
                count = MODELS_REQUESTS
            body = json.dumps({"models": count}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path in ("/v1/models", "/models"):
            with COUNTER_LOCK:
                MODELS_REQUESTS += 1
            body = json.dumps(
                {"object": "list", "data": [{"id": m, "object": "model"} for m in MODELS]}
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, fmt, *args):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port-file", required=True)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    with open(args.port_file, "w", encoding="utf-8") as f:
        f.write(f"{server.server_address[1]}\n")
        f.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

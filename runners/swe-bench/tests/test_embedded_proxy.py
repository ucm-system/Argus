"""Regression tests for the per-Runner embedded proxy upstream URL contract."""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RUNNER_DIR = Path(__file__).resolve().parents[1]
if str(RUNNER_DIR) not in sys.path:
    sys.path.insert(0, str(RUNNER_DIR))

from embedded_proxy import EmbeddedPerfProxy, normalize_upstream_url


class UpstreamHandler(BaseHTTPRequestHandler):
    paths: list[str] = []
    lock = threading.Lock()

    def log_message(self, fmt, *args):  # noqa: A003
        return

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(length)
        with self.lock:
            self.paths.append(self.path)
        body = (
            'data: {"id":"c","object":"chat.completion.chunk","model":"m",'
            '"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n'
            'data: {"id":"c","object":"chat.completion.chunk","model":"m",'
            '"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
            "data: [DONE]\n\n"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class EmbeddedProxyUpstreamTests(unittest.TestCase):
    def test_normalize_upstream_url_accepts_v1_and_root(self) -> None:
        self.assertEqual(normalize_upstream_url("http://model:8000"), "http://model:8000")
        self.assertEqual(normalize_upstream_url("http://model:8000/"), "http://model:8000")
        self.assertEqual(normalize_upstream_url("http://model:8000/v1"), "http://model:8000")
        self.assertEqual(normalize_upstream_url("http://model:8000/v1/"), "http://model:8000")
        self.assertEqual(normalize_upstream_url("https://host/gateway/v1"), "https://host/gateway")

    def test_proxy_forwards_chat_completions_for_v1_and_root_base(self) -> None:
        UpstreamHandler.paths = []
        upstream = ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
        upstream_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        upstream_thread.start()
        root = f"http://127.0.0.1:{upstream.server_address[1]}"
        try:
            for suffix in ("", "/v1", "/v1/"):
                with self.subTest(upstream_base=suffix), tempfile.TemporaryDirectory() as tmp:
                    proxy = EmbeddedPerfProxy(
                        upstream_url=root + suffix,
                        data_dir=Path(tmp) / "trace",
                    ).start()
                    try:
                        req = urllib.request.Request(
                            proxy.base_url + "/v1/chat/completions",
                            data=json.dumps({"model": "m", "stream": True, "messages": []}).encode(),
                            headers={"Content-Type": "application/json"},
                            method="POST",
                        )
                        with urllib.request.urlopen(req, timeout=10) as resp:
                            body = resp.read().decode()
                            self.assertEqual(resp.status, 200)
                            self.assertIn("data: [DONE]", body)
                        with UpstreamHandler.lock:
                            self.assertEqual(UpstreamHandler.paths[-1], "/v1/chat/completions")
                    finally:
                        proxy.stop()
        finally:
            upstream.shutdown()
            upstream.server_close()
            upstream_thread.join(timeout=3)


if __name__ == "__main__":
    unittest.main()


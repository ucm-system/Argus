#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""encode-cache 离线冒烟用的 OpenAI 兼容多模态模拟服务。

模拟两类缓存，便于断言 Runner 的请求确实满足「KV miss + encode 命中/未命中」：
  * KV/prefix cache：key = 完整文本 + 图片字节 hash 列表的元组（nonce 唯一则不会命中）；
  * encode cache：key = 图片字节 hash（同一图片第二次出现才算命中）。

只在第一次遇到某张图片时 sleep --encode-delay 秒，再统一 sleep --prefill-delay；
首次 token 以 SSE chunked 响应立即 flush，客户端据此测 TTFT。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


class State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.seq = 0
        self.kv_cache: set[tuple[Any, ...]] = set()
        self.encode_cache: set[str] = set()
        self.log_path: Path | None = None
        self.model = "mock-vl"
        self.encode_delay = 0.08
        self.prefill_delay = 0.008
        self.api_key = ""

    def log(self, record: dict[str, Any]) -> None:
        if not self.log_path:
            return
        with self.lock:
            self.log_path.open("a", encoding="utf-8").write(
                json.dumps(record, ensure_ascii=False) + "\n"
            )


STATE = State()


def _decode_data_uri(url: str) -> bytes | None:
    if not isinstance(url, str) or not url.startswith("data:"):
        return None
    try:
        head, body = url.split(",", 1)
    except ValueError:
        return None
    try:
        return base64.b64decode(body, validate=True)
    except Exception:
        return None


def _decode_base64(text: str) -> bytes | None:
    try:
        return base64.b64decode(text, validate=True)
    except Exception:
        return None


def _video_hash_from_uri(url: str) -> str | None:
    if not isinstance(url, str) or not url.startswith("data:video/jpeg;base64,"):
        data = _decode_data_uri(url)
        return hashlib.sha256(data).hexdigest() if data is not None else None
    payload = url.split(",", 1)[1]
    hasher = hashlib.sha256()
    count = 0
    for frame_b64 in payload.split(","):
        frame = _decode_base64(frame_b64)
        if frame is None:
            continue
        hasher.update(len(frame).to_bytes(8, "little"))
        hasher.update(frame)
        count += 1
    return hasher.hexdigest() if count else None


def _collect_prompt(messages: Any) -> tuple[str, list[dict[str, str]]]:
    texts: list[str] = []
    media: list[dict[str, str]] = []
    if not isinstance(messages, list):
        return "", []
    for message in messages:
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str):
            texts.append(content)
            continue
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict):
                continue
            part_type = part.get("type")
            if part_type == "text":
                texts.append(str(part.get("text") or ""))
            elif part_type == "image_url":
                image = part.get("image_url") or {}
                url = image.get("url") if isinstance(image, dict) else None
                data = _decode_data_uri(url or "")
                if data is not None:
                    media.append({"kind": "image", "sha256": hashlib.sha256(data).hexdigest()})
            elif part_type == "input_audio":
                audio = part.get("input_audio") or {}
                if isinstance(audio, dict):
                    data = _decode_base64(str(audio.get("data") or ""))
                    if data is not None:
                        media.append({"kind": "audio", "sha256": hashlib.sha256(data).hexdigest()})
            elif part_type == "audio_url":
                audio = part.get("audio_url") or {}
                url = audio.get("url") if isinstance(audio, dict) else None
                data = _decode_data_uri(url or "")
                if data is not None:
                    media.append({"kind": "audio", "sha256": hashlib.sha256(data).hexdigest()})
            elif part_type == "video_url":
                video = part.get("video_url") or {}
                url = video.get("url") if isinstance(video, dict) else None
                digest = _video_hash_from_uri(url or "")
                if digest is not None:
                    media.append({"kind": "video", "sha256": digest})
    return "\n".join(texts), media


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: Any) -> None:  # noqa: D401 - 静默单请求日志
        return

    def _auth_ok(self) -> bool:
        if not STATE.api_key:
            return True
        return (self.headers.get("Authorization") or "") == f"Bearer {STATE.api_key}"

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()
        self.close_connection = True

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?", 1)[0].rstrip("/").endswith("/models"):
            if not self._auth_ok():
                self._send_json(401, {"error": {"message": "unauthorized"}})
                return
            self._send_json(200, {
                "object": "list",
                "data": [{"id": STATE.model, "object": "model", "created": 0,
                          "owned_by": "argus"}],
            })
            return
        self._send_json(404, {"error": {"message": "not found"}})

    def do_POST(self) -> None:  # noqa: N802
        if not self.path.split("?", 1)[0].rstrip("/").endswith("/chat/completions"):
            self._send_json(404, {"error": {"message": "not found"}})
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length)
        try:
            request = json.loads(raw or b"{}")
        except Exception:
            self._send_json(400, {"error": {"message": "bad json"}})
            return
        if not self._auth_ok():
            self._send_json(401, {"error": {"message": "unauthorized"}})
            return

        text, media = _collect_prompt(request.get("messages"))
        nonce_match = re.search(r"Nonce\s+([0-9a-fA-F]+)", text)
        nonce = nonce_match.group(1) if nonce_match else ""
        media_hashes = [entry["sha256"] for entry in media]
        media_kinds = [entry["kind"] for entry in media]
        kv_key = (text, tuple((entry["kind"], entry["sha256"]) for entry in media))
        with STATE.lock:
            STATE.seq += 1
            seq = STATE.seq
            kv_hit = kv_key in STATE.kv_cache
            STATE.kv_cache.add(kv_key)
            if media_hashes:
                encode_hit = all(digest in STATE.encode_cache for digest in media_hashes)
                STATE.encode_cache.update(media_hashes)
            else:
                encode_hit = False

        # 请求处理耗时：只有 encode 未命中才付出 encode_delay；prefill_delay 所有请求都付。
        delay = STATE.prefill_delay
        if media_hashes and not encode_hit:
            delay += STATE.encode_delay
        send_headers_at = time.perf_counter()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.flush()
        if delay > 0:
            # 保持延迟落在从收到请求到首 token 之间，请求头立即返回模拟真实流式服务。
            time.sleep(max(0.0, delay - (time.perf_counter() - send_headers_at)))
        first = {
            "id": f"mock-{seq}",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": request.get("model") or STATE.model,
            "choices": [{
                "index": 0,
                "delta": {"role": "assistant", "content": "A"},
                "finish_reason": None,
            }],
        }
        model_name = request.get("model") or STATE.model
        last = {
            "id": f"mock-{seq}",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": model_name,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }
        usage = {
            "id": f"mock-{seq}",
            "object": "chat.completion.chunk",
            "created": 0,
            "model": model_name,
            "choices": [],
            "usage": {
                "prompt_tokens": 12 + 4 * len(media_hashes),
                "completion_tokens": 1,
                "total_tokens": 13 + 4 * len(media_hashes),
            },
        }
        try:
            self._write_chunk(("data: " + json.dumps(first, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self._write_chunk(("data: " + json.dumps(last, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self._write_chunk(("data: " + json.dumps(usage, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self._write_chunk(b"data: [DONE]\n\n")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        self.close_connection = True
        image_hashes = [entry["sha256"] for entry in media if entry["kind"] == "image"]
        STATE.log({
            "seq": seq,
            "nonce": nonce,
            "media_count": len(media),
            "media_kinds": media_kinds,
            "media_sha256": media_hashes,
            "num_images": len(image_hashes),
            "image_sha256": image_hashes,
            "kv_hit": kv_hit,
            "encode_hit": encode_hit,
            "model": request.get("model") or STATE.model,
            "stream": bool(request.get("stream")),
            "max_tokens": request.get("max_tokens"),
        })

    def _write_chunk(self, data: bytes) -> None:
        self.wfile.write(f"{len(data):x}\r\n".encode("ascii") + data + b"\r\n")
        self.wfile.flush()


def main() -> int:
    parser = argparse.ArgumentParser(description="encode-cache smoke mock endpoint")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--port-file", default="")
    parser.add_argument("--model", default="mock-vl")
    parser.add_argument("--encode-delay", type=float, default=0.08)
    parser.add_argument("--prefill-delay", type=float, default=0.008)
    parser.add_argument("--log", default="")
    parser.add_argument("--api-key", default="")
    args = parser.parse_args()

    STATE.model = args.model
    STATE.encode_delay = max(0.0, args.encode_delay)
    STATE.prefill_delay = max(0.0, args.prefill_delay)
    STATE.api_key = args.api_key
    STATE.log_path = Path(args.log) if args.log else None
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    port = server.server_address[1]
    if args.port_file:
        Path(args.port_file).write_text(str(port), encoding="utf-8")
    print(f"mock encode-cache endpoint listening on http://{args.host}:{port}/v1", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

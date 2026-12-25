#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 Argus
# SPDX-License-Identifier: Apache-2.0
"""在本地用模拟 OpenAI 服务逐个验证已收纳数据集（真实 evalscope + 离线开关）。

用法（容器内示例）：
  python3 /runner-tests/validate_datasets.py \
      --dataset-base /mnt/private/dataset/evalscope \
      --output /tmp/evalscope-validation

设计为可在 `docker run --network none --read-only` 的容器里运行：
  * 模拟服务只监听 127.0.0.1 的临时端口；
  * 所有数据集都要求真实加载/推理/判分并产出 evalscope 原生报告；
  * 任何数据集 rc/status/metrics/errored 不满足即失败（非 0 退出）。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_RUNNER_DIR = HERE.parent
TEXT_DATASETS = [
    "aime24", "aime25", "aime26", "arc", "arc_agi_2", "ceval", "cmath",
    "cmmlu", "general_fc", "gpqa_diamond", "gsm8k", "longbench_v2", "mmlu",
]
MULTIMODAL_DATASETS = [
    "cmmmu", "mmmu_pro", "gsm8k_v", "omni_bench", "seed_bench_2_plus", "docvqa",
]
ALL_DATASETS = TEXT_DATASETS + MULTIMODAL_DATASETS


class MockHandler(BaseHTTPRequestHandler):
    requests: Counter = Counter()
    secrets: list[str] = []

    def log_message(self, *args):  # noqa: D401 - silence per-request logging
        return

    def _send(self, code: int, obj: dict, ctype: str = "application/json") -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            self._send(200, {"object": "list", "data": [
                {"id": "mock-model", "object": "model", "created": 0, "owned_by": "argus"}]})
        else:
            self._send(200, {"ok": True})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length)
        try:
            request = json.loads(raw or b"{}")
        except Exception:
            request = {}
        MockHandler.requests["total"] += 1
        # 输出同时覆盖选择题（ANSWER: A）与数值题（\boxed{18}）；判分正确与否不重要，
        # 这里验证的是请求链路、解析、判分和报告产物完整走通。
        content = "ANSWER: A\n\\boxed{18}"
        message = {"role": "assistant", "content": content}
        finish = "stop"
        tools = request.get("tools")
        if tools:
            fn = (tools[0] or {}).get("function", {})
            message = {
                "role": "assistant", "content": None,
                "tool_calls": [{
                    "id": "call_mock_1", "type": "function",
                    "function": {"name": fn.get("name", "mock_tool"), "arguments": "{}"},
                }],
            }
            finish = "tool_calls"
        if request.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunk = {"id": "mock", "object": "chat.completion.chunk", "created": 0,
                     "model": request.get("model", "mock-model"),
                     "choices": [{"index": 0, "delta": message, "finish_reason": None}]}
            self.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
            chunk2 = {"id": "mock", "object": "chat.completion.chunk", "created": 0,
                      "model": request.get("model", "mock-model"),
                      "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]}
            self.wfile.write(("data: " + json.dumps(chunk2, ensure_ascii=False) + "\n\n").encode("utf-8"))
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return
        self._send(200, {
            "id": "mock", "object": "chat.completion", "created": 0,
            "model": request.get("model", "mock-model"),
            "choices": [{"index": 0, "message": message, "finish_reason": finish}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
        })


def scan_secret(root: Path, secret: str) -> list[str]:
    hits = []
    for path in root.rglob("*"):
        try:
            if not path.is_file() or path.stat().st_size > 5 * 1024 * 1024:
                continue
            if secret in path.read_text(encoding="utf-8", errors="ignore"):
                hits.append(path.relative_to(root).as_posix())
        except OSError:
            continue
    return hits


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset-base", default="/mnt/private/dataset/evalscope")
    parser.add_argument("--runner-dir", default=os.environ.get("EVALSCOPE_RUNNER_DIR", str(DEFAULT_RUNNER_DIR)))
    parser.add_argument("--output", default="")
    parser.add_argument("--limit", type=int, default=1)
    parser.add_argument("--datasets", nargs="+", default=ALL_DATASETS)
    parser.add_argument("--report", default="")
    args = parser.parse_args(argv)

    dataset_base = Path(args.dataset_base)
    runner_dir = Path(args.runner_dir)
    output_root = Path(args.output) if args.output else Path(tempfile.mkdtemp(prefix="evalscope-validation-"))
    output_root.mkdir(parents=True, exist_ok=True)
    if not dataset_base.is_dir():
        print(f"dataset base not found: {dataset_base}", file=sys.stderr)
        return 2
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    records: list[dict] = []
    failed = False
    for dataset in args.datasets:
        out_dir = output_root / dataset
        if out_dir.exists():
            import shutil
            shutil.rmtree(out_dir)
        out_dir.mkdir(parents=True)
        secret = f"validate-secret-{dataset}-12345"
        params = output_root / f"{dataset}.params.jsonl"
        params.write_text(json.dumps({
            "datasets": [dataset],
            "dataset_base_path": str(dataset_base),
            "batch_size": 8,
            "limit": args.limit,
            "ignore_errors": True,
            "enable_multimodal": dataset in MULTIMODAL_DATASETS,
            "collect_perf": False,
            "extra_info": "offline-validation",
        }, ensure_ascii=False) + "\n", encoding="utf-8")
        env = dict(os.environ)
        env.update({
            "AG_OUTPUT_DIR": str(out_dir),
            "AG_TASK_ID": f"validate-{dataset}",
            "AG_ATTEMPT": "1",
            "AG_RUNNER_SEQ": "1",
            "AG_SERVED_URL": f"http://127.0.0.1:{port}/v1",
            "AG_SERVED_MODEL_NAME": "mock-model",
            "ENDPOINT_API_KEY": secret,
            "HF_HUB_OFFLINE": "1",
            "HF_DATASETS_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "MODELSCOPE_OFFLINE": "1",
            "PYTHONUTF8": "1",
        })
        started = time.time()
        log_path = output_root / f"{dataset}.runner-console.log"
        with log_path.open("w", encoding="utf-8", errors="replace") as sink:
            proc = subprocess.run(
                ["bash", str(runner_dir / "run.sh"), "--params-file", str(params)],
                cwd=str(output_root), env=env, stdout=sink, stderr=subprocess.STDOUT,
                timeout=1800,
            )
        elapsed = round(time.time() - started, 1)
        checks: list[str] = []
        result: dict = {}
        try:
            result = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
        except Exception as exc:
            checks.append(f"result.json unreadable: {exc}")
        metrics = result.get("metrics") or []
        if proc.returncode != 0:
            checks.append(f"runner exit={proc.returncode}")
        if result.get("status") != "succeeded":
            checks.append(f"status={result.get('status')}")
        if not metrics:
            checks.append("no metrics")
        for filename in ("result.csv", "result.html", "evaluation_summary.csv"):
            if not (out_dir / filename).is_file():
                checks.append(f"missing {filename}")
        report_files = sorted((out_dir / "evalscope_out" / "reports").rglob("*.json"))
        if not report_files:
            checks.append("no native report json")
        requested = succeeded = errored = 0
        incomplete = False
        for report_file in report_files:
            try:
                report = json.loads(report_file.read_text(encoding="utf-8"))
                summary = report.get("execution_summary") or {}
                requested += int(summary.get("requested") or 0)
                succeeded += int(summary.get("succeeded") or 0)
                errored += int(summary.get("errored") or 0)
                incomplete = incomplete or bool(summary.get("incomplete"))
            except Exception as exc:
                checks.append(f"bad report {report_file.name}: {exc}")
        if requested <= 0:
            checks.append("requested=0")
        if errored != 0:
            checks.append(f"errored={errored}")
        if incomplete:
            checks.append("execution incomplete")
        secret_hits = scan_secret(out_dir, secret)
        if secret_hits:
            checks.append("secret leaked in: " + ", ".join(secret_hits))
        subsets = [m for m in metrics if (m.get("labels") or {}).get("subset")]
        record = {
            "dataset": dataset,
            "rc": proc.returncode,
            "status": result.get("status"),
            "elapsed_s": elapsed,
            "requested": requested,
            "succeeded": succeeded,
            "errored": errored,
            "metrics": len(metrics),
            "subsets": len(subsets),
            "report_files": len(report_files),
            "native_reports": [str(p.relative_to(out_dir)) for p in report_files],
            "output": str(out_dir),
            "checks": checks,
        }
        records.append(record)
        status = "PASS" if not checks else "FAIL"
        print(f"{status} {dataset}: requested={requested} succeeded={succeeded} errored={errored} "
              f"metrics={len(metrics)} subsets={len(subsets)} elapsed={elapsed}s", flush=True)
        if checks:
            failed = True
            print("  " + "; ".join(checks), flush=True)
            print("  console tail: " + " / ".join(
                log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-5:]), flush=True)
    print(f"mock requests: {MockHandler.requests['total']}")
    summary = {
        "dataset_base": str(dataset_base),
        "limit": args.limit,
        "datasets": records,
        "failed": failed,
    }
    report_path = Path(args.report) if args.report else output_root / "validation-summary.json"
    report_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"summary: {report_path}")
    server.shutdown()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

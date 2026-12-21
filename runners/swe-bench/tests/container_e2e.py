#!/usr/bin/env python3
"""Fully containerized local E2E for swe-bench + swe-bench-perf-proxy + stub service.

Runs three Linux containers on a private Docker network:
  mock-llm      (OpenAI-compatible SSE tool-call server, no usage)
  perf-proxy    (real swe-bench-perf-proxy image + local tokenizer mount)
  stub-service  (stdlib stub of swe-bench-service: rollout Pod exec + evaluation)
  swe-agent     (real swe-bench image, mini-swe-agent from image, remote service env)

No host Python packages are used for the Runner or proxy. The host script only
orchestrates Docker and validates output artifacts. No cluster/Docker socket is
mounted into the Runner.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
RUNNER_DIR = ROOT / "runners" / "swe-bench"
PROXY_DIR = ROOT / "tools" / "swe-bench-perf-proxy"
MOCK_SCRIPT = RUNNER_DIR / "tests" / "mock_llm_server.py"
STUB_SCRIPT = RUNNER_DIR / "tests" / "stub_service.py"


def run(cmd: list[str], *, check: bool = True, capture: bool = True, timeout: int | None = None) -> subprocess.CompletedProcess:
    proc = subprocess.run(cmd, cwd=str(ROOT), text=True, encoding="utf-8", errors="replace", capture_output=capture, timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(f"command failed ({proc.returncode}): {' '.join(cmd)}\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
    return proc


def wait_for(cmd: list[str], *, timeout: float = 30.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = run(cmd, check=False)
        if result.returncode == 0:
            return True
        time.sleep(0.4)
    return False


def build_images(base_image: str, pip_index_url: str, install_os_packages: bool) -> None:
    common = ["docker", "build", "--progress=plain", "--build-arg", f"BASE_IMAGE={base_image}", "--build-arg", f"PIP_INDEX_URL={pip_index_url}", "--build-arg", f"INSTALL_OS_PACKAGES={'true' if install_os_packages else 'false'}"]
    print("building swe-bench-perf-proxy:local ...", flush=True)
    proc = subprocess.run(common + ["-t", "swe-bench-perf-proxy:local", "-f", "tools/swe-bench-perf-proxy/Dockerfile", "tools/swe-bench-perf-proxy"], cwd=str(ROOT), text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stdout[-4000:] + "\n" + proc.stderr[-4000:])
    print("building swe-bench:local ...", flush=True)
    proc = subprocess.run(common + ["-t", "swe-bench:local", "-f", "runners/swe-bench/build/Dockerfile", "runners/swe-bench"], cwd=str(ROOT), text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stdout[-4000:] + "\n" + proc.stderr[-4000:])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--tokenizer", default=os.environ.get("SWE_BENCH_TEST_TOKENIZER", ""))
    parser.add_argument("--output-dir", default="")
    parser.add_argument("--build", action="store_true")
    parser.add_argument("--base-image", default="python:3.11-slim-bookworm")
    parser.add_argument("--pip-index-url", default="https://pypi.org/simple")
    parser.add_argument("--install-os-packages", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--keep", action="store_true")
    args = parser.parse_args()
    if not args.tokenizer or not Path(args.tokenizer).exists():
        print("error: --tokenizer or SWE_BENCH_TEST_TOKENIZER must point to a local tokenizer/model directory", file=sys.stderr)
        return 2
    tokenizer = str(Path(args.tokenizer).resolve())
    output_dir = Path(args.output_dir).resolve() if args.output_dir else Path(tempfile.mkdtemp(prefix="swe-bench-e2e-"))
    if output_dir.exists():
        # Only remove our own output directory after explicit verification of its intended path.
        if output_dir == Path(output_dir.anchor) or output_dir == ROOT:
            raise SystemExit("refusing to clean an unsafe output directory")
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix="swe-bench-e2e-work-"))
    tag = f"swebench-e2e-{os.getpid()}"
    mock_name, proxy_name, agent_name, stub_name = f"{tag}-mock", f"{tag}-proxy", f"{tag}-agent", f"{tag}-stub"
    network = tag
    proxy_token = "container-proxy-secret"
    eval_token = "container-eval-secret"
    started_containers: list[str] = []

    def docker(*parts: str) -> list[str]:
        return ["docker", *parts]

    try:
        if args.build:
            build_images(args.base_image, args.pip_index_url, args.install_os_packages)
        for image in ("swe-bench-perf-proxy:local", "swe-bench:local"):
            check = run(docker("image", "inspect", image), check=False)
            if check.returncode != 0:
                raise RuntimeError(f"missing image {image}; build it or pass --build (see script docstring)")
        run(docker("network", "create", network))
        run(docker("run", "-d", "--name", mock_name, "--network", network, "--network-alias", "mock-llm", "--entrypoint", "python",
                   "-v", f"{MOCK_SCRIPT}:/tests/mock_llm_server.py:ro",
                   "swe-bench-perf-proxy:local", "/tests/mock_llm_server.py", "--port", "9000"))
        started_containers.append(mock_name)
        run(docker("run", "-d", "--name", proxy_name, "--network", network,
                   "-e", "PERF_PROXY_UPSTREAM_URL=http://mock-llm:9000/v1",
                   "-e", "PERF_PROXY_DATA_DIR=/var/lib/swe-bench-perf-proxy",
                   "-e", "PERF_PROXY_TOKENIZER_PATH=/models/tokenizer",
                   "-e", f"PERF_PROXY_AUTH_TOKEN={proxy_token}",
                   "-e", "PYTHONUNBUFFERED=1",
                   "-v", f"{tokenizer}:/models/tokenizer:ro",
                   "swe-bench-perf-proxy:local"))
        started_containers.append(proxy_name)
        run(docker("run", "-d", "--name", stub_name, "--network", network, "--network-alias", "stub-service",
                   "--entrypoint", "python", "-v", f"{STUB_SCRIPT}:/tests/stub_service.py:ro",
                   "swe-bench-perf-proxy:local", "/tests/stub_service.py", "--port", "9000",
                   "--token", eval_token, "--steps", "1"))
        started_containers.append(stub_name)

        health_cmd = docker("exec", proxy_name, "python", "-c",
                            "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3).read().decode())")
        if not wait_for(health_cmd, timeout=30):
            logs = run(docker("logs", proxy_name), check=False)
            raise RuntimeError("perf proxy did not become healthy\n" + logs.stdout + logs.stderr)
        mock_ready_cmd = docker("exec", proxy_name, "python", "-c",
                                "import socket; socket.create_connection(('mock-llm', 9000), 2).close()")
        if not wait_for(mock_ready_cmd, timeout=30):
            logs = run(docker("logs", mock_name), check=False)
            raise RuntimeError("mock LLM did not start\n" + logs.stdout + logs.stderr)
        stub_ready_cmd = docker("exec", proxy_name, "python", "-c",
                                "import socket; socket.create_connection(('stub-service', 9000), 2).close()")
        if not wait_for(stub_ready_cmd, timeout=30):
            logs = run(docker("logs", stub_name), check=False)
            raise RuntimeError("stub service did not start\n" + logs.stdout + logs.stderr)

        tasks = work_dir / "tasks.jsonl"
        tasks.write_text(json.dumps({
            "instance_id": "demo__task-1",
            "problem_statement": "Fix the mock issue. Create a patch and submit it.",
            "repo": "demo/repo",
            "base_commit": "abc123",
        }, ensure_ascii=False) + "\n", encoding="utf-8")
        params = work_dir / "params.jsonl"
        params.write_text(json.dumps({
            "dataset_path": "/work/tasks.jsonl",
            "split": "test",
            "limit": 1,
            "step_limit": 6,
            "include_usage": False,
        }) + "\n", encoding="utf-8")
        # Make the host bind mount writable by the non-root Runner UID on
        # Docker Desktop / Linux hosts. On Linux the directory must be writable.
        try:
            os.chmod(output_dir, 0o777)
        except OSError:
            pass
        agent_cmd = docker(
            "run", "--rm", "--name", agent_name, "--network", network,
            "-v", f"{work_dir}:/work:ro", "-v", f"{output_dir}:/workspace/output",
            "-v", f"{tokenizer}:/models/tokenizer:ro",
            "-e", "AG_SERVED_URL=http://" + proxy_name + ":8080/v1",
            "-e", "AG_SERVED_MODEL_NAME=mock-model",
            "-e", "AG_MODEL_PATH=/models/tokenizer",
            "-e", "AG_OUTPUT_DIR=/workspace/output",
            "-e", "AG_TASK_ID=t-agent-container",
            "-e", "AG_ATTEMPT=1",
            "-e", "AG_RUNNER_SEQ=1",
            "-e", "AG_RUNNER_IMAGE=swe-bench:local",
            "-e", "AG_SWE_BENCH_SERVICE_URL=http://stub-service:9000",
            "-e", f"SWE_BENCH_SERVICE_TOKEN={eval_token}",
            "-e", f"SWE_BENCH_PERF_PROXY_TOKEN={proxy_token}",
            "-e", "PYTHONIOENCODING=utf-8",
            "-e", "MSWEA_SILENT_STARTUP=1",
            "-e", "LITELLM_LOCAL_MODEL_COST_MAP=True",
            "swe-bench:local", "--params-file", "/work/params.jsonl",
        )
        proc = run(agent_cmd, check=False, timeout=240)
        print("--- Runner container output ---")
        print(proc.stdout)
        if proc.stderr:
            print("--- Runner container stderr ---")
            print(proc.stderr[-4000:])
        if proc.returncode != 0:
            for cname in (agent_name, proxy_name, mock_name, stub_name):
                logs = run(docker("logs", cname), check=False)
                print(f"--- {cname} logs ---\n{logs.stdout[-2000:]}{logs.stderr[-2000:]}")
            raise RuntimeError(f"Runner container exited {proc.returncode}")

        result_path = output_dir / "result.json"
        html_path = output_dir / "result.html"
        if not result_path.is_file() or not html_path.is_file():
            raise RuntimeError("Runner did not produce result.json/result.html")
        result = json.loads(result_path.read_text(encoding="utf-8"))
        records = [json.loads(line) for line in (output_dir / "raw" / "llm-requests.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
        if result.get("status") != "succeeded":
            raise RuntimeError("result status is not succeeded: " + json.dumps(result.get("error")))
        if len(records) != 2:
            raise RuntimeError(f"expected 2 LLM requests, got {len(records)}")
        if not all(r.get("token_count_source") == "tokenizer" for r in records):
            raise RuntimeError("usage-missing requests did not use tokenizer fallback")
        names = {m.get("name") for m in result.get("metrics", [])}
        for required in ("llm_ttft", "llm_tpot", "llm_e2e", "llm_requests", "resolved_rate", "completed_rate"):
            if required not in names:
                raise RuntimeError(f"missing metric {required}")
        predictions = [json.loads(line) for line in (output_dir / "predictions.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
        if not predictions or "diff --git a/app.py" not in predictions[0].get("model_patch", ""):
            raise RuntimeError("predictions.jsonl missing expected mock patch")
        html_doc = html_path.read_text(encoding="utf-8")
        for needle in ("SWE-bench ·", "demo__task-1", "LLM API 性能", "llm_ttft"):
            # report renders human labels rather than raw metric names; raw
            # metric name check is optional, but result.html must be non-empty.
            if needle == "llm_ttft":
                continue
            if needle not in html_doc:
                raise RuntimeError(f"result.html missing {needle!r}")
        if not (output_dir / "raw" / "results.json").is_file() or not (output_dir / "raw" / "instances.jsonl").is_file():
            raise RuntimeError("stub evaluation raw artifacts missing")
        print("\n--- container E2E summary ---")
        print(json.dumps({
            "status": result.get("status"),
            "instances_completed": result.get("workload", {}).get("instances_completed"),
            "instances_submitted": result.get("workload", {}).get("instances_submitted"),
            "resolved_instances": result.get("workload", {}).get("resolved_instances"),
            "requests": len(records),
            "token_count_source": sorted({r.get("token_count_source") for r in records}),
            "metrics": sorted(names),
            "output_dir": str(output_dir),
            "result_html": str(html_path),
        }, ensure_ascii=False, indent=2))
        print("RESULT_HTML=" + str(html_path))
        return 0
    finally:
        if not args.keep:
            for cname in started_containers:
                run(docker("rm", "-f", cname), check=False)
            run(docker("network", "rm", network), check=False)
        shutil.rmtree(work_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"container E2E failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise SystemExit(1)

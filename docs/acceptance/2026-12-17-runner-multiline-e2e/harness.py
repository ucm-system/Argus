#!/usr/bin/env python3
"""Runner 多行 JSONL / input_cardinality 端到端验收（离线 mock 服务）。

在 WSL/Linux 下从任意目录运行：

    python3 docs/acceptance/2026-12-17-runner-multiline-e2e/harness.py

所有证据落在本目录的 evidence/ 下（每个用例一份 params.jsonl、runner stdout/stderr、
out/ 产物与 meta.json）；总清单写 summary.json。脚本可重复执行，会先清空 evidence/。
运行期只使用仓库自带 stub / mock 服务，不访问外网、不需要 Docker / GPU / 真模型。
"""
from __future__ import annotations

import csv
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

SNAP = Path(__file__).resolve().parent
ROOT = Path(__file__).resolve().parents[3]
EVID = SNAP / "evidence"
WORK = Path(tempfile.mkdtemp(prefix="argus-runner-e2e-"))
CASES: list[dict] = []
PROCS: list[tuple[subprocess.Popen, object, object]] = []


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def wait_file(path: Path, timeout: float = 10.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if path.is_file() and path.stat().st_size > 0:
            return True
        time.sleep(0.05)
    return False


def wait_port(port: int, timeout: float = 10.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket() as sock:
            sock.settimeout(0.2)
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                return True
        time.sleep(0.05)
    return False


def get_json(url: str):
    with urllib.request.urlopen(url, timeout=3) as response:
        return json.loads(response.read().decode("utf-8"))


def start_proc(args: list[str], stdout_path: Path, stderr_path: Path,
               env: dict[str, str] | None = None) -> subprocess.Popen:
    out = stdout_path.open("w", encoding="utf-8")
    err = stderr_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(args, stdout=out, stderr=err, text=True, env=env)
    PROCS.append((proc, out, err))
    return proc


def stop_proc(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def stop_all() -> None:
    for proc, out, err in PROCS:
        stop_proc(proc)
        try:
            out.close()
            err.close()
        except Exception:
            pass
    PROCS.clear()


def clean_env(out_dir: Path, task_id: str) -> dict[str, str]:
    env = dict(os.environ)
    for key in list(env):
        if key.startswith("AG_") or key in (
            "ENDPOINT_API_KEY", "GENET_API_KEY", "HF_TOKEN", "HF_HUB_OFFLINE",
            "TRANSFORMERS_OFFLINE", "STUB_WORK_DIR", "STUB_FAIL_AT",
            "STUB_FAIL_CONCURRENCY", "STUB_AISBENCH_EXIT", "STUB_AISBENCH_EMPTY",
            "STUB_AISBENCH_SLEEP", "STUB_AISBENCH_FAIL_DATASETS",
            "STUB_AISBENCH_SCORE_MAP", "STUB_AISBENCH_GROUP_SCORE_MAP",
            "STUB_TRAFFIC_URL", "STUB_TRAFFIC_EXTRA", "STUB_MODEL_CFG",
            "STUB_LOG_FORMAT", "STUB_SLEEP_S", "AISBENCH_PT_WORK",
        ):
            env.pop(key, None)
    env.update({
        "AG_OUTPUT_DIR": str(out_dir),
        "AG_TASK_ID": task_id,
        "AG_ATTEMPT": "1",
        "AG_RUNNER_SEQ": "1",
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUTF8": "1",
    })
    return env


def read_json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def read_jsonl(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return rows


def read_csv_rows(path: Path) -> tuple[list[str], list[dict]]:
    if not path.is_file():
        return [], []
    with path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        return list(reader.fieldnames or []), list(reader)


class Case:
    def __init__(self, runner: str, case_id: str, description: str, input_text: str,
                 expect_exit: int):
        self.runner = runner
        self.case_id = case_id
        self.description = description
        self.input_text = input_text
        self.expect_exit = expect_exit
        self.dir = EVID / runner / case_id
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.out = self.dir / "out"
        self.out.mkdir(parents=True)
        self.params = self.dir / "params.jsonl"
        if input_text is not None:
            self.params.write_text(input_text, encoding="utf-8", newline="\n")
        self.checks: list[dict] = []
        self.rc: int | None = None
        self.extra: dict = {}

    def check(self, name: str, condition: bool, detail: str = "") -> None:
        self.checks.append({"name": name, "ok": bool(condition), "detail": str(detail)})

    def run(self, args: list[str], env_extra: dict[str, str] | None = None,
            timeout: int = 240, use_params: bool = True) -> int:
        env = clean_env(self.out, f"acceptance-{self.runner}-{self.case_id}")
        if env_extra:
            env.update({k: str(v) for k, v in env_extra.items()})
        cmd = ["bash", str(ROOT / "runners" / self.runner / "run.sh")]
        if use_params:
            cmd += ["--params-file", str(self.params)]
        cmd += args
        started = time.time()
        try:
            proc = subprocess.run(cmd, cwd=str(ROOT), env=env, text=True,
                                  encoding="utf-8", errors="replace",
                                  capture_output=True, timeout=timeout)
            self.rc = proc.returncode
            (self.dir / "runner.stdout.log").write_text(proc.stdout, encoding="utf-8")
            (self.dir / "runner.stderr.log").write_text(proc.stderr, encoding="utf-8")
        except subprocess.TimeoutExpired as exc:
            self.rc = -1
            (self.dir / "runner.stdout.log").write_text(str(exc.stdout or ""), encoding="utf-8")
            (self.dir / "runner.stderr.log").write_text(
                str(exc.stderr or "") + "\nTIMEOUT\n", encoding="utf-8")
        self.extra["elapsed_seconds"] = round(time.time() - started, 3)
        self.dir.joinpath("command.json").write_text(json.dumps({
            "argv": cmd, "env": {k: v for k, v in env.items() if k.startswith("AG_") or k.startswith("STUB_") or k in ("PYTHONPATH",)}},
            ensure_ascii=False, indent=2), encoding="utf-8")
        return self.rc

    def finish(self) -> None:
        result = read_json(self.out / "result.json")
        state = read_json(self.out / "deploy-state.json")
        metrics = (result or {}).get("metrics") or []
        groups = sorted({m.get("labels", {}).get("group") for m in metrics
                         if isinstance(m.get("labels"), dict) and "group" in m.get("labels")})
        summary = {
            "runner": self.runner,
            "case": self.case_id,
            "description": self.description,
            "input": self.input_text,
            "exit_code": self.rc,
            "expected_exit": self.expect_exit,
            "ok": self.rc == self.expect_exit and all(c["ok"] for c in self.checks),
            "checks": self.checks,
            "extra": self.extra,
            "result_summary": {
                "status": (result or {}).get("status"),
                "error_code": ((result or {}).get("error") or {}).get("code"),
                "error_message": ((result or {}).get("error") or {}).get("message"),
                "metrics_count": len(metrics),
                "metric_groups": groups,
                "metric_names": sorted({m.get("name") for m in metrics}),
                "notes": ((result or {}).get("notes") or "")[:1500],
                "workload_keys": sorted(((result or {}).get("workload") or {}).keys()),
            },
            "deploy_state": {
                "phase": (state or {}).get("phase"),
                "failure": (state or {}).get("failure"),
                "exports": (state or {}).get("exports"),
            } if state else None,
        }
        (self.dir / "meta.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2),
                                            encoding="utf-8")
        CASES.append(summary)
        flag = "PASS" if summary["ok"] else "FAIL"
        print(f"[{flag}] {self.runner}/{self.case_id}: exit={self.rc} "
              f"status={(result or {}).get('status')} "
              f"groups={groups} elapsed={self.extra.get('elapsed_seconds')}s", flush=True)
        for check in self.checks:
            if not check["ok"]:
                print(f"         failed check: {check['name']} {check['detail']}", flush=True)


# ---------------------------------------------------------------- shared fixtures

STUB_AGENTX = ROOT / "runners" / "agentx" / "tests" / "stub_agentx.py"
STUB_ACC = ROOT / "runners" / "aisbench-acc" / "tests" / "stub_aisbench.py"
STUB_PERF = ROOT / "runners" / "aisbench-perf" / "tests" / "stub_aisbench.py"
STUB_SLA = ROOT / "runners" / "aisbench-sla" / "tool" / "tests" / "stub_aisbench.py"
MOCK_OPENAI = ROOT / "runners" / "endpoint-probe" / "tests" / "mock_openai.py"
# perf 的 mock endpoint 每次 GET /metrics 会推进计数器（prefix 的 mock 依赖 /__sim__/traffic，
# 不适用于 perf 的 stub_aisbench）；这里用 perf 自带的那一份，端口通过 MOCK_PORT 环境变量传。
MOCK_METRICS = ROOT / "runners" / "aisbench-perf" / "tests" / "mock_endpoint.py"
MOCK_VLLM = ROOT / "runners" / "aisbench-sla" / "tool" / "tests" / "mock_vllm.py"
STUB_MODELS = ROOT / "runners" / "exist-deploy" / "tests" / "stub_models.py"
STUB_GENET = ROOT / "runners" / "genet-clean" / "tests" / "stub_genet.py"


def make_acc_sandbox() -> tuple[Path, Path]:
    root = WORK / "acc"
    model = root / "model"
    datasets = root / "datasets"
    model.mkdir(parents=True, exist_ok=True)
    datasets.mkdir(parents=True, exist_ok=True)
    (model / "tokenizer_config.json").write_text('{"model_max_length": 32768}\n', encoding="utf-8")
    for ds in ("gsm8k_gen_0_shot_cot_str", "aime2024_gen_0_shot"):
        (datasets / f"{ds}.py").write_text("models = []\n", encoding="utf-8")
    (root / "ws").mkdir(exist_ok=True)
    return root, model


ACC_ROOT, ACC_MODEL = make_acc_sandbox()
ACC_DATASETS = ACC_ROOT / "datasets"


def acc_line(**overrides) -> str:
    data = {
        "datasets": ["gsm8k_gen_0_shot_cot_str"],
        "datasets_dir": str(ACC_DATASETS),
        "work_path": str(ACC_ROOT / "ws"),
        "no_stream": True,
        "aisbench_cmd": f"{sys.executable} {STUB_ACC}",
    }
    data.update(overrides)
    return json.dumps(data, ensure_ascii=False)


def acc_env(extra: dict | None = None) -> dict[str, str]:
    env = {
        "AG_SERVED_URL": "http://127.0.0.1:18099/v1",
        "AG_SERVED_MODEL_NAME": "Qwen3-1.7B",
        "AG_MODEL_PATH": str(ACC_MODEL),
    }
    if extra:
        env.update(extra)
    return env


# ---------------------------------------------------------------- agentx

def test_agentx() -> None:
    stub_cmd = f"{sys.executable} {STUB_AGENTX}"
    base = {
        "concurrency": 4, "benchmark_duration_seconds": 1800,
        "max_context_length": 128000, "num_dataset_entries": 8,
        "agentx_cmd": stub_cmd,
    }
    common_env = {
        "AGENTX_RUNNER_PY": str(ROOT / "runners/agentx/agentx_runner.py"),
        "AGENTX_PYTHON": sys.executable,
    }
    args = ["--url=http://127.0.0.1:18099/v1", "--model_name=mock-llm"]

    c = Case("agentx", "single", "单条 JSONL 记录：原单组路径与 labels.group=1", json.dumps(base) + "\n", 0)
    c.run(args, common_env)
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    c.check("exit 0", c.rc == 0, c.rc)
    c.check("status=succeeded", result.get("status") == "succeeded", result.get("status"))
    c.check("metrics 带 labels.group=1 与 concurrency=4",
            len(metrics) >= 15 and all(m["labels"].get("group") == 1 and m["labels"].get("concurrency") == 4 for m in metrics))
    c.check("单记录产物仍在 agentx/", (c.out / "agentx/profile_export_aiperf.json").is_file())
    c.check("单记录日志仍是 logs/agentx.log", (c.out / "logs/agentx.log").is_file())
    rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 带 group 列且只有第 1 组", rows[0][:1] == ["group"] and {r["group"] for r in rows[1]} == {"1"})
    c.finish()

    line1 = json.dumps({**base, "concurrency": 4, "max_context_length": 128000, "num_dataset_entries": 8}, ensure_ascii=False)
    line2 = json.dumps({**base, "concurrency": 2, "max_context_length": 64000, "num_dataset_entries": 4}, ensure_ascii=False)
    c = Case("agentx", "multi", "两条独立记录：按组隔离产物并汇总 metrics（group 1/2）",
             "# 组 1\n" + line1 + "\n\n" + line2 + "\n", 0)
    c.run(args, common_env)
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    groups = {m["labels"].get("group") for m in metrics}
    concurrencies = {m["labels"].get("group"): m["labels"].get("concurrency") for m in metrics if m["name"] == "ttft"}
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("metrics 覆盖两组且各自 concurrency 正确", groups == {1, 2} and concurrencies == {1: 4, 2: 2}, concurrencies)
    c.check("指标键 (name,statistic,labels) 唯一",
            len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
    c.check("产物按组隔离 agentx/g1、g2",
            (c.out / "agentx/g1/profile_export_aiperf.json").is_file() and (c.out / "agentx/g2/profile_export_aiperf.json").is_file())
    c.check("日志按组隔离 logs/agentx-g1.log、g2.log",
            (c.out / "logs/agentx-g1.log").is_file() and (c.out / "logs/agentx-g2.log").is_file())
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 首列 group 且有 1/2 两组", fields[:1] == ["group"] and {r["group"] for r in rows} == {"1", "2"})
    wl = result.get("workload") or {}
    c.check("workload.groups 保留两组各自参数",
            wl.get("group_count") == 2 and [g.get("concurrency") for g in wl.get("groups", [])] == [4, 2]
            and [g.get("max_context_length") for g in wl.get("groups", [])] == [128000, 64000])
    c.finish()

    c = Case("agentx", "multi-partial-fail", "两组中第 2 组失败：继续完成第 1 组，失败进 notes/CSV",
             line1 + "\n" + line2 + "\n", 0)
    c.run(args, {**common_env, "STUB_FAIL_CONCURRENCY": "2"})
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("exit 0 / status=succeeded / error=null",
            c.rc == 0 and result.get("status") == "succeeded" and result.get("error") is None)
    c.check("只保留成功组 1 的 metrics", {m["labels"].get("group") for m in metrics} == {1})
    c.check("notes 写明第 2 组失败", "组 2" in (result.get("notes") or "") and "失败" in (result.get("notes") or ""))
    c.check("result.csv 保留失败组 2 的 failed 行",
            any(r.get("group") == "2" and r.get("status") == "failed" and r.get("reason") for r in rows))
    c.finish()

    c = Case("agentx", "multi-invalid-precheck", "第二行缺必填：开跑前 exit 2，第 1 组也不执行",
             line1 + "\n" + json.dumps({"concurrency": 2}) + "\n", 2)
    c.run(args, common_env)
    result = read_json(c.out / "result.json") or {}
    err = result.get("error") or {}
    c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", err.get("message"))
    c.check("错误带第 2 行/第 2 组/缺少必填参数",
            all(token in (err.get("message") or "") for token in ("第 2 行", "第 2 组", "缺少必填参数")), err.get("message"))
    c.check("未产生任何组的 agentx 产物", not (c.out / "agentx").exists())
    c.finish()


# ---------------------------------------------------------------- aisbench-acc

def test_acc() -> None:
    c = Case("aisbench-acc", "single", "单条输入：acc_out/ds1_* 旧布局 + labels.group=1", acc_line() + "\n", 0)
    c.run([], acc_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("metrics 全带 dataset 与 group=1",
            metrics and all(m["labels"].get("dataset") == "gsm8k_gen_0_shot_cot_str" and m["labels"].get("group") == 1 for m in metrics))
    c.check("单组旧目录 acc_out/ds1_gsm8k.../model_config.py 存在",
            (c.out / "acc_out/ds1_gsm8k_gen_0_shot_cot_str/model_config.py").is_file())
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 与 accuracy_result.csv 一致且带 group",
            (c.out / "accuracy_result.csv").is_file() and fields and fields[0] == "group"
            and {r["group"] for r in rows} == {"1"} and
            (c.out / "accuracy_result.csv").read_text(encoding="utf-8") == (c.out / "result.csv").read_text(encoding="utf-8"))
    c.finish()

    multiline = (acc_line(max_out_len=128, batch_size=8) + "\n"
                 + "# 第二组：同一数据集，不同 max_out_len/batch_size/分数\n"
                 + acc_line(max_out_len=256, batch_size=32) + "\n")
    c = Case("aisbench-acc", "multi", "两条同数据集不同参数记录：按组隔离配置，分数 group=1 0.1111 / group=2 0.2222",
             multiline, 0)
    c.run([], acc_env({"STUB_AISBENCH_GROUP_SCORE_MAP": '{"1":"0.1111","2":"0.2222"}'}))
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    acc = {m["labels"].get("group"): m["value"] for m in metrics if m["name"] == "accuracy"}
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("两组 accuracy 各自生效且未覆盖", acc == {1: 0.1111, 2: 0.2222}, acc)
    c.check("metrics 两组都在且键唯一",
            {m["labels"].get("group") for m in metrics} == {1, 2}
            and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
    cfg1 = (c.out / "acc_out/g1/ds1_gsm8k_gen_0_shot_cot_str/model_config.py")
    cfg2 = (c.out / "acc_out/g2/ds1_gsm8k_gen_0_shot_cot_str/model_config.py")
    c.check("模型配置按组隔离且参数各自生效",
            cfg1.is_file() and cfg2.is_file()
            and "max_out_len=128" in cfg1.read_text(encoding="utf-8") and "max_out_len=256" in cfg2.read_text(encoding="utf-8")
            and "batch_size=8" in cfg1.read_text(encoding="utf-8") and "batch_size=32" in cfg2.read_text(encoding="utf-8"))
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 首列 group 且有 1/2 两组 accuracy 行",
            fields[:1] == ["group"] and {r["group"] for r in rows} == {"1", "2"} and
            any(r["group"] == "1" and r["metric"] == "accuracy" for r in rows)
            and any(r["group"] == "2" and r["metric"] == "accuracy" for r in rows))
    wl = result.get("workload") or {}
    c.check("workload.groups 记录两组参数",
            wl.get("group_count") == 2 and [g.get("max_out_len") for g in wl.get("groups", [])] == [128, 256]
            and [g.get("batch_size") for g in wl.get("groups", [])] == [8, 32])
    c.finish()

    partial = (acc_line() + "\n"
               + acc_line(datasets=["aime2024_gen_0_shot"]) + "\n")
    c = Case("aisbench-acc", "multi-partial-fail", "第 1 组数据集失败：继续跑第 2 组，失败进 notes/CSV",
             partial, 0)
    c.run([], acc_env({"STUB_AISBENCH_FAIL_DATASETS": "gsm8k_gen_0_shot_cot_str",
                       "STUB_AISBENCH_SCORE_MAP": '{"aime2024_gen_0_shot":"0.3333"}'}))
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("exit 0 / status=succeeded / error=null",
            c.rc == 0 and result.get("status") == "succeeded" and result.get("error") is None)
    c.check("只保留第 2 组 metrics 且 accuracy=0.3333",
            {m["labels"].get("group") for m in metrics} == {2}
            and any(m["name"] == "accuracy" and abs(m["value"] - 0.3333) < 1e-9 for m in metrics))
    c.check("notes 记录失败组", "失败组" in (result.get("notes") or "") or "第 1 组" in (result.get("notes") or ""))
    c.check("result.csv 含第 1 组失败行与第 2 组成绩行",
            any(r["group"] == "1" and r["status"] == "failed" and r["reason"] for r in rows)
            and any(r["group"] == "2" and r["metric"] == "accuracy" for r in rows))
    c.check("两组隔离目录都存在（第 2 组未被中止）",
            (c.out / "acc_out/g1/ds1_gsm8k_gen_0_shot_cot_str").is_dir()
            and (c.out / "acc_out/g2/ds1_aime2024_gen_0_shot").is_dir())
    c.finish()

    invalid = (acc_line() + "\n\n"
               + "# 第二组非法 max_out_len\n"
               + acc_line(max_out_len=0) + "\n")
    c = Case("aisbench-acc", "multi-invalid-precheck", "第 4 行/第 2 组 max_out_len=0：开跑前 exit 2，第 1 组不执行",
             invalid, 2)
    c.run([], acc_env())
    result = read_json(c.out / "result.json") or {}
    err = result.get("error") or {}
    msg = err.get("message") or ""
    c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", msg)
    c.check("错误带原文件行号 4 / 组号 2 / 字段 max_out_len",
            all(token in msg for token in ("第 4 行", "第 2 组", "max_out_len")), msg)
    c.check("未创建任何 acc_out/g1 目录", not (c.out / "acc_out/g1").exists())
    c.finish()


# ---------------------------------------------------------------- aisbench-perf

def setup_perf_sandbox() -> tuple[Path, Path, Path]:
    root = WORK / "perf"
    model = root / "model"
    datasets = root / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    subprocess.run([sys.executable, str(ROOT / "runners/aisbench-perf/tests/make_fake_tokenizer.py"),
                    str(model)], check=True, capture_output=True, text=True)
    (datasets / "gsm8k_gen_0_shot_cot_str.py").write_text("models = []\n", encoding="utf-8")
    return root, model, datasets


PERF_ROOT, PERF_MODEL, PERF_DATASETS = setup_perf_sandbox()
PERF_STUB_CMD = f"{sys.executable} {STUB_PERF}"
PERF_PYTHONPATH = ""
if subprocess.run([sys.executable, "-c", "import transformers"], capture_output=True).returncode != 0:
    PERF_PYTHONPATH = str(ROOT / "runners/aisbench-prefix/tests/fakepkgs")


def perf_line(**overrides) -> dict:
    data = {"datasets_dir": str(PERF_DATASETS), "aisbench_cmd": PERF_STUB_CMD, "no_stream": True}
    data.update(overrides)
    return data


def perf_env(extra: dict | None = None, url: str = "http://127.0.0.1:18099") -> dict[str, str]:
    env = {
        "AG_SERVED_URL": url,
        "AG_SERVED_MODEL_NAME": "mock-model",
        "AG_MODEL_PATH": str(PERF_MODEL),
        "PYTHON": sys.executable,
    }
    if PERF_PYTHONPATH:
        env["PYTHONPATH"] = PERF_PYTHONPATH
    if extra:
        env.update(extra)
    return env


def test_perf() -> None:
    c = Case("aisbench-perf", "single-perf", "单条 perf 输入：单组旧布局 + labels.group=1",
             json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"],
                                  batch_size=16, max_out_len=192)) + "\n", 0)
    c.run([], perf_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("metrics 全带 dataset 与 group=1",
            metrics and all(m["labels"].get("group") == 1 and m["labels"].get("dataset") == "gsm8k_gen_0_shot_cot_str" for m in metrics))
    c.check("单组旧目录 perf_out/ds01_*/aisbench_args 存在",
            (c.out / "perf_out/ds01_gsm8k_gen_0_shot_cot_str/aisbench_args.phase.json").is_file())
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 首列 group 且只有第 1 组 perf 行",
            fields[:1] == ["group"] and {r["group"] for r in rows} == {"1"} and {r["mode"] for r in rows} == {"perf"})
    c.finish()

    multi_perf = (json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"],
                                       batch_size=8, max_out_len=128)) + "\n"
                  + "# 注释行不产生组\n"
                  + json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"],
                                         batch_size=32, max_out_len=256)) + "\n")
    c = Case("aisbench-perf", "multi-perf", "两条 perf 记录：按组隔离模型配置与日志，group 1/2 指标均保留",
             multi_perf, 0)
    c.run([], perf_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("metrics group={1,2}、同组 dataset 正确且无撞键",
            {m["labels"].get("group") for m in metrics} == {1, 2}
            and all(m["labels"].get("dataset") == "gsm8k_gen_0_shot_cot_str" for m in metrics)
            and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
    cfg1 = c.out / "perf_out/g1/ds01_gsm8k_gen_0_shot_cot_str/models/models/vllm_api_stream_chat.py"
    cfg2 = c.out / "perf_out/g2/ds01_gsm8k_gen_0_shot_cot_str/models/models/vllm_api_stream_chat.py"
    c.check("两组模型配置各自生效（batch_size 8/32、max_out_len 128/256）",
            cfg1.is_file() and cfg2.is_file()
            and all(x in cfg1.read_text(encoding="utf-8") for x in ("batch_size=8", "max_out_len=128"))
            and all(x in cfg2.read_text(encoding="utf-8") for x in ("batch_size=32", "max_out_len=256")))
    c.check("日志分目录 logs/g1、g2",
            (c.out / "logs/g1/perf_ds01_gsm8k_gen_0_shot_cot_str.log").is_file()
            and (c.out / "logs/g2/perf_ds01_gsm8k_gen_0_shot_cot_str.log").is_file())
    fields, rows = read_csv_rows(c.out / "result.csv")
    fields_old, rows_old = read_csv_rows(c.out / "aisbench_result.csv")
    c.check("result.csv 首列 group 且有 1/2 两组",
            fields[:1] == ["group"] and {r["group"] for r in rows} == {"1", "2"} and {r["mode"] for r in rows} == {"perf"})
    c.check("aisbench_result.csv 首列 group 且有 1/2", fields_old[:1] == ["group"] and {r["group"] for r in rows_old} == {"1", "2"})
    c.check("workload.groups 保留两组参数",
            (result.get("workload") or {}).get("group_count") == 2
            and [g.get("batch_size") for g in (result.get("workload") or {}).get("groups", [])] == [8, 32])
    c.finish()

    # prefix 多组需要 mock metrics 服务 + 假 tokenizer 包
    port = free_port()
    mock_dir = WORK / "perf-mock"
    mock_dir.mkdir(exist_ok=True)
    mock_env = dict(os.environ)
    mock_env["MOCK_PORT"] = str(port)
    mock_proc = start_proc(
        [sys.executable, str(MOCK_METRICS)],
        mock_dir / "mock.stdout.log", mock_dir / "mock.stderr.log", env=mock_env)
    if not wait_port(port, 10):
        raise RuntimeError("perf mock metrics service did not start")
    try:
        rounds = [
            {"input_len": 256, "output_len": 32, "data_num": 4, "concurrency": 2, "repeat_rate": 0.5, "seed": 7},
            {"input_len": 320, "output_len": 32, "data_num": 4, "concurrency": 2, "repeat_rate": 0.5, "seed": 11},
        ]
        prefix_text = (json.dumps(perf_line(mode="prefix", rounds=[rounds[0]])) + "\n"
                       + json.dumps(perf_line(mode="prefix", rounds=[rounds[1]])) + "\n")
        c = Case("aisbench-perf", "multi-prefix", "两条 prefix 记录：独立数据集/产物，labels.group=记录组、labels.round=轮次",
                 prefix_text, 0)
        c.run([], perf_env(url=f"http://127.0.0.1:{port}"))
        result = read_json(c.out / "result.json") or {}
        metrics = result.get("metrics") or []
        hits = [m for m in metrics if m["name"] == "prefix_cache_hit_rate"]
        c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
        c.check("prefix 指标 group={1,2}，round 维度存在且键唯一",
                {m["labels"].get("group") for m in metrics} == {1, 2}
                and all("round" in m["labels"] for m in metrics)
                and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
        c.check("命中率指标有非 0 值", bool(hits) and any((h.get("value") or 0) > 0 for h in hits), [h.get("value") for h in hits])
        c.check("两组各自数据集与原始 JSONL 隔离",
                (c.out / "prefix_out/g1/datasets").is_dir() and (c.out / "prefix_out/g2/datasets").is_dir()
                and (c.out / "prefix_out/g1/prefix_bench_result.jsonl").is_file()
                and (c.out / "prefix_out/g2/prefix_bench_result.jsonl").is_file())
        c.check("prefix 日志分目录 logs/g1、g2",
                (c.out / "logs/g1/prefix.log").is_file() and (c.out / "logs/g2/prefix.log").is_file())
        fields, rows = read_csv_rows(c.out / "result.csv")
        fields_p, rows_p = read_csv_rows(c.out / "prefix_bench_result.csv")
        c.check("result.csv 与 prefix_bench_result.csv 均带 group 列且含 1/2 两组",
                fields[:1] == ["group"] and {r["group"] for r in rows} == {"1", "2"}
                and fields_p[:1] == ["group"] and {r["group"] for r in rows_p} == {"1", "2"})
        c.finish()

        mixed = (json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"],
                                      batch_size=16, max_out_len=192)) + "\n"
                 + json.dumps(perf_line(mode="prefix", rounds=[rounds[0]])) + "\n")
        c = Case("aisbench-perf", "mixed-perf-prefix", "同一 Task 混合 perf + prefix 两种模式：分别执行并聚合",
                 mixed, 0)
        c.run([], perf_env(url=f"http://127.0.0.1:{port}"))
        result = read_json(c.out / "result.json") or {}
        metrics = result.get("metrics") or []
        fields, rows = read_csv_rows(c.out / "result.csv")
        wl = result.get("workload") or {}
        c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
        c.check("metrics group={1,2}，组 1 perf 有 ttft、组 2 prefix 有 prefix_cache_hit_rate",
                {m["labels"].get("group") for m in metrics} == {1, 2}
                and any(m["labels"].get("group") == 1 and m["name"] == "ttft" for m in metrics)
                and any(m["labels"].get("group") == 2 and m["name"] == "prefix_cache_hit_rate" for m in metrics))
        c.check("目录隔离：perf_out/g1 且 prefix_out/g2",
                (c.out / "perf_out/g1").is_dir() and (c.out / "prefix_out/g2").is_dir()
                and not (c.out / "perf_out/g2").exists() and not (c.out / "prefix_out/g1").exists())
        c.check("result.csv mode 列为 perf/prefix 且组号 1/2",
                {r["mode"] for r in rows} == {"perf", "prefix"} and {r["group"] for r in rows} == {"1", "2"})
        c.check("workload.mode=mixed、group_count=2、两组 mode 正确",
                wl.get("mode") == "mixed" and wl.get("group_count") == 2
                and [g.get("mode") for g in wl.get("groups", [])] == ["perf", "prefix"])
        c.finish()
    finally:
        stop_proc(mock_proc)

    invalid = (json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"], batch_size=16)) + "\n"
               + json.dumps(perf_line(mode="perf", datasets=["gsm8k_gen_0_shot_cot_str"], batch_size=0)) + "\n")
    c = Case("aisbench-perf", "multi-invalid-precheck", "第二行 batch_size=0：开跑前 exit 2，第一组不执行",
             invalid, 2)
    c.run([], perf_env())
    result = read_json(c.out / "result.json") or {}
    err = result.get("error") or {}
    msg = err.get("message") or ""
    c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", msg)
    c.check("错误带第 2 行/第 2 组/batch_size",
            all(token in msg for token in ("第 2 行", "第 2 组", "batch_size")), msg)
    c.check("未创建 perf_out", not (c.out / "perf_out").exists())
    c.finish()


# ---------------------------------------------------------------- aisbench-sla

def setup_sla_sandbox() -> tuple[Path, Path]:
    root = WORK / "sla"
    model = root / "model"
    work = root / "work"
    model.mkdir(parents=True, exist_ok=True)
    work.mkdir(parents=True, exist_ok=True)
    return model, work


SLA_MODEL, SLA_WORK = setup_sla_sandbox()
SLA_TOOL_DIR = ROOT / "runners" / "aisbench-sla" / "tool"
SLA_DATASET = ROOT / "runners" / "aisbench-sla" / "tests" / "fixtures" / "smoke_dataset.jsonl"
SLA_PYTHON = sys.executable


def start_mock_vllm() -> int:
    log = WORK / "sla" / "mock_vllm.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    out = log.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [SLA_PYTHON, str(MOCK_VLLM), "--host", "127.0.0.1", "--port", "0",
         "--model-name", "mock-llm", "--token-delay-ms", "0"],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding="utf-8", errors="replace")
    PROCS.append((proc, out, out))
    port = None
    deadline = time.time() + 10
    while time.time() < deadline:
        line = proc.stdout.readline() if proc.stdout else ""
        out.write(line)
        out.flush()
        if "MOCK_VLLM_READY" in line:
            for part in line.split():
                if part.startswith("port="):
                    port = int(part.split("=", 1)[1])
            break
        if not line and proc.poll() is not None:
            break
    if port is None:
        raise RuntimeError("mock_vllm did not become ready")
    return port


SLA_PORT = start_mock_vllm()


def sla_line(**overrides) -> str:
    data = {
        "input_len": 128, "output_len": 8, "data_num": 8,
        "start": 1, "request_rate": 0,
        "dataset": str(SLA_DATASET),
        "aisbench_cmd": f"{SLA_PYTHON} {STUB_SLA}",
        "work_path": str(SLA_WORK),
    }
    data.update(overrides)
    return json.dumps(data, ensure_ascii=False)


def sla_env(extra: dict | None = None) -> dict[str, str]:
    env = {"RUNNER_TOOL_DIR": str(SLA_TOOL_DIR)}
    if extra:
        env.update(extra)
    return env


def sla_args() -> list[str]:
    return ["--url", f"http://127.0.0.1:{SLA_PORT}/v1", "--model_name", "mock-llm",
            "--model_path", str(SLA_MODEL)]


def test_sla() -> None:
    c = Case("aisbench-sla", "single", "单条 SLA 输入：sla_out/g1、result.html/csv、labels.group=1",
             sla_line(sla=["ttft.avg:100000"], max=2, max_probes=2) + "\n", 0)
    c.run(sla_args(), sla_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("metrics 全带 labels.group=1", metrics and all(m["labels"].get("group") == 1 for m in metrics))
    c.check("产物 result.json/result.html/result.csv 与 sla_out/g1/sla_summary.json 齐全",
            all((c.out / name).is_file() for name in ("result.json", "result.html", "result.csv", "sla_out/g1/sla_summary.json")))
    fields, rows = read_csv_rows(c.out / "result.csv")
    c.check("result.csv 首列 group 且只有第 1 组", fields[:1] == ["group"] and {r["group"] for r in rows} == {"1"})
    c.finish()

    multi = (sla_line(sla=["ttft.avg:100000"], max=2, max_probes=2,
                      dataset_type="normal", repeat_rate="0%") + "\n\n"
             + "# 第二组不继承第一组的 max / dataset_type / repeat_rate\n"
             + sla_line(sla=["ttft.avg:300", "tpot.avg:1000"], max_probes=3) + "\n")
    c = Case("aisbench-sla", "multi", "两条独立 SLA 实验组：分别搜索、按组聚合 json/csv/html",
             multi, 0)
    c.run(sla_args(), sla_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    summary1 = read_json(c.out / "sla_out/g1/sla_summary.json") or {}
    summary2 = read_json(c.out / "sla_out/g2/sla_summary.json") or {}
    meta1 = read_json(c.out / "sla_out/g1/group.json") or {}
    meta2 = read_json(c.out / "sla_out/g2/group.json") or {}
    max_by_group = {m["labels"].get("group"): m["value"] for m in metrics if m["name"] == "sla_max_concurrency"}
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("两组各自生成摘要且不继承参数",
            summary1.get("exit_code") == 0 and summary2.get("exit_code") == 0
            and str(summary1.get("sla")) != str(summary2.get("sla"))
            and (summary1.get("workload") or {}).get("dataset_type") == "normal"
            and (summary2.get("workload") or {}).get("dataset_type") == "prefix_cache"
            and (summary2.get("workload") or {}).get("repeat_rate") == 0.9
            and (summary2.get("search") or {}).get("max") == 256)
    c.check("各自独立 work_path（argus-g1/g2）与 group.json",
            str(meta1.get("effective_work_path", "")).endswith("argus-g1")
            and str(meta2.get("effective_work_path", "")).endswith("argus-g2")
            and meta1.get("status") == "succeeded" and meta2.get("status") == "succeeded")
    c.check("metrics group={1,2}、sla_max_concurrency 为 2/4 且键唯一",
            {m["labels"].get("group") for m in metrics} == {1, 2}
            and max_by_group == {1: 2, 2: 4}
            and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
    fields, rows = read_csv_rows(c.out / "result.csv")
    html = (c.out / "result.html").read_text(encoding="utf-8") if (c.out / "result.html").is_file() else ""
    c.check("result.csv 首列 group 且有 1/2 两组", fields[:1] == ["group"] and {r["group"] for r in rows} == {"1", "2"})
    c.check("result.html 包含两组与各自 SLA、无外链脚本",
            all(token in html for token in ("实验组 1", "实验组 2", "TTFT AVG <= 100000ms", "TTFT AVG <= 300ms"))
            and "<script" not in html.lower())
    c.finish()

    partial = (sla_line(sla=["ttft.avg:100000"], max=2, max_probes=2) + "\n"
               + sla_line(sla=["ttft.avg:1"], max=2, max_probes=2) + "\n")
    c = Case("aisbench-sla", "multi-partial-fail", "第 2 组无可行并发：整体仍成功，失败组写进 notes/CSV/HTML",
             partial, 0)
    c.run(sla_args(), sla_env())
    result = read_json(c.out / "result.json") or {}
    metrics = result.get("metrics") or []
    meta2 = read_json(c.out / "sla_out/g2/group.json") or {}
    fields, rows = read_csv_rows(c.out / "result.csv")
    html = (c.out / "result.html").read_text(encoding="utf-8") if (c.out / "result.html").is_file() else ""
    c.check("exit 0 / status=succeeded / error=null",
            c.rc == 0 and result.get("status") == "succeeded" and result.get("error") is None)
    c.check("只保留成功组 1 metrics", {m["labels"].get("group") for m in metrics} == {1})
    c.check("notes 写明 g=2 与 SLA_NO_FEASIBLE_CONCURRENCY",
            "g=2" in (result.get("notes") or "") and "SLA_NO_FEASIBLE_CONCURRENCY" in (result.get("notes") or ""))
    c.check("失败组元数据 group.json 记录了 rc=3/code",
            meta2.get("status") == "failed" and meta2.get("rc") == 3
            and meta2.get("code") == "SLA_NO_FEASIBLE_CONCURRENCY")
    c.check("result.csv/html 仍呈现两组", {r["group"] for r in rows} == {"1", "2"}
            and "实验组 1" in html and "实验组 2" in html and "SLA_NO_FEASIBLE_CONCURRENCY" in html)
    c.finish()

    bad = (sla_line(sla=["ttft.avg:100000"], max=2, max_probes=2) + "\n"
           + sla_line(sla=["ttft.avg:100000"], repeat_rate="150%") + "\n")
    c = Case("aisbench-sla", "multi-invalid-precheck", "第二行 repeat_rate 超界：开跑前 exit 2，无 g1 产物",
             bad, 2)
    c.run(sla_args(), sla_env())
    result = read_json(c.out / "result.json") or {}
    err = result.get("error") or {}
    msg = err.get("message") or ""
    c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", msg)
    c.check("错误带第 2 行/组 2/repeat_rate",
            all(token in msg for token in ("第 2 行", "组 2", "repeat_rate")), msg)
    c.check("预检失败未运行任何组（无 sla_out/g1）", not (c.out / "sla_out/g1").exists())
    c.finish()


# ---------------------------------------------------------------- endpoint-probe

def start_mock_openai(case_dir: Path, fail_mt: int | None = None, fail_status: int = 500):
    portfile = case_dir / "mock.port"
    reqfile = case_dir / "requests.jsonl"
    reqfile.write_text("", encoding="utf-8")
    args = [sys.executable, str(MOCK_OPENAI), "--port-file", str(portfile), "--requests", str(reqfile)]
    if fail_mt is not None:
        args += ["--fail-mt", str(fail_mt), "--fail-status", str(fail_status)]
    proc = start_proc(args, case_dir / "mock.stdout.log", case_dir / "mock.stderr.log")
    if not wait_file(portfile, 8):
        raise RuntimeError("mock_openai did not start")
    port = int(portfile.read_text(encoding="utf-8").strip())
    return proc, port, reqfile


def probe_args(port: int, model: str | None = "mock-model") -> list[str]:
    args = ["--url", f"http://127.0.0.1:{port}"]
    if model is not None:
        args += ["--model_name", model]
    return args


def test_endpoint_probe() -> None:
    c = Case("endpoint-probe", "single", "单条输入：真实请求 mock OpenAI，labels.group=1",
             '{"wait_timeout_seconds":5}\n', 0)
    proc, port, reqfile = start_mock_openai(c.dir)
    try:
        c.run(probe_args(port), timeout=60)
        result = read_json(c.out / "result.json") or {}
        metrics = result.get("metrics") or []
        reqs = read_jsonl(reqfile)
        wl = result.get("workload") or {}
        c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
        c.check("3 条 metrics 全带数字 group=1，唯一性 OK",
                len(metrics) == 3 and all(m["labels"].get("group") == 1 for m in metrics)
                and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == 3)
        c.check("workload 单组无 groups/group_count",
                "groups" not in wl and "group_count" not in wl and wl.get("model_name") == "mock-model")
        c.check("实际发送 1 次 chat、无 /models；最后 HTTP=200",
                sum(1 for r in reqs if r.get("path") == "/v1/chat/completions") == 1
                and sum(1 for r in reqs if r.get("path") == "/v1/models") == 0
                and any(m["name"] == "precheck_last_http_status" and m["value"] == 200 for m in metrics))
    finally:
        stop_proc(proc)
    c.finish()

    text = ('{"wait_timeout_seconds":5,"retry_interval_seconds":1,"max_tokens":2,"stream":false}\n'
            '\n# 第二组空对象：全部走自己的缺省 600/15/1/true\n{}\n')
    c = Case("endpoint-probe", "multi", "两条独立记录：各自 max_tokens/stream，全部就绪；模型名只推断一次",
             text, 0)
    proc, port, reqfile = start_mock_openai(c.dir)
    try:
        c.run(probe_args(port, model=None), timeout=60)
        result = read_json(c.out / "result.json") or {}
        metrics = result.get("metrics") or []
        reqs = read_jsonl(reqfile)
        wl = result.get("workload") or {}
        groups = wl.get("groups") or []
        chats = [r for r in reqs if r.get("path") == "/v1/chat/completions"]
        c.check("exit 0 / status=succeeded / error=null",
                c.rc == 0 and result.get("status") == "succeeded" and result.get("error") is None,
                (c.rc, result.get("status"), result.get("error")))
        c.check("6 条 metrics 覆盖 group 1/2 且键唯一",
                len(metrics) == 6 and {m["labels"].get("group") for m in metrics} == {1, 2}
                and len({(m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in metrics}) == len(metrics))
        c.check("workload.groups 记录两组各自参数（组 2 为缺省 600/15/1/true）",
                wl.get("group_count") == 2 and len(groups) == 2
                and groups[0].get("max_tokens") == 2 and groups[0].get("stream") is False
                and groups[0].get("retry_interval_seconds") == 1
                and groups[1].get("wait_timeout_seconds") == 600 and groups[1].get("retry_interval_seconds") == 15
                and groups[1].get("max_tokens") == 1 and groups[1].get("stream") is True)
        c.check("实际 /models 只 1 次、chat 2 次，且请求参数按组生效（stream=false 可省略）",
                sum(1 for r in reqs if r.get("path") == "/v1/models") == 1 and len(chats) == 2
                and chats[0].get("body", {}).get("max_tokens") == 2
                and not chats[0].get("body", {}).get("stream", False)
                and chats[1].get("body", {}).get("max_tokens") == 1
                and chats[1].get("body", {}).get("stream") is True)
        c.check("raw 响应按组隔离",
                (c.out / "raw/group-1/last-response.txt").is_file()
                and (c.out / "raw/group-2/last-response.txt").is_file())
    finally:
        stop_proc(proc)
    c.finish()

    bad = ('{"wait_timeout_seconds":5}\n'
           '{"max_tokens":0}\n')
    c = Case("endpoint-probe", "multi-invalid-precheck", "第二行 max_tokens=0：exit 2，完全不发请求（含 /models）",
             bad, 2)
    proc, port, reqfile = start_mock_openai(c.dir)
    try:
        c.run(probe_args(port, model=None), timeout=60)
        result = read_json(c.out / "result.json") or {}
        err = result.get("error") or {}
        msg = err.get("message") or ""
        reqs = read_jsonl(reqfile)
        c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", msg)
        c.check("错误带第 2 行/第 2 组/max_tokens",
                all(token in msg for token in ("第 2 行", "第 2 组", "max_tokens")), msg)
        c.check("零 HTTP 请求（包括 /models）", len(reqs) == 0, reqs)
    finally:
        stop_proc(proc)
    c.finish()

    partial_text = ('{"wait_timeout_seconds":5}\n'
                    '{"wait_timeout_seconds":1,"retry_interval_seconds":1,"max_tokens":2}\n'
                    '{"wait_timeout_seconds":5}\n')
    c = Case("endpoint-probe", "multi-partial-retryable", "第 2 组可重试失败（500 超时）：继续第 3 组，整体 failed/retryable=true",
             partial_text, 1)
    proc, port, reqfile = start_mock_openai(c.dir, fail_mt=2, fail_status=500)
    try:
        c.run(probe_args(port), timeout=90)
        result = read_json(c.out / "result.json") or {}
        err = result.get("error") or {}
        metrics = result.get("metrics") or []
        wl = result.get("workload") or {}
        reqs = read_jsonl(reqfile)
        c.check("exit 1 / status=failed / error.code=PRECHECK_FAILED / retryable=true",
                c.rc == 1 and result.get("status") == "failed"
                and err.get("code") == "PRECHECK_FAILED" and err.get("retryable") is True,
                (c.rc, result.get("status"), err))
        c.check("error 指明第 2 组（group=2）",
                (err.get("detail") or {}).get("group") == 2, err.get("detail"))
        c.check("三组都执行并各有 3 条 metrics（group 1/2/3）",
                len(metrics) == 9 and {m["labels"].get("group") for m in metrics} == {1, 2, 3})
        c.check("workload.groups 记录成功/失败/成功三组",
                [g.get("status") for g in wl.get("groups", [])] == ["succeeded", "failed", "succeeded"],
                [g.get("status") for g in wl.get("groups", [])])
        chats = [r for r in reqs if r.get("path") == "/v1/chat/completions"]
        c.check("可重试失败后仍访问第 3 组（chat 请求 >=3 次且最后一次属于第 3 组）",
                len(chats) >= 3 and chats[-1].get("body", {}).get("max_tokens") == 1,
                [(r.get("body", {}).get("max_tokens")) for r in chats])
        c.check("notes 标注成功/失败组",
                "成功组" in (result.get("notes") or "") and "失败组" in (result.get("notes") or ""))
    finally:
        stop_proc(proc)
    c.finish()


# ---------------------------------------------------------------- sleep

def test_sleep() -> None:
    c = Case("sleep", "single", "单条 duration_seconds=1：真实等待 1s，workload 单组摘要",
             '{"duration_seconds":1}\n', 0)
    c.run([], timeout=30)
    result = read_json(c.out / "result.json") or {}
    wl = result.get("workload") or {}
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("实际等待约 1s", c.extra.get("elapsed_seconds", 0) >= 1.0, c.extra.get("elapsed_seconds"))
    c.check("workload duration_seconds=1、group_count=1、groups 正确",
            wl.get("duration_seconds") == 1 and wl.get("group_count") == 1
            and wl.get("groups") == [{"group": 1, "duration_seconds": 1}])
    c.finish()

    text = '{"duration_seconds":1}\n\n# 注释行跳过\n{"duration_seconds":0}\n{"duration_seconds":1}\n'
    c = Case("sleep", "multi", "三条独立记录累计等待 1+0+1=2s，workload.groups 保留三组", text, 0)
    c.run([], timeout=30)
    result = read_json(c.out / "result.json") or {}
    wl = result.get("workload") or {}
    c.check("exit 0 / status=succeeded", c.rc == 0 and result.get("status") == "succeeded", (c.rc, result.get("status")))
    c.check("实际等待约 2s（1+0+1）", c.extra.get("elapsed_seconds", 0) >= 2.0, c.extra.get("elapsed_seconds"))
    c.check("workload total=2 / group_count=3 / 各组时长 [1,0,1]",
            wl.get("duration_seconds") == 2 and wl.get("group_count") == 3
            and [g.get("duration_seconds") for g in wl.get("groups", [])] == [1, 0, 1])
    c.check("notes 说明多组累计", "3 组" in (result.get("notes") or ""), result.get("notes"))
    c.finish()

    c = Case("sleep", "multi-invalid-precheck", "第二行 duration_seconds=-1：立即 exit 2，不等待第一组",
             '{"duration_seconds":1}\n{"duration_seconds":-1}\n', 2)
    c.run([], timeout=30)
    result = read_json(c.out / "result.json") or {}
    err = result.get("error") or {}
    msg = err.get("message") or ""
    c.check("exit 2 / VALIDATION_ERROR", c.rc == 2 and err.get("code") == "VALIDATION_ERROR", msg)
    c.check("错误带第 2 行/第 2 组",
            all(token in msg for token in ("第 2 行", "第 2 组")), msg)
    c.check("未先等待第一组（耗时 < 1s）", c.extra.get("elapsed_seconds", 99) < 1.0, c.extra.get("elapsed_seconds"))
    c.finish()


# ---------------------------------------------------------------- deploy / clean single-cardinality runners

def start_stub_models(case_dir: Path):
    portfile = case_dir / "stub.port"
    proc = start_proc([sys.executable, str(STUB_MODELS), "--port-file", str(portfile)],
                      case_dir / "stub.stdout.log", case_dir / "stub.stderr.log")
    if not wait_file(portfile, 8):
        raise RuntimeError("stub_models did not start")
    port = int(portfile.read_text(encoding="utf-8").strip())
    return proc, port


def models_requests(port: int) -> int:
    return int(get_json(f"http://127.0.0.1:{port}/__requests").get("models", -1))


def deploy_env(port: int, extra: dict | None = None) -> dict[str, str]:
    env = {
        "AG_ENDPOINT_URL": f"http://127.0.0.1:{port}/v1",
        "AG_ENDPOINT_MODEL": "",
        "AG_MODEL_PATH": "",
        "AG_DEPLOY_READY_TIMEOUT": "5",
        "AG_DEPLOY_POLL_INTERVAL": "1",
        "AG_PARAMS_FILE": "",
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", "/tmp"),
        "TZ": "UTC",
    }
    if extra:
        env.update(extra)
    return env


def test_exist_deploy() -> None:
    c = Case("exist-deploy", "single", "单条 url 记录（未给 model_name）：访问 mock /models 取首项，写出 ready 状态与 exports",
             None, 0)
    proc, port = start_stub_models(c.dir)
    try:
        c.params.write_text(json.dumps({"url": f"http://127.0.0.1:{port}/v1"}) + "\n", encoding="utf-8")
        c.run([], deploy_env(port))
        state = read_json(c.out / "deploy-state.json") or {}
        c.check("exit 0 / phase=ready", c.rc == 0 and state.get("phase") == "ready",
                (c.rc, state.get("phase"), state.get("failure")))
        c.check("从 /models 取首项 stub-first-model 并导出",
                (state.get("exports") or {}).get("AG_SERVED_MODEL_NAME") == "stub-first-model"
                and "stub-first-model" in (c.out / "exports.env").read_text(encoding="utf-8"))
        c.check("实际请求 mock /models 1 次", models_requests(port) == 1, models_requests(port))
        c.extra["models_requests"] = models_requests(port)
    finally:
        stop_proc(proc)
    c.finish()

    c = Case("exist-deploy", "multi-rejected", "两条有效记录：exit 2 + blocked/VALIDATION_ERROR，不请求 /models、不写 exports",
             f'{{"url":"http://127.0.0.1:1/v1"}}\n{{"url":"http://127.0.0.1:2/v1"}}\n', 2)
    proc, port = start_stub_models(c.dir)
    try:
        c.params.write_text(f'{{"url":"http://127.0.0.1:{port}/v1"}}\n{{"url":"http://127.0.0.1:{port}/v1"}}\n',
                            encoding="utf-8")
        c.run([], deploy_env(port))
        state = read_json(c.out / "deploy-state.json") or {}
        failure = state.get("failure") or {}
        msg = failure.get("message") or ""
        c.check("exit 2 / phase=blocked / failure.code=VALIDATION_ERROR",
                c.rc == 2 and state.get("phase") == "blocked" and failure.get("code") == "VALIDATION_ERROR",
                (c.rc, state.get("phase"), failure))
        c.check("failure.reason / message 指明第 2 行与单条限制",
                failure.get("reason") == "input_cardinality_single"
                and all(token in msg for token in ("第 2 行", "仅接受单条记录")), msg)
        c.check("未写 exports.env、未请求 /models",
                not (c.out / "exports.env").exists() and models_requests(port) == 0)
        c.extra["models_requests"] = models_requests(port)
    finally:
        stop_proc(proc)
    c.finish()


def test_mock_deploy() -> None:
    c = Case("mock-deploy", "single", "单条空对象记录（url 来自 env）：mock /models 首项 ready",
             "{}\n", 0)
    proc, port = start_stub_models(c.dir)
    try:
        c.run([], deploy_env(port))
        state = read_json(c.out / "deploy-state.json") or {}
        c.check("exit 0 / phase=ready", c.rc == 0 and state.get("phase") == "ready",
                (c.rc, state.get("phase"), state.get("failure")))
        c.check("/models 首项导出 stub-first-model",
                (state.get("exports") or {}).get("AG_SERVED_MODEL_NAME") == "stub-first-model")
        c.check("实际请求 mock /models 1 次", models_requests(port) == 1, models_requests(port))
        c.extra["models_requests"] = models_requests(port)
    finally:
        stop_proc(proc)
    c.finish()

    c = Case("mock-deploy", "multi-rejected", "两条有效记录：exit 2 + blocked/VALIDATION_ERROR，不请求 /models、不写 exports",
             "{}\n# 注释行\n{}\n", 2)
    proc, port = start_stub_models(c.dir)
    try:
        c.run([], deploy_env(port))
        state = read_json(c.out / "deploy-state.json") or {}
        failure = state.get("failure") or {}
        msg = failure.get("message") or ""
        c.check("exit 2 / phase=blocked / failure.code=VALIDATION_ERROR",
                c.rc == 2 and state.get("phase") == "blocked" and failure.get("code") == "VALIDATION_ERROR",
                (c.rc, state.get("phase"), failure))
        c.check("failure.reason / message 指明第 3 行与单条限制",
                failure.get("reason") == "input_cardinality_single"
                and all(token in msg for token in ("第 3 行", "仅接受单条记录")), msg)
        c.check("未写 exports.env、未请求 /models",
                not (c.out / "exports.env").exists() and models_requests(port) == 0)
        c.extra["models_requests"] = models_requests(port)
    finally:
        stop_proc(proc)
    c.finish()


def start_stub_genet(case_dir: Path):
    log = case_dir / "stub_genet.stdout.log"
    out = log.open("w", encoding="utf-8")
    err = (case_dir / "stub_genet.stderr.log").open("w", encoding="utf-8")
    proc = subprocess.Popen([sys.executable, str(STUB_GENET), "--token", "stub-genet-key"],
                            stdout=out, stderr=err, text=True)
    PROCS.append((proc, out, err))
    port = None
    deadline = time.time() + 8
    while time.time() < deadline:
        text = log.read_text(encoding="utf-8", errors="replace")
        for line in text.splitlines():
            if line.startswith("STUB_PORT="):
                port = int(line.split("=", 1)[1])
                break
        if port is not None:
            break
        time.sleep(0.05)
    if port is None:
        raise RuntimeError("stub_genet did not start")
    return proc, port


def genet_counters(port: int) -> dict:
    try:
        return get_json(f"http://127.0.0.1:{port}/__counters").get("counters", {})
    except Exception:
        return {}


def test_genet_clean() -> None:
    c = Case("genet-clean", "single", "单条 {} 记录（带注释/空行）：stub Genet 清理幂等成功",
             "\n# 前导注释\n{}\n", 0)
    proc, port = start_stub_genet(c.dir)
    try:
        c.run([], {"AG_GENET_BASE_URL": f"http://127.0.0.1:{port}", "GENET_API_KEY": "stub-genet-key",
                   "AG_DEPLOY_REF": "argus-svc/arg-demo", "AG_CLEAN_VERIFY_TIMEOUT": "10"})
        before = {}
        counters = genet_counters(port)
        c.check("exit 0", c.rc == 0, c.rc)
        c.check("日志注明 releaseName 与结论", (c.out / "logs/clean.log").is_file()
                and "结论" in (c.out / "logs/clean.log").read_text(encoding="utf-8"))
        c.check("实际访问 stub Genet（delete + get_release/get_pods 有计数）",
                counters.get("delete", 0) + counters.get("get_release", 0) + counters.get("get_pods", 0) > 0,
                counters)
        c.extra["genet_counters"] = counters
    finally:
        stop_proc(proc)
    c.finish()

    c = Case("genet-clean", "multi-rejected", "两条 {} 记录：exit 2 + VALIDATION_ERROR，零 Genet 请求",
             "{}\n\n# 注释\n{}\n", 2)
    proc, port = start_stub_genet(c.dir)
    try:
        c.run([], {"AG_GENET_BASE_URL": f"http://127.0.0.1:{port}", "GENET_API_KEY": "stub-genet-key",
                   "AG_DEPLOY_REF": "argus-svc/arg-demo", "AG_CLEAN_VERIFY_TIMEOUT": "10"})
        counters = genet_counters(port)
        log_text = (c.out / "logs/clean.log").read_text(encoding="utf-8") if (c.out / "logs/clean.log").is_file() else ""
        c.check("exit 2", c.rc == 2, c.rc)
        c.check("日志带第 4 行、仅接受单条记录、VALIDATION_ERROR",
                all(token in log_text for token in ("第 4 行", "仅接受单条记录", "VALIDATION_ERROR")), log_text[-500:])
        c.check("零 Genet 请求（delete/get_release/get_pods 全 0）",
                all(counters.get(k, 0) == 0 for k in ("delete", "get_release", "get_pods")), counters)
        c.extra["genet_counters"] = counters
    finally:
        stop_proc(proc)
    c.finish()


def drop_runtime_workdirs() -> None:
    """前缀模式的 work/.cwd 是运行时临时工作树（含指向 /tmp 的符号链接/临时模型配置），
    不进验收快照；结果 json/csv、日志与隔离目录仍完整保留。"""
    for prefix_out in EVID.glob("*/**/out/prefix_out"):
        for group_dir in prefix_out.iterdir():
            if group_dir.is_dir():
                for name in ("work", ".cwd"):
                    shutil.rmtree(group_dir / name, ignore_errors=True)
    for cwd_dir in EVID.glob("*/**/out/.cwd"):
        shutil.rmtree(cwd_dir, ignore_errors=True)


def main() -> int:
    if os.name == "nt":
        print("请在 WSL/Linux 下运行（需要 bash/jq/curl）", file=sys.stderr)
        return 2
    if EVID.exists():
        shutil.rmtree(EVID)
    EVID.mkdir(parents=True, exist_ok=True)
    print(f"repo={ROOT}")
    print(f"evidence={EVID}")
    print(f"work={WORK}")
    try:
        test_agentx()
        test_acc()
        test_perf()
        test_sla()
        test_endpoint_probe()
        test_sleep()
        test_exist_deploy()
        test_mock_deploy()
        test_genet_clean()
    finally:
        stop_all()
        shutil.rmtree(WORK, ignore_errors=True)

    drop_runtime_workdirs()

    passed = sum(1 for c in CASES if c["ok"])
    summary = {
        "generated_at": utc_now(),
        "base_commit": subprocess.run(["git", "-C", str(ROOT), "rev-parse", "HEAD"],
                                      capture_output=True, text=True).stdout.strip(),
        "python": sys.version,
        "worktree": ROOT.name,
        "total": len(CASES),
        "passed": passed,
        "failed": len(CASES) - passed,
        "cases": CASES,
    }
    (SNAP / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
                                       encoding="utf-8")
    print(f"\nTOTAL {len(CASES)} cases, PASS {passed}, FAIL {len(CASES) - passed}")
    for c in CASES:
        if not c["ok"]:
            print(f"FAILED: {c['runner']}/{c['case']}")
    return 0 if passed == len(CASES) else 1


if __name__ == "__main__":
    sys.exit(main())

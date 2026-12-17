#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""aisbench-sla 多行 JSONL 端到端回归（宿主 POSIX + python3 + requests 即可）。

不起 docker，不需要真 ais_bench / 权重：起 vendored 的 mock_vllm.py，用
tool/tests/stub_aisbench.py 当 ais_bench，直接执行仓库里的 run.sh。覆盖：

* 多行 JSONL = 每组一个独立实验组：空行与 # 注释行跳过、原文件行号/组号 1-based；
* 两组不同 SLA/并发/数据集形态，断言各自 sla_out/g<组>/sla_summary.json 与 group.json，
  显式 work_path 派生为 <work_path>/argus-g<组> 且两组临时文件不碰撞；
* 后一行不继承前一行参数（group2 省略 max/dataset_type/repeat_rate -> 工具默认）；
* result.json 的 metrics 带 labels.group（两组都有且不撞键）、单组也带 group=1；
* result.csv 开头 group 列，result.html 含两组与两组 SLA；
* 一组失败不中止/不吞成功组；全部失败按优先级选错误码；非法行 exit 2 且带行号/组号。

跑法（WSL / Linux）：python3 runners/aisbench-sla/tests/test_multiline_jsonl.py
没有 bash 的 Windows 原生解释器会 SkipTest（逻辑单测仍可用 test_report.py 等）。
"""
from __future__ import annotations

import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
TOOL_DIR = os.path.join(RUNNER_DIR, "tool")
RUN_SH = os.path.join(RUNNER_DIR, "run.sh")
MOCK = os.path.join(TOOL_DIR, "tests", "mock_vllm.py")
STUB = os.path.join(TOOL_DIR, "tests", "stub_aisbench.py")
DATASET = os.path.join(HERE, "fixtures", "smoke_dataset.jsonl")


class MultiLineJsonlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.name == "nt" or not shutil.which("bash"):
            raise unittest.SkipTest("多行 JSONL 端到端回归需要 POSIX bash（Windows 请在 WSL 里跑）")
        try:
            import requests  # noqa: F401  (tool/sla_tool 运行期依赖)
        except ImportError as exc:
            raise unittest.SkipTest("缺少 requests（tool 的运行期依赖）：%s" % exc)
        try:
            cls.mock = subprocess.Popen(
                [sys.executable, MOCK, "--host", "127.0.0.1", "--port", "0",
                 "--model-name", "mock-llm", "--token-delay-ms", "0"],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding="utf-8", errors="replace")
        except OSError as exc:
            raise unittest.SkipTest("起不了 mock_vllm：%s" % exc)
        ready = ""
        for _ in range(80):
            line = cls.mock.stdout.readline()
            if not line:
                break
            if "MOCK_VLLM_READY" in line:
                ready = line
                break
        if not ready:
            cls.mock.kill()
            raise AssertionError("mock_vllm 没起来（没有 MOCK_VLLM_READY）")
        match = re.search(r"port=(\d+)", ready)
        if not match:
            cls.mock.kill()
            raise AssertionError("mock_vllm 的 READY 行没有 port：%r" % ready)
        cls.port = int(match.group(1))
        cls.root = tempfile.mkdtemp(prefix="sla-multiline-")
        cls.model_path = os.path.join(cls.root, "models", "mock")
        os.makedirs(cls.model_path, exist_ok=True)
        cls.work_path = os.path.join(cls.root, "work")
        os.makedirs(cls.work_path, exist_ok=True)
        cls.aisbench_cmd = "%s %s" % (sys.executable, STUB)

    @classmethod
    def tearDownClass(cls):
        mock = getattr(cls, "mock", None)
        if mock is not None:
            mock.terminate()
            try:
                mock.wait(timeout=5)
            except subprocess.TimeoutExpired:
                mock.kill()
            if mock.stdout is not None:
                mock.stdout.close()
        root = getattr(cls, "root", "")
        if root:
            shutil.rmtree(root, ignore_errors=True)

    def param_line(self, **overrides):
        data = {
            "input_len": 128, "output_len": 8, "data_num": 8,
            "start": 1, "request_rate": 0,
            "dataset": DATASET, "aisbench_cmd": self.aisbench_cmd,
            "work_path": self.work_path,
        }
        data.update(overrides)
        return json.dumps(data, ensure_ascii=False)

    def run_case(self, name, text, timeout=180):
        case_dir = os.path.join(self.root, name)
        os.makedirs(case_dir, exist_ok=True)
        params = os.path.join(case_dir, "params.jsonl")
        with open(params, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
        out = os.path.join(case_dir, "out")
        os.makedirs(out, exist_ok=True)
        env = dict(os.environ)
        env.update({
            "AG_OUTPUT_DIR": out,
            "AG_TASK_ID": "test-multiline",
            "AG_ATTEMPT": "1",
            "AG_RUNNER_SEQ": "1",
            "RUNNER_TOOL_DIR": TOOL_DIR,
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        })
        proc = subprocess.run(
            ["bash", RUN_SH, "--params-file", params,
             "--url", "http://127.0.0.1:%d/v1" % self.port,
             "--model_name", "mock-llm", "--model_path", self.model_path],
            cwd=case_dir, env=env, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout)
        result_path = os.path.join(out, "result.json")
        result = None
        if os.path.isfile(result_path):
            with open(result_path, "r", encoding="utf-8") as handle:
                result = json.load(handle)
        return proc, out, result

    @staticmethod
    def load_json(path):
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)

    @staticmethod
    def metric_keys(metrics):
        keys = []
        for metric in metrics or []:
            keys.append((metric.get("name"),
                         json.dumps(metric.get("labels") or {}, sort_keys=True,
                                    ensure_ascii=False)))
        return keys

    def test_two_groups_are_independent_and_aggregated(self):
        text = (
            "# 第一组：normal 数据集、repeat_rate=0%、max=2\n"
            + self.param_line(sla=["ttft.avg:100000"], max=2, max_probes=2,
                              dataset_type="normal", repeat_rate="0%")
            + "\n\n"
            + "# 第二组：省略 max/dataset_type/repeat_rate（不得继承第一组）\n"
            + self.param_line(sla=["ttft.avg:300", "tpot.avg:1000"],
                              max_probes=3)
            + "\n"
        )
        proc, out, result = self.run_case("two-groups", text)
        self.assertEqual(proc.returncode, 0, proc.stderr[-3000:])
        self.assertIsNotNone(result, "没有 result.json")
        self.assertEqual(result.get("status"), "succeeded")
        self.assertIsNone(result.get("error"))
        sla_root = os.path.join(out, "sla_out")
        self.assertTrue(os.path.isdir(os.path.join(sla_root, "g1")))
        self.assertTrue(os.path.isdir(os.path.join(sla_root, "g2")))
        self.assertFalse(os.path.exists(os.path.join(sla_root, "g3")))
        summary1 = self.load_json(os.path.join(sla_root, "g1", "sla_summary.json"))
        summary2 = self.load_json(os.path.join(sla_root, "g2", "sla_summary.json"))
        self.assertEqual(summary1["exit_code"], 0)
        self.assertEqual(summary2["exit_code"], 0)
        # 两组各自跑出了自己的摘要与探测点（不是合并成一次搜索）
        self.assertTrue(summary1.get("points"))
        self.assertTrue(summary2.get("points"))
        self.assertNotEqual(summary1.get("sla"), summary2.get("sla"))
        self.assertEqual(summary1["workload"]["dataset_type"], "normal")
        self.assertEqual(summary2["workload"]["dataset_type"], "prefix_cache",
                         "dataset_type 不能从第一组继承")
        self.assertEqual(summary1["workload"]["repeat_rate"], 0.0)
        self.assertEqual(summary2["workload"]["repeat_rate"], 0.9,
                         "repeat_rate 不能从第一组继承")
        self.assertEqual(summary1["search"]["max"], 2)
        self.assertEqual(summary2["search"]["max"], 256,
                         "max 不能从第一组继承（默认 256）")
        # 每组独立 work_path：<work_path>/argus-g<组>，临时配置/数据集挂载不碰撞
        for number in (1, 2):
            meta = self.load_json(os.path.join(sla_root, "g%d" % number, "group.json"))
            self.assertEqual(meta["group"], number)
            self.assertEqual(meta["status"], "succeeded")
            self.assertTrue(meta["summary_valid"])
            self.assertTrue(meta["effective_work_path"].endswith("argus-g%d" % number),
                            meta["effective_work_path"])
            self.assertIn("sla", meta["params"])
        for number in (1, 2):
            mounted = os.path.join(self.work_path, "argus-g%d" % number,
                                   "ais_bench", "datasets", "gsm8k", "test.jsonl")
            self.assertTrue(os.path.isfile(mounted), "缺少本组数据集挂载：%s" % mounted)
            temp_cfg = os.path.join(self.work_path, "argus-g%d" % number,
                                    "ais_bench", "benchmark", "configs", "models",
                                    "vllm_api", "vllm_api_chat_temp.py")
            self.assertFalse(os.path.exists(temp_cfg), "临时模型配置应在组结束时删除：%s" % temp_cfg)
        # labels.group：两组都有，且没有任何同名同标签撞键
        metrics = result.get("metrics") or []
        max_by_group = {m["labels"]["group"]: m["value"] for m in metrics
                        if m.get("name") == "sla_max_concurrency"}
        self.assertEqual(set(max_by_group), {1, 2}, max_by_group)
        self.assertEqual(max_by_group[1], 2)
        self.assertEqual(max_by_group[2], 4)
        keys = self.metric_keys(metrics)
        self.assertEqual(len(keys), len(set(keys)), "存在同名同标签 metric（跨组撞键）")
        for metric in metrics:
            self.assertIn("group", metric.get("labels") or {},
                          "每个 metric 都要带 labels.group：%r" % metric)
            self.assertIsInstance(metric["labels"]["group"], int)
        # CSV：开头 group 列，两组都有行
        csv_path = os.path.join(out, "result.csv")
        self.assertTrue(os.path.isfile(csv_path), "缺少 result.csv")
        with open(csv_path, "r", encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle)
            self.assertEqual(reader.fieldnames[0], "group", reader.fieldnames)
            rows = list(reader)
        self.assertEqual({row["group"] for row in rows}, {"1", "2"})
        self.assertEqual({int(row["concurrency"]) for row in rows if row["group"] == "1"},
                         {1, 2})
        # HTML：多组对比，含两组标题/两组 SLA，自包含
        html_path = os.path.join(out, "result.html")
        self.assertTrue(os.path.isfile(html_path), "缺少 result.html")
        with open(html_path, "r", encoding="utf-8") as handle:
            doc = handle.read()
        self.assertNotIn("<script", doc)
        self.assertNotIn('src="http', doc)
        self.assertNotIn('href="http', doc)
        for marker in ("结论速览", "实验组 1", "实验组 2",
                       "TTFT AVG <= 100000ms", "TTFT AVG <= 300ms",
                       "TPOT AVG <= 1000ms", "探测阶梯"):
            self.assertIn(marker, doc)
        artifacts = {item.get("path") for item in result.get("artifacts") or []}
        for required in ("result.html", "result.csv",
                         "sla_out/g1/sla_summary.json", "sla_out/g2/sla_summary.json",
                         "sla_out/g1/group.json", "sla_out/g2/group.json"):
            self.assertIn(required, artifacts)

    def test_failed_group_does_not_swallow_successful_group(self):
        text = (
            self.param_line(sla=["ttft.avg:100000"], max=2, max_probes=2)
            + "\n"
            + self.param_line(sla=["ttft.avg:1"], max=2, max_probes=2)
            + "\n"
        )
        proc, out, result = self.run_case("one-success-one-failed", text)
        self.assertEqual(proc.returncode, 0, proc.stderr[-3000:])
        self.assertEqual(result.get("status"), "succeeded")
        self.assertIsNone(result.get("error"))
        groups = {(m.get("labels") or {}).get("group")
                  for m in result.get("metrics") or []}
        self.assertEqual(groups, {1}, "失败组不应贡献 metrics，成功组仍应在")
        notes = result.get("notes") or ""
        self.assertIn("g=2", notes)
        self.assertIn("SLA_NO_FEASIBLE_CONCURRENCY", notes)
        self.assertIn("失败", notes)
        meta2 = self.load_json(os.path.join(out, "sla_out", "g2", "group.json"))
        self.assertEqual(meta2["status"], "failed")
        self.assertEqual(meta2["code"], "SLA_NO_FEASIBLE_CONCURRENCY")
        self.assertEqual(meta2["rc"], 3)
        self.assertTrue(meta2["summary_valid"])
        with open(os.path.join(out, "result.csv"), "r", encoding="utf-8",
                  newline="") as handle:
            rows = list(csv.DictReader(handle))
        # 失败组仍有合法摘要时，它的点也进 CSV（供横比；但不进 result.json.metrics）
        self.assertEqual({row["group"] for row in rows}, {"1", "2"})
        with open(os.path.join(out, "result.html"), "r", encoding="utf-8") as handle:
            doc = handle.read()
        self.assertIn("实验组 1", doc)
        self.assertIn("实验组 2", doc)
        self.assertIn("SLA_NO_FEASIBLE_CONCURRENCY", doc)

    def test_all_groups_failed_picks_error_code_by_priority(self):
        text = (
            self.param_line(sla=["ttft.avg:1"], start=2, max=2, max_probes=2)
            + "\n"
            + self.param_line(sla=["ttft.avg:1"], start=1, max=2, max_probes=2)
            + "\n"
        )
        proc, out, result = self.run_case("all-failed", text)
        self.assertEqual(proc.returncode, 1, proc.stderr[-3000:])
        self.assertEqual(result.get("status"), "failed")
        error = result.get("error") or {}
        self.assertEqual(error.get("code"), "SLA_PRECHECK_FAILED", error)
        detail = error.get("detail") or {}
        self.assertEqual(detail.get("group_count"), 2)
        codes = {item.get("code") for item in detail.get("groups") or []}
        self.assertEqual(codes, {"SLA_PRECHECK_FAILED",
                                "SLA_NO_FEASIBLE_CONCURRENCY"})
        notes = result.get("notes") or ""
        self.assertIn("g=1", notes)
        self.assertIn("g=2", notes)
        meta1 = self.load_json(os.path.join(out, "sla_out", "g1", "group.json"))
        meta2 = self.load_json(os.path.join(out, "sla_out", "g2", "group.json"))
        self.assertEqual((meta1["status"], meta1["code"], meta1["rc"]),
                         ("failed", "SLA_PRECHECK_FAILED", 2))
        self.assertEqual((meta2["status"], meta2["code"], meta2["rc"]),
                         ("failed", "SLA_NO_FEASIBLE_CONCURRENCY", 3))

    def test_invalid_line_rejected_before_any_run_with_line_and_group(self):
        bad = self.param_line(sla=["ttft.avg:1200"], max=2)
        bad_obj = json.loads(bad)
        bad_obj["not_a_field"] = 1
        text = (
            self.param_line(sla=["ttft.avg:1200"], max=2)
            + "\n\n# comment line\n"
            + json.dumps(bad_obj, ensure_ascii=False)
            + "\n"
        )
        proc, out, result = self.run_case("invalid-line", text)
        self.assertEqual(proc.returncode, 2, proc.stderr[-3000:])
        self.assertIsNotNone(result, "参数错误也要写 result.json")
        self.assertEqual(result.get("status"), "failed")
        self.assertEqual((result.get("error") or {}).get("code"), "VALIDATION_ERROR")
        message = (result.get("error") or {}).get("message") or ""
        self.assertIn("第 4 行", message)
        self.assertIn("组 2", message)
        self.assertIn("未声明字段", message)
        self.assertFalse(os.path.isdir(os.path.join(out, "sla_out", "g1")),
                         "预检失败应在开跑前拒绝，不能先跑第一组")
        self.assertEqual(result.get("metrics"), [])

    def test_empty_input_keeps_legacy_required_validation(self):
        """空文件/只有注释：保持原来「缺少 work_path」的必填校验（exit 2）。"""
        proc, out, result = self.run_case("empty-input", "\n# 只有注释，没有实验组\n\n")
        self.assertEqual(proc.returncode, 2, proc.stderr[-2000:])
        self.assertIsNotNone(result)
        self.assertEqual(result.get("status"), "failed")
        self.assertEqual((result.get("error") or {}).get("code"), "VALIDATION_ERROR")
        self.assertIn("缺少 work_path", (result.get("error") or {}).get("message") or "")
        self.assertEqual(result.get("metrics"), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)

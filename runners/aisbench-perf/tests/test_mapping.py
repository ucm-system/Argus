#!/usr/bin/env python3
"""aisbench-perf 离线单测：只测映射与校验逻辑，不碰网络、不需要 ais_bench。

覆盖的是**最容易漂移、且出错会伪造结论**的几处：
  1. result_mapping：缺值不出指标（不编 0 / 不编 -1）；
  2. result_mapping：labels 组合唯一（附录 A 硬约束），输入记录组 labels.group 与
     组内轮次 labels.round 是两个不冲突的维度；
  3. normalize_params / normalize_param_records：单条 mode 分支条件必填；每行记录
     独立套默认值、独立校验，不合并/不跨行泄漏；
  4. parse_perf_table：真 ais_bench 汇总表的解析；
  5. Target：AG_SERVED_URL 归一化（含「主机名要用回环地址占位」这条上游硬约束）。

跑法：python3 -m unittest discover -s runners/aisbench-perf/tests -p 'test_*.py'
"""

import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
sys.path.insert(0, RUNNER_DIR)

import result_mapping  # noqa: E402
import run_perf  # noqa: E402


class TestResultMapping(unittest.TestCase):
    """工具 JSONL → 平台 metrics 的映射。"""

    def _row(self, **overrides):
        row = {
            "round": 1, "phase": "full", "test_name": "",
            "input_len": 8192, "output_len": 512, "data_num": 12, "concurrency": 200,
            "request_rate": 0, "dp": 1, "prefix_num": 1, "repeat_rate": 0.9, "seed": 67000,
            "total_requests": 512, "ttft_avg_ms": 210.0, "ttft_p90_ms": 230.0,
            "tpot_avg_ms": 12.5, "tpot_p90_ms": 13.0,
            "output_token_throughput": 1200.0, "single_output_throughput": 600.0,
            "input_token_throughput": 3600.0, "total_token_throughput": 4800.0,
            "single_total_throughput": 2400.0, "request_throughput_qps": 0.41,
            "benchmark_duration_s": 1234.56,
            "hbm_hit_rate_total": 0.8125, "hbm_queries_total": 4000, "hbm_hits_total": 3250,
            "hbm_hit_rate_dp0": 0.9, "ext_hit_rate_total": 0.4,
            "hit_rate_available": True, "hit_rate_reason": "",
            "aisbench_ok": True, "aisbench_reason": "",
        }
        row.update(overrides)
        return row

    def test_missing_values_do_not_become_zero(self):
        """缺值（None）的指标整条不出——不是 0，也不是 -1。"""
        row = self._row(ttft_avg_ms=None, ttft_p90_ms=None, benchmark_duration_s=None)
        metrics, _notes = result_mapping.build_metrics([row])
        names = {m["name"] for m in metrics}
        self.assertNotIn("ttft", names, "缺值指标不该出现")
        self.assertNotIn("benchmark_duration", names)
        # 其余指标照常
        self.assertIn("tpot", names)
        self.assertIn("total_throughput", names)

    def test_minus_one_sentinel_is_treated_as_missing(self):
        """上游哨兵值 -1 不能当真实测量值进结果。"""
        row = self._row(ttft_avg_ms=-1, ttft_p90_ms=-1, tpot_avg_ms=-1, tpot_p90_ms=-1)
        metrics, _notes = result_mapping.build_metrics([row])
        names = {m["name"] for m in metrics}
        self.assertNotIn("ttft", names)
        self.assertNotIn("tpot", names)

    def test_hit_rate_unavailable_is_not_zero(self):
        """命中率没采到时不出指标，且原因进 notes。"""
        row = self._row(hit_rate_available=False, hit_rate_reason="no_metrics_endpoint",
                        hbm_hit_rate_total=None, ext_hit_rate_total=None)
        metrics, notes = result_mapping.build_metrics([row])
        names = {m["name"] for m in metrics}
        self.assertNotIn("prefix_cache_hit_rate", names)
        self.assertNotIn("external_prefix_cache_hit_rate", names)
        self.assertTrue(any("no_metrics_endpoint" in n for n in notes),
                        "未采集原因必须写进 notes，实际：%r" % notes)

    def test_hit_rate_available_emits_metric(self):
        row = self._row()
        metrics, _notes = result_mapping.build_metrics([row])
        hit = [m for m in metrics if m["name"] == "prefix_cache_hit_rate"]
        self.assertTrue(hit, "采到命中率时必须出指标")
        total = [m for m in hit if m["labels"].get("scope") is None and "dp_id" not in m["labels"]]
        self.assertTrue(total, "汇总命中率要在")
        self.assertAlmostEqual(total[0]["value"], 0.8125)
        self.assertEqual(total[0]["unit"], "ratio")

    def test_labels_unique_across_points(self):
        """Appendix A：同 name+statistic 下 labels 组合必须唯一。"""
        rows = [self._row(round=1, phase="warmup"),
                self._row(round=1, phase="full"),
                self._row(round=2, phase="warmup"),
                self._row(round=2, phase="full")]
        metrics, _notes = result_mapping.build_metrics(rows)
        keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
                for m in metrics]
        self.assertEqual(len(keys), len(set(keys)),
                         "labels 组合出现重复，平台会判 RESULT_INVALID")

    def test_per_device_and_total_throughput_differ_by_scope(self):
        """dp>1 时「总量」与「单卡」是两个不同的数，两者都要出。

        原用例用 dp=1 配 1200/600 —— dp=1 只有一张卡，单卡吞吐不可能等于总量的一半，
        fixture 自相矛盾。这里改成 dp=15（1200/15=80），语义才成立。
        """
        row = self._row(dp=15, output_token_throughput=1200.0, single_output_throughput=80.0)
        metrics, _notes = result_mapping.build_metrics([row])
        output_tp = [m for m in metrics if m["name"] == "output_throughput"]
        scopes = {m["labels"].get("scope"): m["value"] for m in output_tp}
        self.assertEqual(scopes.get("total"), 1200.0)
        self.assertEqual(scopes.get("per_device"), 80.0)

    def test_dp1_does_not_duplicate_throughput(self):
        """dp=1 时总量≡单卡：只能出一条，否则结果页把同一个数字打印两遍。"""
        row = self._row(dp=1, output_token_throughput=1200.0, single_output_throughput=1200.0)
        metrics, _notes = result_mapping.build_metrics([row])
        output_tp = [m for m in metrics if m["name"] == "output_throughput"]
        self.assertEqual(len(output_tp), 1, [m["labels"] for m in output_tp])
        self.assertEqual(output_tp[0]["labels"].get("scope"), "per_device")
        self.assertEqual(output_tp[0]["value"], 1200.0)

    def test_total_throughput_kept_when_per_device_absent(self):
        """只有总量那一条有数时不能丢指标。"""
        row = self._row(dp=1, output_token_throughput=1200.0,
                        single_output_throughput=None, single_total_throughput=None)
        metrics, _notes = result_mapping.build_metrics([row])
        output_tp = [m for m in metrics if m["name"] == "output_throughput"]
        self.assertEqual(len(output_tp), 1)
        self.assertEqual(output_tp[0]["labels"].get("scope"), "total")

    def test_labels_are_dimensions_only(self):
        """labels 是维度不是元数据：结果页每个不同的键占一列。

        dp / repeat_rate / seed / dataset 在同一轮内是常量，进 labels 只会让
        结果表多出无意义的列（实测单轮 prefix 渲染出 13 列、约 940px 宽）。
        group 是输入记录组号（int），round 是组内轮次号（str）。
        """
        metrics, _notes = result_mapping.build_metrics([self._row()])
        keys = {k for m in metrics for k in m["labels"]}
        self.assertLessEqual(
            keys,
            {"group", "round", "point", "phase", "input_len", "output_len", "concurrency",
             "test_name", "scope", "cache", "dp_id"},
            keys,
        )
        # 设计 §8.3 第 898 行要求这三项不得丢失
        for required in ("input_len", "output_len", "concurrency"):
            self.assertIn(required, keys)
        for metric in metrics:
            self.assertEqual(metric["labels"]["group"], 1, "单组也要带整数 group=1")
            self.assertEqual(metric["labels"]["round"], "1", "轮次维度改用 labels.round")

    def test_record_group_and_round_labels_do_not_collide(self):
        """输入记录组与组内轮次是两个维度：跨组同名指标不能被去重吞掉。

        回归：旧实现把轮次序号写进 labels.group（字符串）。改造后
        labels.group = 输入记录组（1-based int），labels.round = 组内轮次（str）；
        同一轮次在两组各跑一次时 (name,statistic,labels) 仍唯一且两条都保留。
        """
        rows_a = [self._row(round=1, phase="full"), self._row(round=1, phase="warmup")]
        rows_b = [self._row(round=1, phase="full"), self._row(round=1, phase="warmup")]
        metrics_a, _ = result_mapping.build_metrics(rows_a, record_group=1)
        metrics_b, _ = result_mapping.build_metrics(rows_b, record_group=2)
        combined = metrics_a + metrics_b
        keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
                for m in combined]
        self.assertEqual(len(keys), len(set(keys)),
                         "跨组同名同轮次指标出现 labels 重复，平台会判 RESULT_INVALID")
        self.assertEqual({m["labels"]["group"] for m in combined}, {1, 2})
        self.assertEqual({m["labels"]["round"] for m in combined}, {"1"})
        # 两组都保留了同名的命中率/延迟指标
        for name in ("ttft", "prefix_cache_hit_rate"):
            groups = {m["labels"]["group"] for m in combined if m["name"] == name}
            self.assertEqual(groups, {1, 2}, "跨组同名指标 %s 被吞了：%r" % (name, groups))
        # 组内同轮次同阶段仍会去重（重复执行保护）
        dup, _ = result_mapping.build_metrics(rows_a + rows_a, record_group=1)
        dup_keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
                    for m in dup]
        self.assertEqual(len(dup_keys), len(set(dup_keys)))

    def test_record_group_from_aggregated_row(self):
        """聚合后的 JSONL 行可自带 group 字段；不传 record_group 时以它为准。"""
        rows = [self._row(), self._row()]
        rows[0]["group"] = 1
        rows[1]["group"] = 2
        metrics, _notes = result_mapping.build_metrics(rows)
        self.assertEqual({m["labels"]["group"] for m in metrics}, {1, 2})
        keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
                for m in metrics]
        self.assertEqual(len(keys), len(set(keys)))

    def test_aisbench_failure_recorded_in_notes(self):
        row = self._row(aisbench_ok=False, aisbench_reason="aisbench_full_exit_1")
        _metrics, notes = result_mapping.build_metrics([row])
        self.assertTrue(any("aisbench_full_exit_1" in n for n in notes), notes)

    def test_no_metrics_downgrades_success_to_failed(self):
        """跑完了但一个指标都没有 → 不能报 succeeded。"""
        context = {
            "task_id": "t-test", "attempt_no": "0", "runner_seq": "0",
            "runner_name": "aisbench-perf", "runner_version": "0.1.0",
            "image_ref": "", "started_at": "2026-01-01T00:00:00+08:00", "duration_ms": 10,
        }
        result = result_mapping.build_result(context, {"mode": "perf"}, [], [],
                                            status="succeeded", error={})
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["error"]["code"], "RESULT_MISSING")


class TestNormalizeParams(unittest.TestCase):
    """mode 分支的条件必填与类型归一化。"""

    def test_perf_requires_datasets(self):
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_params([{"mode": "perf"}], run_perf.DEFAULTS)
        self.assertIn("datasets", str(ctx.exception))

    def test_prefix_requires_rounds(self):
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_params([{"mode": "prefix"}], run_perf.DEFAULTS)
        self.assertIn("rounds", str(ctx.exception))

    def test_perf_ignores_rounds(self):
        cfg = run_perf.normalize_params(
            [{"mode": "perf", "datasets": ["a"]}], run_perf.DEFAULTS)
        self.assertEqual(cfg["datasets"], ["a"])
        self.assertEqual(cfg["rounds"], [])

    def test_prefix_ignores_datasets(self):
        cfg = run_perf.normalize_params(
            [{"mode": "prefix", "rounds": [{"input_len": 8192}]}], run_perf.DEFAULTS)
        self.assertEqual(len(cfg["rounds"]), 1)

    def test_mode_enum_rejected(self):
        with self.assertRaises(run_perf.ParamError):
            run_perf.normalize_params([{"mode": "accuracy"}], run_perf.DEFAULTS)

    def test_duplicate_datasets_deduped(self):
        cfg = run_perf.normalize_params(
            [{"mode": "perf", "datasets": ["a", "b", "a", ""]}], run_perf.DEFAULTS)
        self.assertEqual(cfg["datasets"], ["a", "b"])

    def test_rounds_as_json_string(self):
        cfg = run_perf.normalize_params(
            [{"mode": "prefix", "rounds": '[{"input_len": 3500}]'}], run_perf.DEFAULTS)
        self.assertEqual(cfg["rounds"], [{"input_len": 3500}])

    def test_bad_rounds_json(self):
        with self.assertRaises(run_perf.ParamError):
            run_perf.normalize_params(
                [{"mode": "prefix", "rounds": "[not json"}], run_perf.DEFAULTS)

    def test_multiple_rows_are_not_merged(self):
        """normalize_params 只处理单条记录；多行必须走 normalize_param_records。"""
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_params(
                [{"mode": "perf", "datasets": ["a"], "batch_size": 8},
                 {"batch_size": 128}], run_perf.DEFAULTS)
        self.assertIn("多行", str(ctx.exception))


class TestNormalizeParamRecords(unittest.TestCase):
    """JSONL 每行 = 一个独立实验组：逐条套默认值、逐条校验、互不覆盖。"""

    def test_each_record_is_independent(self):
        configs = run_perf.normalize_param_records([
            (1, {"mode": "perf", "datasets": ["a"], "batch_size": 8, "max_out_len": 256}),
            (2, {"mode": "prefix", "rounds": [{"input_len": 256}]}),
        ], run_perf.DEFAULTS)
        self.assertEqual(len(configs), 2)
        self.assertEqual([c["_group"] for c in configs], [1, 2])
        self.assertEqual([c["_line"] for c in configs], [1, 2])
        self.assertEqual(configs[0]["mode"], "perf")
        self.assertEqual(configs[1]["mode"], "prefix")
        self.assertEqual(configs[0]["batch_size"], 8)
        self.assertEqual(configs[0]["max_out_len"], 256)
        # 后一行没写 batch_size/max_out_len，得到各自缺省值，不被前一行覆盖/泄漏
        self.assertEqual(configs[1]["batch_size"], run_perf.DEFAULTS["batch_size"])
        self.assertEqual(configs[1]["max_out_len"], run_perf.DEFAULTS["max_out_len"])
        # 前一行没写 rounds，保持默认空；后一行有 rounds
        self.assertEqual(configs[0]["rounds"], [])
        self.assertEqual(configs[1]["rounds"], [{"input_len": 256}])

    def test_two_records_same_parameters_are_kept_separately(self):
        rows = [(1, {"mode": "perf", "datasets": ["a"], "batch_size": 8}),
                (2, {"mode": "perf", "datasets": ["a"], "batch_size": 256})]
        configs = run_perf.normalize_param_records(rows, run_perf.DEFAULTS)
        self.assertEqual([c["batch_size"] for c in configs], [8, 256])
        self.assertEqual([c["_group"] for c in configs], [1, 2])

    def test_bad_record_reports_line_group_and_field(self):
        """任一记录非法：报错带原文件行号、组号与出问题的字段名。"""
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_param_records([
                (1, {"mode": "perf", "datasets": ["a"]}),
                (3, {"mode": "perf", "datasets": ["a"], "batch_size": 0}),
            ], run_perf.DEFAULTS)
        message = str(ctx.exception)
        self.assertIn("第 3 行", message)
        self.assertIn("第 2 组", message)
        self.assertIn("batch_size", message)

    def test_bad_record_missing_required_field_reports_context(self):
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_param_records([
                (2, {"mode": "perf"}),
            ], run_perf.DEFAULTS)
        message = str(ctx.exception)
        self.assertIn("第 2 行", message)
        self.assertIn("第 1 组", message)
        self.assertIn("datasets", message)

    def test_mode_override_applies_to_all_records(self):
        configs = run_perf.normalize_param_records([
            (1, {"datasets": ["a"], "rounds": [{"input_len": 128}]}),
            (2, {"mode": "perf", "datasets": ["b"], "rounds": [{"input_len": 256}]}),
        ], run_perf.DEFAULTS, mode_override="prefix")
        self.assertEqual([c["mode"] for c in configs], ["prefix", "prefix"])
        self.assertEqual([c["rounds"][0]["input_len"] for c in configs], [128, 256])

    def test_mode_override_validates_overridden_mode(self):
        """--mode prefix 覆盖后按 prefix 校验（不是先按 perf 报缺 datasets）。"""
        configs = run_perf.normalize_param_records([
            (1, {"rounds": [{"input_len": 128}]}),
        ], run_perf.DEFAULTS, mode_override="prefix")
        self.assertEqual(configs[0]["mode"], "prefix")
        with self.assertRaises(run_perf.ParamError) as ctx:
            run_perf.normalize_param_records([
                (1, {"mode": "prefix", "rounds": [{"input_len": 128}]}),
            ], run_perf.DEFAULTS, mode_override="perf")
        self.assertIn("datasets", str(ctx.exception))

    def test_read_param_records_skips_blank_and_comment_lines_keeps_lineno(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "params.jsonl")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("# 注释行\n")
                handle.write("\n")
                handle.write('{"mode":"perf","datasets":["a"]}\n')
                handle.write("   \n")
                handle.write("  # 缩进的注释也跳过\n")
                handle.write('{"mode":"perf","datasets":["b"]}\n')
            records = run_perf.read_param_records(path)
            self.assertEqual([line for line, _obj in records], [3, 6])
            self.assertEqual([obj["datasets"] for _line, obj in records], [["a"], ["b"]])
            configs = run_perf.normalize_param_records(records, run_perf.DEFAULTS)
            self.assertEqual([c["_group"] for c in configs], [1, 2])
            self.assertEqual([c["_line"] for c in configs], [3, 6])
            # read_params 兼容旧签名，只返回对象列表
            self.assertEqual(len(run_perf.read_params(path)), 2)

    def test_bad_json_line_reports_original_lineno_and_group(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "params.jsonl")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write('{"mode":"perf","datasets":["a"]}\n')
                handle.write("\n")
                handle.write("{not json}\n")
            with self.assertRaises(run_perf.ParamError) as ctx:
                run_perf.read_param_records(path)
            message = str(ctx.exception)
            self.assertIn("第 3 行", message)
            self.assertIn("第 2 组", message)

    def test_empty_records_returns_empty_list(self):
        self.assertEqual(run_perf.normalize_param_records([], run_perf.DEFAULTS), [])


class TestParsePerfTable(unittest.TestCase):
    """真 ais_bench 的 perf 汇总表解析。"""

    LOG = """\
==============================================================================
                                           Performance Metrics
==============================================================================
Total Requests:                         512
Benchmark Duration:                   1234.56
Concurrency:                            64.00
Max Concurrency:                        64
Request Throughput:                     0.41
==============================================================================
|       | Average | Min | Max | P50 | P75 | P90 | P95 | P99 |
|---|---|---|---|---|---|---|---|---|
| E2EL | 2100.00 | 1800.00 | 3000.00 | 2050.00 | 2100.00 | 2300.00 | 2400.00 | 2500.00 |
| TTFT | 210.00 | 150.00 | 400.00 | 205.00 | 210.00 | 230.00 | 240.00 | 250.00 |
| TPOT | 12.50 | 10.00 | 18.00 | 12.00 | 12.50 | 13.00 | 13.50 | 14.00 |
==============================================================================
Output Token Throughput:             1200.00 token/s
Input Token Throughput:              3600.00 token/s
Total Token Throughput:              4800.00 token/s
==============================================================================
"""

    def test_parses_avg_and_p90(self):
        with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False,
                                         encoding="utf-8") as handle:
            handle.write(self.LOG)
            path = handle.name
        try:
            metrics, notes = run_perf.parse_perf_table(path)
        finally:
            os.unlink(path)
        self.assertEqual(notes, [])
        by_key = {(m["name"], m["statistic"]): m for m in metrics}
        self.assertIn(("ttft", "mean"), by_key)
        self.assertAlmostEqual(by_key[("ttft", "mean")]["value"], 210.0)
        self.assertAlmostEqual(by_key[("ttft", "p90")]["value"], 230.0)
        self.assertAlmostEqual(by_key[("tpot", "mean")]["value"], 12.5)
        self.assertAlmostEqual(by_key[("e2e_latency", "mean")]["value"], 2100.0)
        self.assertEqual(by_key[("ttft", "mean")]["unit"], "ms")
        self.assertEqual(by_key[("output_throughput", "mean")]["unit"], "tok/s")

    def test_parses_e2el(self):
        """E2EL 的行名归一化必须保留数字：只留字母会把它变成 EEL 而静默丢失。

        真 ais_bench 汇总表的行名就是 `E2EL`，这条守卫防止 normalize_row_label 退化。
        """
        self.assertEqual(run_perf.normalize_row_label("E2EL"), "e2el")
        self.assertEqual(run_perf.normalize_row_label("Output Token Throughput"),
                         "outputtokenthroughput")
        with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False,
                                         encoding="utf-8") as handle:
            handle.write(self.LOG)
            path = handle.name
        try:
            metrics, _notes = run_perf.parse_perf_table(path)
        finally:
            os.unlink(path)
        names = {m["name"] for m in metrics}
        self.assertIn("e2e_latency", names, "E2EL 必须被解析出来，否则端到端延迟静默丢失")

    def test_missing_log_is_noted(self):
        metrics, notes = run_perf.parse_perf_table("/nonexistent/aisbench.log")
        self.assertEqual(metrics, [])
        self.assertTrue(notes)

    def test_log_without_table_is_noted(self):
        with tempfile.NamedTemporaryFile("w", suffix=".log", delete=False,
                                         encoding="utf-8") as handle:
            handle.write("nothing useful here\n")
            path = handle.name
        try:
            metrics, notes = run_perf.parse_perf_table(path)
        finally:
            os.unlink(path)
        self.assertEqual(metrics, [])
        self.assertTrue(notes)


class TestTarget(unittest.TestCase):
    """AG_SERVED_URL 归一化。"""

    def test_ip_url(self):
        target = run_perf.Target("http://10.0.0.5:8000")
        self.assertTrue(target.is_usable())
        self.assertEqual(target.host, "10.0.0.5")
        self.assertEqual(target.port, 8000)
        self.assertEqual(target.url, "http://10.0.0.5:8000")
        self.assertTrue(target.is_ip())
        self.assertEqual(target.host_for_config(), "10.0.0.5")

    def test_bare_hostport(self):
        target = run_perf.Target("10.0.0.5:8188")
        self.assertEqual(target.host, "10.0.0.5")
        self.assertEqual(target.port, 8188)
        self.assertEqual(target.scheme, "http")

    def test_hostname_uses_loopback_placeholder(self):
        """上游要求 host_ip 是字面量 IP；主机名必须用回环地址占位（FAQ #4）。"""
        target = run_perf.Target("http://llm-service.default.svc.cluster.local:8000")
        self.assertFalse(target.is_ip())
        self.assertEqual(target.host_for_config(), "127.0.0.1")
        self.assertIn("llm-service", target.url)

    def test_v1_suffix_stripped(self):
        target = run_perf.Target("http://10.0.0.5:8000/v1")
        self.assertEqual(target.url, "http://10.0.0.5:8000")

    def test_empty(self):
        target = run_perf.Target("")
        self.assertFalse(target.is_usable())

    def test_ipv6(self):
        target = run_perf.Target("http://[::1]:8000")
        self.assertTrue(target.is_ip())
        self.assertEqual(target.port, 8000)


class TestRunTimeout(unittest.TestCase):
    """run_timeout 必须对**静默**子进程也生效。

    回归：原实现把超时判断写在 `for line in proc.stdout` 循环体里，子进程只要不输出
    就永远走不到那个判断。ais_bench 在长压测里正是长时间静默，于是 run_timeout 形同
    虚设（实测 run_timeout=2、子进程睡 30s → 整跑 32s）。
    """

    def _run(self, code, timeout):
        import time
        with tempfile.TemporaryDirectory() as tmp:
            log = os.path.join(tmp, "run.log")
            open(log, "w").close()
            started = time.time()
            rc, timed_out = run_perf.run_with_timeout(
                [sys.executable, "-c", code], log, timeout, False)
            return rc, timed_out, time.time() - started, open(log, encoding="utf-8", errors="replace").read()

    def test_silent_child_is_killed_at_deadline(self):
        rc, timed_out, elapsed, body = self._run("import time; time.sleep(30)", 2)
        self.assertTrue(timed_out, "静默子进程没有被判超时")
        self.assertLess(elapsed, 15, "超时到点后仍等了 %.1fs" % elapsed)
        self.assertNotEqual(rc, 0)
        self.assertIn("超时", body)

    def test_chatty_child_is_killed_at_deadline(self):
        rc, timed_out, elapsed, _ = self._run(
            "import time\nfor i in range(60):\n    print(i, flush=True)\n    time.sleep(0.5)", 2)
        self.assertTrue(timed_out)
        self.assertLess(elapsed, 15)

    def test_no_timeout_when_child_exits_first(self):
        rc, timed_out, elapsed, _ = self._run("print('done')", 10)
        self.assertFalse(timed_out)
        self.assertEqual(rc, 0)
        self.assertLess(elapsed, 5)

    def test_output_is_captured_before_timeout(self):
        _, timed_out, _, body = self._run(
            "import time\nprint('hello-from-child', flush=True)\ntime.sleep(30)", 2)
        self.assertTrue(timed_out)
        self.assertIn("hello-from-child", body, "超时前产生的输出被丢了")


class TestTerminateGroup(unittest.TestCase):
    """_terminate_group 必须真的终止进程树。

    回归：原实现 `except Exception: proc.terminate()` 把 Windows 上 `os.killpg` 的
    AttributeError 吞掉，退化成只杀父进程，孙进程继续睡满超时。
    """

    def test_grandchild_does_not_survive(self):
        import subprocess
        import time
        # 父进程再起一个子进程，模拟「prefix_bench → ais_bench」
        parent = ("import subprocess, sys, time\n"
                  "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
                  "time.sleep(30)\n")
        proc = subprocess.Popen([sys.executable, "-c", parent],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)
        time.sleep(1.5)
        started = time.time()
        run_perf._terminate_group(proc)
        self.assertLess(time.time() - started, 15, "终止耗时过长")
        self.assertIsNotNone(proc.poll(), "父进程没有被终止")


class TestCheckDatasetsDir(unittest.TestCase):
    """数据集配置目录预检。"""

    def test_missing_dir(self):
        with self.assertRaises(run_perf.ParamError):
            run_perf.check_datasets_dir("/nonexistent/datasets", ["a"])

    def test_missing_dataset_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            open(os.path.join(tmp, "present.py"), "w").close()
            with self.assertRaises(run_perf.ParamError) as ctx:
                run_perf.check_datasets_dir(tmp, ["absent"])
            self.assertIn("absent", str(ctx.exception))

    def test_present_dataset_ok(self):
        with tempfile.TemporaryDirectory() as tmp:
            open(os.path.join(tmp, "gsm8k.py"), "w").close()
            run_perf.check_datasets_dir(tmp, ["gsm8k"])


if __name__ == "__main__":
    unittest.main(verbosity=2)

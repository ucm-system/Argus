#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""自定义 HTTP header 的 AISBench 模型包装单测（本机装有 ais_bench 时运行）。"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL_DIR = os.path.join(os.path.dirname(HERE), "tool")
sys.path.insert(0, TOOL_DIR)


def _load_module():
    import argus_api_model
    return argus_api_model


HAS_AISBENCH = (sys.platform.startswith("linux")
                and importlib.util.find_spec("ais_bench") is not None)


class HeaderModelTests(unittest.TestCase):
    def setUp(self):
        self._old = os.environ.get("AGP_REQUEST_HEADERS")
        os.environ["AGP_REQUEST_HEADERS"] = json.dumps(
            {"X-data-parallel-rank": "0", "X-Trace-Mode": "test"})

    def tearDown(self):
        if self._old is None:
            os.environ.pop("AGP_REQUEST_HEADERS", None)
        else:
            os.environ["AGP_REQUEST_HEADERS"] = self._old

    @unittest.skipUnless(HAS_AISBENCH, "需要 Linux 上的 ais_bench 才能导入模型包装")
    def test_custom_headers_are_applied(self):
        module = _load_module()
        model = module.ArgusVLLMCustomAPIChat(
            path="/tmp", model="mock-model", host_ip="localhost",
            host_port=1, url="http://127.0.0.1:1")
        self.assertEqual(model.headers.get("Content-Type"), "application/json")
        self.assertEqual(model.headers.get("X-data-parallel-rank"), "0")
        self.assertEqual(model.headers.get("X-Trace-Mode"), "test")
        self.assertFalse(model.stream)

    @unittest.skipUnless(HAS_AISBENCH, "需要 Linux 上的 ais_bench 才能导入模型包装")
    def test_stream_wrapper_keeps_stream_semantics(self):
        module = _load_module()
        model = module.ArgusVLLMCustomAPIChatStream(
            path="/tmp", model="mock-model", host_ip="localhost",
            host_port=1, url="http://127.0.0.1:1")
        self.assertTrue(model.stream)
        self.assertEqual(model.headers.get("X-data-parallel-rank"), "0")

    def test_wrapper_updates_headers_before_service_probe(self):
        """不依赖真实 ais_bench：用假基类验证 headers 在 /v1/models 探活前已注入。"""
        saved = {}
        names = ("ais_bench", "ais_bench.benchmark", "ais_bench.benchmark.models")
        for name in names:
            saved[name] = sys.modules.get(name)

        class FakeBase:
            stream = False

            def __init__(self, *args, **kwargs):
                self.headers = {"Content-Type": "application/json"}
                self.stream = bool(kwargs.get("stream", self.stream))
                if not kwargs.get("model"):
                    self.model = self._get_service_model_path()
                else:
                    self.model = kwargs.get("model")

            def _get_service_model_path(self):
                self.probe_headers = dict(self.headers)
                return "auto-model"

        class FakeStream(FakeBase):
            def __init__(self, *args, **kwargs):
                kwargs["stream"] = True
                super().__init__(*args, **kwargs)

        try:
            ais_bench = types.ModuleType("ais_bench")
            benchmark = types.ModuleType("ais_bench.benchmark")
            models = types.ModuleType("ais_bench.benchmark.models")
            models.VLLMCustomAPIChat = FakeBase
            models.VLLMCustomAPIChatStream = FakeStream
            sys.modules["ais_bench"] = ais_bench
            sys.modules["ais_bench.benchmark"] = benchmark
            sys.modules["ais_bench.benchmark.models"] = models
            spec = importlib.util.spec_from_file_location(
                "argus_api_model_fake_test",
                os.path.join(TOOL_DIR, "argus_api_model.py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            model = module.ArgusVLLMCustomAPIChat(model="")
            self.assertEqual(model.model, "auto-model")
            self.assertEqual(model.probe_headers.get("X-data-parallel-rank"), "0")
            self.assertEqual(model.headers.get("X-Trace-Mode"), "test")
            stream_model = module.ArgusVLLMCustomAPIChatStream(model="m")
            self.assertTrue(stream_model.stream)
            self.assertEqual(stream_model.headers.get("X-data-parallel-rank"), "0")
        finally:
            for name, old in saved.items():
                if old is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = old


if __name__ == "__main__":
    unittest.main(verbosity=2)

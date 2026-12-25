"""Argus Runner 的 AISBench API 模型包装（非上游代码）。

AISBench 3.1 的 BaseAPIModel 只有 `self.headers = {"Content-Type": ...}` +
可选的 Authorization；构造函数没有自定义 header 参数。BaseAPIModel 的所有
请求（/v1/models 探活与 /v1/chat/completions）都使用 self.headers。

这里用子类在模型构建后把 AGP_REQUEST_HEADERS（JSON 对象）合并进
self.headers，从而让 aisbench-prefix 的每个实验组给每条推理请求附加自己的
HTTP header（例如 X-data-parallel-rank）。不引入 AISBench 的上游改动。
"""
from __future__ import annotations

from ais_bench.benchmark.models import VLLMCustomAPIChat, VLLMCustomAPIChatStream

from prefix_env import request_headers


class _ArgusHeaderMixin:
    def _argus_apply_headers(self):
        headers = request_headers()
        if headers:
            self.headers.update(headers)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._argus_apply_headers()

    def _get_service_model_path(self):
        # VLLMCustomAPIChat 在 model 为空时会先探活 /v1/models；该请求也走
        # self.headers，因此探活前也要把自定义 header 合进去（与 AISBench
        # 的 BaseAPIModel 行为保持兼容）。
        if hasattr(self, "headers"):
            self._argus_apply_headers()
        return super()._get_service_model_path()


class ArgusVLLMCustomAPIChat(_ArgusHeaderMixin, VLLMCustomAPIChat):
    pass


class ArgusVLLMCustomAPIChatStream(_ArgusHeaderMixin, VLLMCustomAPIChatStream):
    pass

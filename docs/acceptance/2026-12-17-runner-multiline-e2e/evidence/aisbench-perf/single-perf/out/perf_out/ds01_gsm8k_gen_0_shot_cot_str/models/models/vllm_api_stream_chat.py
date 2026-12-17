# 由 aisbench-perf 运行期生成（Runner 只读根文件系统，不改镜像内文件）
# 注意：不要写 request_type —— VLLMCustomAPIChat 的 __init__ 没有这个形参，
# 传了会在 build_from_cfg 时抛
#   TypeError: VLLMCustomAPIChat.__init__() got an unexpected keyword argument 'request_type'
# （实测 ais_bench 3.1.20260630）。是否走 chat 由类本身决定。
from ais_bench.benchmark.models import VLLMCustomAPIChatStream
from ais_bench.benchmark.utils.model_postprocessors import extract_non_reasoning_content

models = [
    dict(
        attr="service",
        type=VLLMCustomAPIChatStream,
        abbr="vllm-api-stream-chat",
        path="/tmp/argus-runner-e2e-7hnkpjtb/perf/model",
        model="mock-model",
        host_ip="127.0.0.1",
        host_port=18099,
        url="http://127.0.0.1:18099",
        max_out_len=192,
        batch_size=16,
        request_rate=0.0,
        retry=2,
        api_key=__import__("os").environ.get("ENDPOINT_API_KEY", ""),
        trust_remote_code=False,
        generation_kwargs=dict(
            temperature=0.01,
            ignore_eos=False,
        ),
        pred_postprocessor=dict(type=extract_non_reasoning_content),
    )
]

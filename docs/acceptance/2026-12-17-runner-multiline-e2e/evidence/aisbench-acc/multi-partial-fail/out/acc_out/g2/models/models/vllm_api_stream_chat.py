# 由 Argus Runner aisbench-acc 生成（每个数据集一份，跑完留档在产物目录）。
# 凭据只走环境变量：落盘的配置里不出现明文 key。
import os

from ais_bench.benchmark.models import VLLMCustomAPIChat
from ais_bench.benchmark.utils.postprocess.model_postprocessors import extract_non_reasoning_content

_API_KEY = os.environ.get("ENDPOINT_API_KEY", "")

models = [
    dict(
        attr="service",
        # type 必须是**类对象**而不是字符串：mmengine 的 Registry.build 收到字符串时会
        # 去 registry 里按注册名查找，而 vllm_api_stream_chat 只是配置文件的名字，
        # 不是注册名（注册名是 VLLMCustomAPIChat 这个类）。字符串写法会报
        # KeyError: 'vllm_api_stream_chat is not in the ais_bench::model registry'。
        # 官方 configs/models/vllm_api/vllm_api_stream_chat.py 也是这么写的。
        type=VLLMCustomAPIChat,
        abbr='argus_acc',
        path="/tmp/argus-runner-e2e-7hnkpjtb/acc/model",
        model="Qwen3-1.7B",
        stream=True,
        api_key=_API_KEY,
        request_rate=0.0,
        use_timestamp=False,
        retry=2,
        host_ip="localhost",
        host_port=18099,
        url="http://127.0.0.1:18099",
        max_out_len=1024,
        batch_size=64,
        trust_remote_code=False,
        generation_kwargs=dict(
            temperature=0.0,
            ignore_eos=False,
        ),
        # 思考型模型（qwen3/r1 等）只取最终答案，否则判分会被思维链干扰
        pred_postprocessor=dict(type=extract_non_reasoning_content),
    )
]

from argus_api_model import argus_model_for_replace

# 【本地改动】凭据只走环境变量（§12.4）：模板里不再有 `api_key_for_replace`，
# 而是写一句「运行时从 ENDPOINT_API_KEY 读」的表达式。这样
# <work_path>/…/vllm_api_chat_temp.py 与 <point_dir>/temp_api.py 落盘时都不含明文 key，
# 容器里 `ps` 也看不到（run.sh 从不把它拼进 argv），日志里只有 `api_key=_API_KEY`。
# 注意：不要在 mmengine 配置文件顶层写 `import os`——Python 3.11+ 下 os 的
# ModuleSpec.origin 为 'frozen'，mmengine 0.10.7 会把它误改写为 LazyObject，
# 导致 os.environ.get(...) 触发 RuntimeError（issue #2）。
_API_KEY = __import__("os").environ.get("ENDPOINT_API_KEY", "")

models = [
    dict(
        attr="service",
        type=argus_model_for_replace,
        abbr='test_abbr_for_replace',
        path="model_path_for_replace",
        model="model_name_for_replace",
        api_key=_API_KEY,
        request_rate=rr_for_replace,
        retry=2,
        host_ip="ip_for_replace",
        host_port=port_for_replace,
        url="url_for_replace",
        max_out_len=outputlen_for_replace,
        batch_size=concurrency_for_replace,
        generation_kwargs=dict(
            temperature=0,
            ignore_eos=True,
        )
    )
]

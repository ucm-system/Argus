# syntax=docker/dockerfile:1
# =============================================================================
# Argus Runner: encode-cache —— 多模态 encode cache 性能测量
#
# 构建上下文 = runners/encode-cache/（CI 的 runner.yml 就是这样传的）：
#   docker build -f runners/encode-cache/build/Dockerfile -t \
#     ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0 runners/encode-cache
#
# 请求发送 / SSE 计时 / 标准汇总由 EvalScope perf（固定 1.16.0）提供：
#   OpenaiPlugin.build_request + AioHttpClient.post + BenchmarkData + MetricsAccumulator
# （与 ClawPerf 相同的用法；Runner 自己保留 warm/cold 配对、P50/P95 与派生指标）。
# 另外需要 Pillow（图片/视频帧扰动）、pyarrow（读取 parquet/arrow 数据集）与 PyAV（把 OmniBench 的 mp3 音频解码成 PCM WAV 做冷对照）。
# 不下载模型、不访问外网；数据集由平台共享挂载提供。
# =============================================================================
FROM python:3.11-slim-bookworm

ARG RUNNER_UID=10001
ARG RUNNER_GID=10001
ARG PIP_INDEX_URL=https://pypi.org/simple
ARG EVALSCOPE_VERSION=1.16.0
ARG REQUESTS_VERSION=2.34.2
ARG PILLOW_VERSION=11.2.1
ARG PYARROW_VERSION=24.0.0
ARG AV_VERSION=18.1.1

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/tmp \
    TMPDIR=/tmp \
    HF_HUB_OFFLINE=1 \
    HF_DATASETS_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    MODELSCOPE_OFFLINE=1 \
    EVALSCOPE_VERSION=${EVALSCOPE_VERSION}

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates bash; \
    rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    groupadd --gid "${RUNNER_GID}" runner; \
    useradd --uid "${RUNNER_UID}" --gid "${RUNNER_GID}" \
            --home-dir /tmp --no-create-home --shell /bin/bash runner

# 版本在构建期钉死（§6.2 可追溯）；EvalScope 1.16 固定版本，和 evalscope-acc 对齐。
RUN set -eux; \
    python -m pip install --upgrade pip setuptools wheel --index-url "${PIP_INDEX_URL}"; \
    python -m pip install --index-url "${PIP_INDEX_URL}" \
        "requests==${REQUESTS_VERSION}" \
        "pillow==${PILLOW_VERSION}" \
        "pyarrow==${PYARROW_VERSION}" \
        "av==${AV_VERSION}" \
        "evalscope[perf]==${EVALSCOPE_VERSION}"

COPY run.sh run_encode_cache.py /runner/
RUN set -eux; \
    sed -i 's/\r$//' /runner/run.sh /runner/run_encode_cache.py; \
    chmod 0755 /runner/run.sh /runner/run_encode_cache.py

RUN set -eux; \
    mkdir -p /workspace/output /workspace/input; \
    chown -R "${RUNNER_UID}:${RUNNER_GID}" /workspace /runner

USER ${RUNNER_UID}:${RUNNER_GID}
RUN set -eux; \
    python -c "import requests, PIL, pyarrow, av, evalscope; print('requests', requests.__version__, 'pillow', PIL.__version__, 'pyarrow', pyarrow.__version__, 'av', av.__version__, 'evalscope', getattr(evalscope, '__version__', '?'))"; \
    python -c "import evalscope, sys; sys.exit(0 if evalscope.__version__ == '${EVALSCOPE_VERSION}' else 1)"; \
    python -c "from evalscope.perf.arguments import Arguments; from evalscope.perf.core.http_client import AioHttpClient; from evalscope.perf.plugin.api.openai_api import OpenaiPlugin; from evalscope.perf.utils.benchmark_util import BenchmarkData, MetricsAccumulator; print('evalscope.perf imports OK')"; \
    python -c "import ast; [ast.parse(open(p, encoding='utf-8').read(), p) for p in ('/runner/run_encode_cache.py',)]"; \
    test -x /runner/run.sh; \
    test -w /workspace/output; \
    test -w /tmp; \
    id -u | grep -qx "${RUNNER_UID}"

WORKDIR /workspace
ENTRYPOINT ["/runner/run.sh"]

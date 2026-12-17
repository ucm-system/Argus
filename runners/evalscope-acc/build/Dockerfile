# syntax=docker/dockerfile:1
# =============================================================================
# evalscope-acc —— EvalScope 精度评测镜像（纯离线运行、依赖自包含）
#
# 构建（CI 用，见 .github/workflows/runner.yml）：
#   docker build -f runners/evalscope-acc/build/Dockerfile -t <image> runners/evalscope-acc
# 构建上下文是 runners/evalscope-acc/ 本身（COPY 路径相对它）。
#
# 硬约束：
#   1) 运行期零安装/零下载：EvalScope、datasets、modelscope、transformers 等全部在构建期装好；
#      运行期强制 HF_HUB_OFFLINE / HF_DATASETS_OFFLINE / TRANSFORMERS_OFFLINE / MODELSCOPE_OFFLINE，
#      不访问外网、不下载模型/分词器/数据集。
#   2) 多架构：python:3.11-slim-bookworm 支持 amd64/arm64；EvalScope 1.16 要求 Python >= 3.11。
#   3) 非 root 10001，根文件系统只读；可写目录只有 /tmp 与 /workspace/output。
# =============================================================================
FROM python:3.11-slim-bookworm

# EvalScope 版本钉死（§6.2：镜像里不留浮动版本）。升级时改这里并同步 runner.yaml.version。
ARG EVALSCOPE_VERSION=1.16.0
ARG RUNNER_UID=10001
ARG RUNNER_GID=10001

# 国内/企业内镜像源可在构建时覆盖（不写死在 Dockerfile 里，便于不同 CI 环境复用）
ARG PIP_INDEX_URL=https://pypi.org/simple

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

# 只读根文件系统：把一切可写状态赶到 /tmp；运行期禁止联网取数据/模型。
ENV HOME=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    HF_HOME=/tmp/hf \
    HF_DATASETS_CACHE=/tmp/hf/datasets \
    MODELSCOPE_CACHE=/tmp/modelscope \
    MPLCONFIGDIR=/tmp/matplotlib \
    TMPDIR=/tmp \
    HF_HUB_OFFLINE=1 \
    HF_DATASETS_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    MODELSCOPE_OFFLINE=1 \
    EVALSCOPE_VERSION=${EVALSCOPE_VERSION}

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        bash \
    ; \
    rm -rf /var/lib/apt/lists/*

# 非 root 运行用户。uid/gid 固定 10001（§13.2）。
RUN set -eux; \
    groupadd --gid "${RUNNER_GID}" runner; \
    useradd --uid "${RUNNER_UID}" --gid "${RUNNER_GID}" \
            --home-dir /tmp --no-create-home --shell /bin/bash runner

# EvalScope 与其全部运行期依赖在构建期安装并钉死版本。
RUN set -eux; \
    python -m pip install --upgrade pip setuptools wheel; \
    python -m pip install --index-url "${PIP_INDEX_URL}" "evalscope==${EVALSCOPE_VERSION}"

# Runner 自身代码。全部放 /runner（只读）。
COPY run.sh run_evalscope.py argus_progress.py /runner/
# Windows 检出的 CRLF 会让 `#!/usr/bin/env bash` 变成 `bash\r`，启动即 "not found"。
RUN set -eux; \
    sed -i 's/\r$//' /runner/run.sh /runner/run_evalscope.py /runner/argus_progress.py; \
    chmod +x /runner/run.sh /runner/run_evalscope.py

# 运行期需要的可写目录（/tmp 由平台给可写卷；output/input 由平台挂载）。
RUN set -eux; \
    mkdir -p /workspace/output /workspace/input /tmp/hf/datasets /tmp/modelscope /tmp/matplotlib /tmp/.cache /tmp/.config; \
    chown -R "${RUNNER_UID}:${RUNNER_GID}" /workspace /tmp/hf /tmp/modelscope /tmp/matplotlib /tmp/.cache /tmp/.config

# 构建期自检：以运行身份确认 EvalScope 可导入、CLI 可启动、驱动语法正确、entry 可执行。
USER ${RUNNER_UID}:${RUNNER_GID}
RUN set -eux; \
    python -c "import evalscope; print('evalscope', evalscope.__version__)"; \
    python -c "import evalscope, sys; sys.exit(0 if evalscope.__version__ == '${EVALSCOPE_VERSION}' else 1)"; \
    evalscope --version; \
    python -c "import ast; [ast.parse(open(p, encoding='utf-8').read(), p) for p in ('/runner/run_evalscope.py', '/runner/argus_progress.py')]"; \
    test -x /runner/run.sh

WORKDIR /tmp
ENTRYPOINT ["/runner/run.sh"]

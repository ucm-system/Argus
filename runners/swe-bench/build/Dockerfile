# syntax=docker/dockerfile:1
# Argus Runner: swe-bench-agent — mini-swe-agent SWE-bench rollout + perf proxy client.
ARG BASE_IMAGE=python:3.11-slim-bookworm
FROM ${BASE_IMAGE}
USER root

ARG PIP_INDEX_URL=https://pypi.org/simple
ARG INSTALL_OS_PACKAGES=true
ARG RUNNER_UID=10001
ARG RUNNER_GID=10001

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    TZ=Asia/Shanghai \
    MSWEA_COST_TRACKING=ignore_errors \
    LITELLM_LOCAL_MODEL_COST_MAP=True

RUN set -eux; \
    if [ "${INSTALL_OS_PACKAGES}" = "true" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates bash git; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    getent group runner >/dev/null || groupadd --gid "${RUNNER_GID}" runner; \
    id -u runner >/dev/null 2>&1 || useradd --uid "${RUNNER_UID}" --gid "${RUNNER_GID}" --home-dir /tmp --no-create-home --shell /bin/bash runner; \
    mkdir -p /runner /workspace/input /workspace/output; \
    chown -R "${RUNNER_UID}:${RUNNER_GID}" /runner /workspace

COPY requirements.txt /tmp/requirements.txt
RUN set -eux; \
    python -m pip install --upgrade pip setuptools wheel --index-url "${PIP_INDEX_URL}"; \
    python -m pip install --index-url "${PIP_INDEX_URL}" -r /tmp/requirements.txt; \
    rm -f /tmp/requirements.txt

COPY run.sh run_swe_bench_agent.py streaming_model.py report.py evaluation.py service_env.py /runner/
COPY data /runner/data
RUN set -eux; \
    sed -i 's/\r$//' /runner/run.sh /runner/run_swe_bench_agent.py /runner/streaming_model.py /runner/report.py; \
    chmod +x /runner/run.sh /runner/run_swe_bench_agent.py; \
    python -c "import ast; [ast.parse(open(p, encoding='utf-8').read(), p) for p in ('/runner/run_swe_bench_agent.py', '/runner/streaming_model.py', '/runner/report.py', '/runner/evaluation.py', '/runner/service_env.py')]"; \
    test -x /runner/run.sh; \
    chown -R "${RUNNER_UID}:${RUNNER_GID}" /runner

USER ${RUNNER_UID}:${RUNNER_GID}
WORKDIR /tmp
ENTRYPOINT ["/runner/run.sh"]

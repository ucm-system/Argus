# syntax=docker/dockerfile:1
# swe-bench-perf-proxy — transparent streaming LLM API performance proxy (PoC)
ARG BASE_IMAGE=python:3.11-slim-bookworm
FROM ${BASE_IMAGE}
USER root

ARG PIP_INDEX_URL=https://pypi.org/simple
ARG INSTALL_OS_PACKAGES=true
ARG PROXY_UID=10001
ARG PROXY_GID=10001

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    TZ=Asia/Shanghai \
    PYTHONPATH=/app

RUN set -eux; \
    if [ "${INSTALL_OS_PACKAGES}" = "true" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates; \
      rm -rf /var/lib/apt/lists/*; \
    fi; \
    getent group proxy >/dev/null || groupadd --gid "${PROXY_GID}" proxy; \
    id -u proxy >/dev/null 2>&1 || useradd --uid "${PROXY_UID}" --gid "${PROXY_GID}" --home-dir /tmp --no-create-home --shell /bin/bash proxy; \
    mkdir -p /app /var/lib/swe-bench-perf-proxy /tmp; \
    chown -R "${PROXY_UID}:${PROXY_GID}" /app /var/lib/swe-bench-perf-proxy

COPY requirements.txt /tmp/requirements.txt
RUN set -eux; \
    python -m pip install --upgrade pip setuptools wheel --index-url "${PIP_INDEX_URL}"; \
    python -m pip install --index-url "${PIP_INDEX_URL}" -r /tmp/requirements.txt; \
    rm -f /tmp/requirements.txt

COPY perf_proxy /app/perf_proxy
RUN set -eux; \
    python -c "import ast, pathlib; [ast.parse(p.read_text(encoding='utf-8'), str(p)) for p in pathlib.Path('/app/perf_proxy').glob('*.py')]"; \
    chown -R "${PROXY_UID}:${PROXY_GID}" /app

USER ${PROXY_UID}:${PROXY_GID}
WORKDIR /app
EXPOSE 8080
ENTRYPOINT ["python", "-m", "perf_proxy"]

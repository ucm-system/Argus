# syntax=docker/dockerfile:1
# swe-bench-service PoC — 独立执行服务（唯一持有 K8s API 权限的组件）
FROM python:3.11-slim-bookworm

ARG PIP_INDEX_URL=https://pypi.org/simple
ARG SWEBENCH_ARCHIVE_URL=https://github.com/SWE-bench/SWE-bench/archive/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e.tar.gz
ARG SERVICE_UID=10001
ARG SERVICE_GID=10001

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HOME=/tmp \
    TZ=Asia/Shanghai \
    PYTHONPATH=/app:/opt/swebench

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd --gid "${SERVICE_GID}" swebench; \
    useradd --uid "${SERVICE_UID}" --gid "${SERVICE_GID}" --home-dir /tmp --no-create-home --shell /bin/bash swebench; \
    mkdir -p /app /opt/swebench /data /var/lib/swebench-service /tmp; \
    chown -R "${SERVICE_UID}:${SERVICE_GID}" /app /var/lib/swebench-service

COPY requirements.txt /tmp/requirements.txt
RUN set -eux; \
    python -m pip install --upgrade pip setuptools wheel --index-url "${PIP_INDEX_URL}"; \
    python -m pip install --index-url "${PIP_INDEX_URL}" -r /tmp/requirements.txt; \
    curl -fsSL "${SWEBENCH_ARCHIVE_URL}" -o /tmp/swebench.tar.gz; \
    tar -xzf /tmp/swebench.tar.gz -C /opt/swebench --strip-components=1; \
    rm -f /tmp/swebench.tar.gz /tmp/requirements.txt; \
    python -c "import psycopg2; from swebench.harness.utils import make_test_spec; from swebench.harness.grading import get_eval_report; from swebench.harness.infra_failure import classify_logs; print('swebench harness import ok')"

COPY swebench_service /app/swebench_service
RUN set -eux; \
    python -c "import ast, pathlib; [ast.parse(p.read_text(encoding='utf-8'), str(p)) for p in pathlib.Path('/app/swebench_service').glob('*.py')]"; \
    chown -R "${SERVICE_UID}:${SERVICE_GID}" /app

# SWE-bench Verified parquet (~6.3 MB) is embedded in the service image so the
# default deployment needs no dataset PVC/mount; SWEBENCH_DATASET_PATH can
# still point at a mounted replacement when an operator supplies one.
COPY data/swe-bench-verified.parquet /data/swe-bench-verified.parquet
RUN chmod 644 /data/swe-bench-verified.parquet

USER ${SERVICE_UID}:${SERVICE_GID}
WORKDIR /app
EXPOSE 8080 8081
ENTRYPOINT ["python", "-m", "swebench_service"]

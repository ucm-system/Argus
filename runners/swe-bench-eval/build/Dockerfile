# syntax=docker/dockerfile:1
# Argus Runner: swe-bench-eval — 薄 HTTP 客户端，仅 stdlib Python。
FROM python:3.11-slim-bookworm

ARG RUNNER_UID=10001
ARG RUNNER_GID=10001

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOME=/tmp \
    TZ=Asia/Shanghai

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates bash; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd --gid "${RUNNER_GID}" runner; \
    useradd --uid "${RUNNER_UID}" --gid "${RUNNER_GID}" --home-dir /tmp --no-create-home --shell /bin/bash runner; \
    mkdir -p /runner /workspace/input /workspace/output; \
    chown -R "${RUNNER_UID}:${RUNNER_GID}" /runner /workspace

COPY run.sh run_swe_bench_eval.py /runner/
RUN set -eux; \
    sed -i 's/\r$//' /runner/run.sh /runner/run_swe_bench_eval.py; \
    chmod +x /runner/run.sh /runner/run_swe_bench_eval.py; \
    python -c "import ast; [ast.parse(open(p, encoding='utf-8').read(), p) for p in ('/runner/run_swe_bench_eval.py',)]"; \
    test -x /runner/run.sh

USER ${RUNNER_UID}:${RUNNER_GID}
WORKDIR /tmp
ENTRYPOINT ["/runner/run.sh"]


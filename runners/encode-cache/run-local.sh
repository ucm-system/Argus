#!/bin/bash
# 本地便捷入口：只 run，不 build（镜像需先构建，命令见 README）。
#   IMAGE=ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0 ./run-local.sh
# 与平台同构（§5.10）：业务参数走输入文件，公共参数走 CLI/环境变量。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE="${IMAGE:-ghcr.io/ucm-system/argus-runner-encode-cache:0.4.0}"
OUT_DIR="${OUT_DIR:-${HERE}/../../.data/encode-cache-runner/local}"
URL="${URL:-http://host.docker.internal:8000/v1}"
MODEL="${MODEL:-Qwen2.5-VL-7B-Instruct}"
DATASET_BASE="${DATASET_BASE:-/mnt/private/dataset/evalscope}"
PARAMS="${PARAMS:-${HERE}/.local/params.jsonl}"
KEY="${ENDPOINT_API_KEY:-}"

mkdir -p "${OUT_DIR}"
OPTS=(--rm --add-host=host.docker.internal:host-gateway -e AG_TASK_ID=local
      -v "${OUT_DIR}:/workspace/output"
      -v "${DATASET_BASE}:/mnt/private/dataset/evalscope:ro")
[ -f "${PARAMS}" ] && OPTS+=(-v "${PARAMS}:/workspace/input/params.jsonl:ro")
[ -n "${KEY}" ] && OPTS+=(-e "ENDPOINT_API_KEY=${KEY}")
ARGS=(docker run "${OPTS[@]}" "${IMAGE}" /runner/run.sh
      --url="${URL}" --model_name="${MODEL}")

echo "镜像：${IMAGE}"
echo "产物：${OUT_DIR}"
"${ARGS[@]}"
echo
echo "结论：${OUT_DIR}/result.json"

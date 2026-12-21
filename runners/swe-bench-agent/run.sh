#!/usr/bin/env bash
# =============================================================================
# Argus Runner: swe-bench-agent — mini-swe-agent SWE-bench rollout + LLM API 性能观测
#
# 输入只走输入文件（--params-file > AG_PARAMS_FILE > /workspace/input/params.jsonl）；
# 公共参数走环境变量 AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH（§5.4.1）。
# 业务参数校验、mini-swe-agent 调用、结果/指标归一化在 run_swe_bench_agent.py。
# =============================================================================
set -uo pipefail

SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
RUNNER_DIR="${RUNNER_DIR:-$(cd "$(dirname "${SELF}")" && pwd)}"
PYTHON="${PYTHON:-python3}"
DRIVER="${RUNNER_DIR}/run_swe_bench_agent.py"

OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" "${OUT}/raw" 2>/dev/null || {
  echo "[swe-bench-agent] 无法创建产物目录 ${OUT}（平台要求 AG_OUTPUT_DIR 可写）" >&2
  exit 2
}
export AG_OUTPUT_DIR="${OUT}"
export TZ="${TZ:-Asia/Shanghai}"

if [ ! -r "${DRIVER}" ]; then
  echo "[swe-bench-agent] 驱动脚本缺失：${DRIVER}" >&2
  exit 2
fi
exec "${PYTHON}" "${DRIVER}" "$@"


#!/usr/bin/env bash
# =============================================================================
# Argus Runner: swe-bench-eval —— 调用独立 swe-bench-service 的薄客户端
#
# 契约：design/ARCHITECTURE.md §5.2/§5.3/§5.4/§5.8/§5.10
# 业务逻辑在 run_swe_bench_eval.py：解析 JSONL、提交/轮询/取消服务请求、写 result.json。
# 本脚本只收敛输出目录、输入三通道与解释器；收到信号由 Python 进程负责取消服务端评测。
# 退出码：0 成功；1 业务/服务失败；2 参数/输入错误。
# =============================================================================
set -uo pipefail

SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
RUNNER_DIR="${RUNNER_DIR:-$(cd "$(dirname "${SELF}")" && pwd)}"
PYTHON="${PYTHON:-python3}"
DRIVER="${RUNNER_DIR}/run_swe_bench_eval.py"

OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" "${OUT}/raw" 2>/dev/null || {
  echo "[swe-bench-eval] 无法创建产物目录 ${OUT}（平台要求 AG_OUTPUT_DIR 可写）" >&2
  exit 2
}
export AG_OUTPUT_DIR="${OUT}"
export TZ="${TZ:-Asia/Shanghai}"

if [ ! -r "${DRIVER}" ]; then
  echo "[swe-bench-eval] 驱动脚本缺失：${DRIVER}" >&2
  exit 2
fi
exec "${PYTHON}" "${DRIVER}" "$@"


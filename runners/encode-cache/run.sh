#!/usr/bin/env bash
# =============================================================================
# Argus Runner: encode-cache —— 多模态 encode cache 功能与加速测试
#
# 契约：ARCHITECTURE §5.2（entry）/§5.3（输入文件 + env + 产物）/§5.4.1（公共参数）/
#       §5.8（退出码）/§12.4（环境变量与凭据）/附录 A（result.json schema 2.0）
#
# 输入三通道：--params-file > $AG_PARAMS_FILE > /workspace/input/params.jsonl
# 公共参数：AG_SERVED_URL / AG_SERVED_MODEL_NAME（独立运行可用 --url / --model_name 覆盖）
# 凭据：ENDPOINT_API_KEY（可选，只经环境变量注入，不写 argv/日志/产物）
# 退出码：0 成功；1 业务失败；2 参数/输入/数据集预检错误。
# =============================================================================
set -uo pipefail

SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
RUNNER_DIR="${RUNNER_DIR:-$(cd "$(dirname "${SELF}")" && pwd)}"

PYTHON="${PYTHON:-python3}"
DRIVER="${RUNNER_DIR}/run_encode_cache.py"

OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" "${OUT}/raw" 2>/dev/null || {
  echo "[encode-cache] 无法创建产物目录 ${OUT}/logs（平台要求 AG_OUTPUT_DIR 可写）" >&2
  exit 2
}

# 与 runner.yaml.version 保持一致。
export AG_RUNNER_VERSION="${AG_RUNNER_VERSION:-0.4.0}"
export TZ="${TZ:-Asia/Shanghai}"
export AG_OUTPUT_DIR="${OUT}"

if [ ! -f "${DRIVER}" ]; then
  echo "[encode-cache] 驱动脚本缺失：${DRIVER}（镜像损坏或 RUNNER_DIR 指错）" >&2
  exit 2
fi

exec "${PYTHON}" "${DRIVER}" "$@"

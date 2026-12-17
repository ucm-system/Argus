#!/usr/bin/env bash
# =============================================================================
# Argus Runner: evalscope-acc —— EvalScope 精度评测（离线自包含）
#
# 契约：design/ARCHITECTURE.md §5.2（entry）/§5.3（输入与环境）/§5.4（参数校验）/
#       §5.8（退出码）/§5.9（结果归一化）/§5.10（独立运行）/§12.4（环境变量与凭据）
#
# 本脚本只负责平台契约面：产物目录、输入三通道、版本与解释器选择。
# 业务逻辑在 run_evalscope.py：参数/多记录 JSONL 校验、数据集体检、调用 evalscope、
# 解析 reports/*.json、生成 result.json / result.csv / result.html。
#
# 输入三通道优先级：--params-file > $AG_PARAMS_FILE > /workspace/input/params.jsonl
# 公共参数：AG_SERVED_URL / AG_SERVED_MODEL_NAME（独立运行可用 --url / --model_name 覆盖）
# 凭据：ENDPOINT_API_KEY（只经环境变量注入，不写进 argv；可选，无鉴权时用 EMPTY 占位）
#
# 退出码：0 成功；1 业务失败；2 参数/输入错误。
# =============================================================================
set -uo pipefail   # 不用 -e：任何一步失败也要让 Python 驱动写出失败结果

SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
RUNNER_DIR="${RUNNER_DIR:-$(cd "$(dirname "${SELF}")" && pwd)}"

PYTHON="${PYTHON:-python3}"
DRIVER="${RUNNER_DIR}/run_evalscope.py"

OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" 2>/dev/null || {
  echo "[evalscope-acc] 无法创建产物目录 ${OUT}/logs（平台要求 AG_OUTPUT_DIR 可写）" >&2
  exit 2
}

# 版本由镜像构建期注入（AG_RUNNER_VERSION），缺省值与 runner.yaml.version 保持一致。
export AG_RUNNER_VERSION="${AG_RUNNER_VERSION:-1.0.0}"
export TZ="${TZ:-Asia/Shanghai}"
export AG_OUTPUT_DIR="${OUT}"

if [ ! -f "${DRIVER}" ]; then
  echo "[evalscope-acc] 驱动脚本缺失：${DRIVER}（镜像损坏或 RUNNER_DIR 指错）" >&2
  exit 2
fi

exec "${PYTHON}" "${DRIVER}" "$@"

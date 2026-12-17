#!/bin/bash
# =============================================================================
# exist-deploy 回归测试（#369）
#
# 覆盖：/models 返回多个模型（2048 个，输出超过管道缓冲区）且 model_name 缺失/为空时，
#   runner 必须取首项、写 deploy-state.json（phase=ready）与 exports.env，并以 0 退出。
#   旧实现 `sed | head -n 1` 在 set -euo pipefail 下会因 SIGPIPE(141) 静默终止。
#   同时回归：显式 model_name 仍优先于 /models 首项。
#   另覆盖：读取首项失败时写 deploy-state.json 的 blocked/failure 状态并给出可读日志，
#   不再静默退出。
#
# 运行：bash runners/exist-deploy/tests/run_tests.sh
# 依赖：bash、curl、jq、python3（本地 stub，不依赖 Docker / 集群）。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/exist-deploy-tests.XXXXXX")"
PASS=0
FAIL=0
STUB_PID=""

cleanup() {
  if [ -n "${STUB_PID}" ]; then
    kill "${STUB_PID}" 2>/dev/null || true
    wait "${STUB_PID}" 2>/dev/null || true
  fi
  rm -rf "${WORK}" 2>/dev/null || true
}
trap cleanup EXIT

ok() { printf '  [PASS] %s\n' "$1"; PASS=$((PASS + 1)); }
bad() { printf '  [FAIL] %s\n' "$1"; FAIL=$((FAIL + 1)); }
check_eq() { # desc want got
  if [ "$3" = "$2" ]; then ok "$1"; else bad "$1（want=[$2] got=[$3]）"; fi
}
check_file() { # desc path
  if [ -s "$2" ]; then ok "$1"; else bad "$1（缺失或为空：$2）"; fi
}
check_contains() { # desc needle haystack
  case "$3" in *"$2"*) ok "$1" ;; *) bad "$1（未包含 [$2]，实际 [$3]）" ;; esac
}

for tool in curl jq python3; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "需要 ${tool}（本测试不自动走 docker）" >&2; exit 1; }
done
REAL_SED="$(command -v sed)"

# ---- 本地 stub：/v1/models 返回 2048 个模型（输出超过管道缓冲区）---------------
PORT_FILE="${WORK}/stub.port"
python3 "${HERE}/stub_models.py" --port-file "${PORT_FILE}" >"${WORK}/stub.log" 2>&1 &
STUB_PID=$!
PORT=""
for _ in $(seq 1 100); do
  if [ -s "${PORT_FILE}" ]; then
    PORT="$(tr -d '\r\n' < "${PORT_FILE}")"
    break
  fi
  kill -0 "${STUB_PID}" 2>/dev/null || break
  sleep 0.05
done
if [ -z "${PORT}" ]; then
  echo "stub /models 服务未启动：" >&2
  cat "${WORK}/stub.log" >&2 || true
  exit 1
fi
BASE_URL="http://127.0.0.1:${PORT}/v1"
FIRST_MODEL="stub-first-model"
models_requests() {
  curl -s --max-time 3 "${BASE_URL%/v1}/__requests" | jq -r '.models // -1' 2>/dev/null
}

# run_case NAME PARAMS_JSON [PATH] —— 隔离环境下运行 runner。
run_case() {
  local name="$1" params="$2" path_value="${3:-${PATH}}"
  local dir="${WORK}/${name}"
  mkdir -p "${dir}/out" "${dir}/input"
  local params_file="${dir}/input/params.jsonl"
  if [ -n "${params}" ]; then
    printf '%s\n' "${params}" > "${params_file}"
  fi
  local rc=0
  env -i \
    PATH="${path_value}" HOME="${HOME:-/tmp}" TZ=UTC \
    AG_OUTPUT_DIR="${dir}/out" \
    AG_PARAMS_FILE="${params_file}" \
    AG_ENDPOINT_URL="${BASE_URL}" \
    AG_ENDPOINT_MODEL="" \
    AG_MODEL_PATH="" \
    AG_DEPLOY_READY_TIMEOUT="5" \
    AG_DEPLOY_POLL_INTERVAL="1" \
    bash "${RUNNER_DIR}/run.sh" --params-file "${params_file}" \
    >"${dir}/runner.log" 2>&1 || rc=$?
  printf '%s\n' "${rc}" > "${dir}/exit-code"
}

# run_raw_case NAME PARAMS_CONTENT [PATH] —— 原样写入参数文件（支持多行、注释行、空文件）。
run_raw_case() {
  local name="$1" params="$2" path_value="${3:-${PATH}}"
  local dir="${WORK}/${name}"
  mkdir -p "${dir}/out" "${dir}/input"
  local params_file="${dir}/input/params.jsonl"
  printf '%s' "${params}" > "${params_file}"
  local rc=0
  env -i \
    PATH="${path_value}" HOME="${HOME:-/tmp}" TZ=UTC \
    AG_OUTPUT_DIR="${dir}/out" \
    AG_PARAMS_FILE="${params_file}" \
    AG_ENDPOINT_URL="${BASE_URL}" \
    AG_ENDPOINT_MODEL="" \
    AG_MODEL_PATH="" \
    AG_DEPLOY_READY_TIMEOUT="5" \
    AG_DEPLOY_POLL_INTERVAL="1" \
    bash "${RUNNER_DIR}/run.sh" --params-file "${params_file}" \
    >"${dir}/runner.log" 2>&1 || rc=$?
  printf '%s\n' "${rc}" > "${dir}/exit-code"
}

check_success() { # NAME EXPECTED_MODEL EXPECTED_LOG_NEEDLE
  local name="$1" expected="$2" log_needle="$3"
  local dir="${WORK}/${name}" out="${WORK}/${name}/out"
  local rc
  rc="$(cat "${dir}/exit-code")"
  check_eq "${name}: 退出码为 0" "0" "${rc}"
  if [ "${rc}" != "0" ]; then
    sed 's/^/    | /' "${dir}/runner.log" 2>/dev/null || true
  fi
  check_file "${name}: 写出 deploy-state.json" "${out}/deploy-state.json"
  check_file "${name}: 写出 exports.env" "${out}/exports.env"
  if [ -s "${out}/deploy-state.json" ]; then
    check_eq "${name}: phase=ready" "ready" \
      "$(jq -r '.phase // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: state 导出模型名" "${expected}" \
      "$(jq -r '.exports.AG_SERVED_MODEL_NAME // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: 无 failure" "null" \
      "$(jq -r '.failure' "${out}/deploy-state.json" 2>/dev/null)"
  fi
  if [ -s "${out}/exports.env" ]; then
    check_eq "${name}: exports.env 导出模型名" "${expected}" \
      "$(sed -n 's/^AG_SERVED_MODEL_NAME=//p' "${out}/exports.env" | tail -n 1)"
    check_eq "${name}: exports.env 导出地址" "${BASE_URL}" \
      "$(sed -n 's/^AG_SERVED_URL=//p' "${out}/exports.env" | tail -n 1)"
  fi
  if grep -Fq "${log_needle}" "${dir}/runner.log" 2>/dev/null; then
    ok "${name}: 日志记录预期分支（${log_needle}）"
  else
    bad "${name}: 日志缺少预期分支（${log_needle}）"
  fi
}

check_failure_state() { # NAME
  local name="$1"
  local dir="${WORK}/${name}" out="${WORK}/${name}/out"
  local rc
  rc="$(cat "${dir}/exit-code")"
  check_eq "${name}: 读取首项失败时退出码为 2" "2" "${rc}"
  check_file "${name}: 失败时写出 deploy-state.json" "${out}/deploy-state.json"
  if [ -s "${out}/deploy-state.json" ]; then
    check_eq "${name}: 失败 phase=blocked" "blocked" \
      "$(jq -r '.phase // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: 失败 code=DEPLOY_FAILED" "DEPLOY_FAILED" \
      "$(jq -r '.failure.code // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: 失败 reason=models_parse_failed" "models_parse_failed" \
      "$(jq -r '.failure.reason // empty' "${out}/deploy-state.json" 2>/dev/null)"
  fi
  if grep -Fq '读取 /models 首项失败' "${dir}/runner.log" 2>/dev/null; then
    ok "${name}: 日志给出可读失败原因"
  else
    bad "${name}: 日志缺少可读失败原因"
  fi
}

check_cardinality_rejected() { # NAME WANT_LINE
  local name="$1" want_line="${2:-}"
  local dir="${WORK}/${name}" out="${WORK}/${name}/out"
  local rc msg log_text
  rc="$(cat "${dir}/exit-code")"
  check_eq "${name}: 多条有效记录退出码为 2" "2" "${rc}"
  if [ "${rc}" != "2" ]; then sed 's/^/    | /' "${dir}/runner.log" 2>/dev/null || true; fi
  check_file "${name}: 拒绝时写出 deploy-state.json" "${out}/deploy-state.json"
  if [ -s "${out}/deploy-state.json" ]; then
    check_eq "${name}: 拒绝 phase=blocked" "blocked" \
      "$(jq -r '.phase // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: 失败 code=VALIDATION_ERROR" "VALIDATION_ERROR" \
      "$(jq -r '.failure.code // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_eq "${name}: 失败 reason=input_cardinality_single" "input_cardinality_single" \
      "$(jq -r '.failure.reason // empty' "${out}/deploy-state.json" 2>/dev/null)"
    msg="$(jq -r '.failure.message // empty' "${out}/deploy-state.json" 2>/dev/null)"
    check_contains "${name}: 失败信息带第二条记录行号" "第 ${want_line} 行" "${msg}"
    check_contains "${name}: 失败信息带仅接受单条记录" "仅接受单条记录" "${msg}"
    check_contains "${name}: 失败信息带 input_cardinality: single" "input_cardinality: single" "${msg}"
  fi
  if [ -e "${out}/exports.env" ]; then
    bad "${name}: 拒绝时不写 exports.env"
  else
    ok "${name}: 拒绝时不写 exports.env"
  fi
  log_text="$(cat "${dir}/runner.log" 2>/dev/null)"
  check_contains "${name}: 日志带第二条记录行号" "第 ${want_line} 行" "${log_text}"
  check_contains "${name}: 日志带 input_cardinality: single" "input_cardinality: single" "${log_text}"
}

echo "exist-deploy #369 回归测试（stub=${BASE_URL}，/models 返回 2048 个模型）"

# 缺省 model_name：参数只给 url，不写 model_name
run_case missing-model-name "{\"url\":\"${BASE_URL}\"}"
check_success missing-model-name "${FIRST_MODEL}" "取服务端 /models 首项"

# model_name 显式空串
run_case empty-model-name "{\"url\":\"${BASE_URL}\",\"model_name\":\"\"}"
check_success empty-model-name "${FIRST_MODEL}" "取服务端 /models 首项"

# 已填 model_name 仍优先使用，不受 /models 列表影响（既有行为回归）
run_case explicit-model-name "{\"url\":\"${BASE_URL}\",\"model_name\":\"pinned-model\"}"
check_success explicit-model-name "pinned-model" "已填 model_name=pinned-model，不校验 /models"

# 多条有效记录：第二条在空行/注释行之后 → 原文件第 4 行；拒绝且不发起 /models 探测
MULTI_CONTENT="$(printf '{"url":"%s"}\n\n# 第二条有效记录之前的注释\n{"url":"%s","model_name":"should-not-run"}\n' "${BASE_URL}" "${BASE_URL}")"
BEFORE="$(models_requests)"
run_raw_case two-effective-records "${MULTI_CONTENT}"
AFTER="$(models_requests)"
check_cardinality_rejected two-effective-records "4"
check_eq "two-effective-records: 未发起 /models 请求（计数不变）" "${BEFORE}" "${AFTER}"

# 相邻两行有效 JSON → 第二条是原文件第 2 行
TWO_LINES="$(printf '{"url":"%s"}\n{"url":"%s","model_name":"should-not-run"}\n' "${BASE_URL}" "${BASE_URL}")"
BEFORE="$(models_requests)"
run_raw_case adjacent-two-records "${TWO_LINES}"
AFTER="$(models_requests)"
check_cardinality_rejected adjacent-two-records "2"
check_eq "adjacent-two-records: 未发起 /models 请求（计数不变）" "${BEFORE}" "${AFTER}"

# 空白行与 # 注释行混合但只有一条有效记录 → 正常接入
COMMENTED_SINGLE="$(printf '\n# 前导注释\n   # 缩进注释\n{"url":"%s","model_name":"pinned-comment-model"}\n\n# 结尾注释\n' "${BASE_URL}")"
run_raw_case commented-single-record "${COMMENTED_SINGLE}"
check_success commented-single-record "pinned-comment-model" "已填 model_name=pinned-comment-model"

# 只有空白行与注释行 = 无有效记录，沿用空输入行为（url 来自 env）
COMMENTS_ONLY=$'\n# 仅注释\n   # 缩进注释\n\n'
run_raw_case comments-only "${COMMENTS_ONLY}"
check_success comments-only "${FIRST_MODEL}" "取服务端 /models 首项"

# 读取首项失败（模拟 sed -n 异常）：必须落 failure 状态并给可读日志，而不是静默退出
FAKEBIN="${WORK}/fakebin"
mkdir -p "${FAKEBIN}"
printf '%s\n' '#!/bin/bash' \
  'if [ "${1:-}" = "-n" ]; then echo "fake sed: 模拟读取首项失败" >&2; exit 1; fi' \
  "exec \"${REAL_SED}\" \"\$@\"" > "${FAKEBIN}/sed"
chmod +x "${FAKEBIN}/sed"
run_case first-model-read-failed "{\"url\":\"${BASE_URL}\"}" "${FAKEBIN}:${PATH}"
check_failure_state first-model-read-failed

echo "通过 ${PASS} 项，失败 ${FAIL} 项"
[ "${FAIL}" -eq 0 ]

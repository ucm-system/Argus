#!/bin/bash
# =============================================================================
# Argus Runner: sleep —— 定时等待（空跑）
#
# 什么都不做的 test Runner：按输入顺序睡满各组 duration_seconds 之和后直接成功。
# 不发请求、不碰服务端点、无集群副作用、无业务产物——唯一产物是平台契约要求的
# 最小 result.json（D-74：role=test 三选一产物至少其一非 0 字节；本 Runner 选
# result.json，metrics 为空数组）。用途见 ../README.md。
#
# 契约：design/impl/execution.md §5.3（输入三通道）、§5.8（退出码）、§5.10（独立运行）、
#       附录 A（result.json schema 2.0）、D-74（产物三选一）、D-67（placeholder 同格式）。
#
# 行为：
#   1. 读参数（JSONL，三通道：--params-file > $AG_PARAMS_FILE > /workspace/input/params.jsonl）：
#        每个非空行是一条独立记录（空白行与 # 注释行跳过，行号按原文件 1-based，组号从 1 开始）；
#        duration_seconds 可选；非负整数，缺省 0（= 立即成功）。未声明字段从严拒绝。
#      每条记录独立套缺省值、独立校验；所有记录先全部校验，任意一条非法即 exit 2，
#      不会先睡任何一组。没有任何有效记录（空输入 / 全为注释与空白）时按一条缺省记录处理。
#   2. 分片睡满（≤30s 一片，每片落一行心跳日志，长睡可见进度）；按记录顺序累计各组
#      duration_seconds 之和（各组时长也记入 result.json.workload.groups）；Task 级
#      timeout_seconds 到点平台会杀 Job（RUNNER_TIMEOUT），本 Runner 不另设上限。
#   3. 写 $AG_OUTPUT_DIR/result.json（status=succeeded、metrics=[]、workload 含总时长
#      与分组摘要），退出 0。
#
# 退出码（§5.8）：0 成功；2 参数/输入错误。无运行时重试（D-69）。
# =============================================================================
set -euo pipefail

VERSION="1.0.2"
OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" 2>/dev/null || { echo "无法创建输出目录 ${OUT}" >&2; exit 2; }

LOG="${OUT}/logs/sleep.log"
log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${LOG}" >&2; }

# 元信息（§5.3）：平台注入；独立运行缺省 local / 1 / 1
TASK_ID="${AG_TASK_ID:-local}"
ATTEMPT_NO="${AG_ATTEMPT:-1}"
RUNNER_SEQ="${AG_RUNNER_SEQ:-1}"
IMAGE_REF="${AG_RUNNER_IMAGE:-unknown}"

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
START="$(date +%s)"
TOTAL_DURATION="0"
GROUP_COUNT="0"
GROUPS_JSON='[]'
declare -a DURATIONS=()

command -v jq >/dev/null 2>&1 || { log "缺少 jq"; exit 2; }

num() { case "$1" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$(( 10#$1 ))" ;; esac; }

# --- result.json 写入与统一出口（先定义：输入解析阶段就可能调用）------------------
write_result() {   # $1=status  $2=error.code  $3=message
  local elapsed=$(( $(date +%s) - START ))
  local notes="sleep-only runner：无业务指标（D-74 最小 result.json）"
  if [ "$(num "${GROUP_COUNT}")" -gt 1 ]; then
    notes="${notes}；共 ${GROUP_COUNT} 组，按输入顺序累计等待 ${TOTAL_DURATION}s"
  fi
  jq -n --arg sv "2.0" --arg task "${TASK_ID}" \
     --argjson attempt "$(num "${ATTEMPT_NO}")" --argjson seq "$(num "${RUNNER_SEQ}")" \
     --arg ver "${VERSION}" --arg img "${IMAGE_REF}" --arg status "$1" \
     --arg started "${STARTED}" --arg finished "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
     --argjson dur "$(num "${TOTAL_DURATION}")" --argjson wait "${elapsed}" \
     --argjson gc "$(num "${GROUP_COUNT}")" --argjson groups "${GROUPS_JSON}" \
     --arg notes "${notes}" --arg code "$2" --arg msg "$3" \
     '{schema_version: $sv, task_id: $task, attempt_no: $attempt, runner_seq: $seq,
       runner: {name: "sleep", version: $ver, image_ref: $img},
       status: $status, started_at: $started, finished_at: $finished,
       duration_ms: ($wait * 1000),
       workload: {duration_seconds: $dur, group_count: $gc, groups: $groups},
       metrics: [],
       notes: $notes,
       error: (if $code == "" then null else {code: $code, message: $msg} end)}' \
     > "${OUT}/result.json" || return 1
}
finish() {         # $1=exit  $2=status  $3=code  $4=message
  log "结论：status=$2 ${4:-}"
  write_result "$2" "$3" "${4:-}" || { log "result.json 写入失败"; exit 2; }
  exit "$1"
}

# --- 输入三通道（§5.3）：--params-file > $AG_PARAMS_FILE > 缺省路径 ---------------
PARAMS_FILE="${AG_PARAMS_FILE:-/workspace/input/params.jsonl}"
if [ "${1:-}" = "--params-file" ] && [ -n "${2:-}" ]; then
  PARAMS_FILE="$2"
fi

case "${1:-}" in
  --help|-h)
    printf '用法: %s [--params-file <jsonl>]\n' "$0" >&2
    printf '输入文件（JSONL，每个非空行一条独立记录；空白行与 # 注释行跳过）字段:\n' >&2
    printf '  {"duration_seconds":60}\n' >&2
    exit 2 ;;
esac

# --- 参数解析与全量校验（§5.4）：每个非空行一条独立记录，逐条套缺省值/校验 --------
# 先解析并校验全部记录，再开始任何等待：后面的行不会覆盖前面的行，任意一行非法都
# 不会先睡已验证通过的组。
lineno=0
if [ -s "$PARAMS_FILE" ]; then
  while IFS= read -r line || [ -n "${line}" ]; do
    lineno=$(( lineno + 1 ))
    # 空白行与 # 注释行跳过（注释行前允许空白）；行号仍是原文件 1-based。
    if [[ "${line}" =~ ^[[:space:]]*$ ]]; then continue; fi
    if [[ "${line}" =~ ^[[:space:]]*\# ]]; then continue; fi

    # 组号按有效记录从 1 开始；当前非法行也占用它将要成为的组号，便于定位。
    group=$(( ${#DURATIONS[@]} + 1 ))

    if ! printf '%s' "${line}" | jq -e 'type == "object"' >/dev/null 2>&1; then
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）不是合法的 JSON 对象：${line:0:120}"
    fi

    unknown_json="$(printf '%s' "${line}" | jq -c 'keys_unsorted - ["duration_seconds"]')"
    if [ "${unknown_json}" != "[]" ]; then
      unknown="$(printf '%s' "${unknown_json}" | jq -r '.[0] | if . == "" then "(空字符串)" else . end')"
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）含未声明字段：${unknown}（本 Runner 只接受 duration_seconds）"
    fi

    # 每条记录独立套缺省 0；显式 0 必须保留（不能把 0 当空值丢掉）。
    # 先按 JSON 类型/整数性校验，再按十进制数字形状复核（1.0 / 1e2 这类浮点写法拒绝）。
    if ! value="$(printf '%s' "${line}" | jq -r '
        (if has("duration_seconds") and .duration_seconds != null then .duration_seconds else 0 end) as $v |
        if ($v | type) != "number" then "ERR:duration_seconds 必须是数字"
        elif $v < 0 or $v != ($v | floor) then "ERR:duration_seconds 必须是非负整数（秒）"
        else ($v | tostring) end
      ')"; then
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）无法解析：${line:0:120}"
    fi
    case "${value}" in
      "ERR:"*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：${value#ERR:}" ;;
      ''|*[!0-9]*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）duration_seconds 必须是非负整数（秒），得到：${value}（JSON 布尔/浮点/负数/字符串都拒绝）" ;;
    esac

    # 先只暂存；全部记录校验通过后才提交总时长/分组摘要（失败时 workload 为 0 组/0s）。
    DURATIONS+=("${value}")
  done < "$PARAMS_FILE"
fi

# 没有任何有效记录（空输入 / 全为空白与注释）时按一条缺省记录执行：duration_seconds=0。
# 这样独立运行与平台空参数文件的旧行为保持一致，也避免 group_count 与 total 的歧义。
if [ "${#DURATIONS[@]}" -eq 0 ]; then
  DURATIONS+=("0")
fi
GROUP_COUNT="${#DURATIONS[@]}"
idx=0
for d in "${DURATIONS[@]}"; do
  idx=$(( idx + 1 ))
  GROUPS_JSON="$(jq -cn --argjson acc "${GROUPS_JSON}" --argjson g "${idx}" --argjson d "${d}" \
    '$acc + [{group: $g, duration_seconds: $d}]')"
  TOTAL_DURATION=$(( TOTAL_DURATION + d ))
done

# --- 按记录顺序累计睡满（分片 ≤30s，长睡有心跳日志可辨伪挂死）--------------------
log "sleep v${VERSION}：task=${TASK_ID} attempt=${ATTEMPT_NO} seq=${RUNNER_SEQ}；共 ${GROUP_COUNT} 组，总时长 ${TOTAL_DURATION}s"
idx=0
while [ "${idx}" -lt "${GROUP_COUNT}" ]; do
  group=$(( idx + 1 ))
  group_duration="$(printf '%s' "${GROUPS_JSON}" | jq -r --argjson i "${idx}" '.[$i].duration_seconds')"
  log "第 ${group}/${GROUP_COUNT} 组：duration_seconds=${group_duration}"
  REMAINING="${group_duration}"
  while [ "$REMAINING" -gt 0 ]; do
    if [ "$REMAINING" -gt 30 ]; then SLICE=30; else SLICE="$REMAINING"; fi
    sleep "$SLICE"
    REMAINING=$(( REMAINING - SLICE ))
    if [ "$REMAINING" -gt 0 ]; then
      log "第 ${group}/${GROUP_COUNT} 组：已累计等待 $(( $(date +%s) - START ))s，本组剩余 ${REMAINING}s"
    fi
  done
  idx=$(( idx + 1 ))
done

# --- 收尾：最小 result.json（D-74），无任何业务产物 -------------------------------
finish 0 succeeded "" "睡满 ${TOTAL_DURATION}s（共 ${GROUP_COUNT} 组），未产出任何业务数据"

#!/bin/bash
# =============================================================================
# Argus Runner: endpoint-probe —— 服务就绪探测（Pre-Check）
#
# 契约：design/ARCHITECTURE.md §5.2（entry）、§5.3（输入文件 + env + 输出）、
#       §5.4.1（公共参数）、§5.11（Pre-Check 附加约束）、附录 A（result.json schema 2.0）
#
# 调用形态（§5.3）：业务输入只走输入文件；平台执行 entry 时 argv 恒空。
#   输入文件读取优先级：--params-file <path> > $AG_PARAMS_FILE > /workspace/input/params.jsonl
#   JSONL 解析：每个非空行是一条独立记录，空白行与 # 注释行跳过（行号原文件 1-based，
#   组号从 1 开始）。每条记录独立套缺省值并独立校验：
#     {"wait_timeout_seconds":600,"retry_interval_seconds":15,"max_tokens":1,"stream":true}
#   未声明字段从严拒绝。所有记录先全部校验通过，之后才会访问网络（包括 /models 推断模型名）。
#   没有任何有效记录（无输入文件 / 空文件 / 全为注释与空白）时按一条缺省记录执行。
#   公共参数走环境变量（§5.4.1）：AG_SERVED_URL / AG_SERVED_MODEL_NAME；URL、模型名与
#   ENDPOINT_API_KEY 凭据对全部组共用；模型名只在 /models 推断一次。
#
# 独立运行（§5.10）：公共参数可用 CLI（优先于环境变量），业务参数可用输入文件：
#   /runner/run.sh --params-file /tmp/params.jsonl \
#                  --url=http://10.0.0.10:8000/v1 --model_name=Qwen3-32B
#   两者都不给输入文件时业务参数取默认值；显式给的路径不存在则报错退出（码 2）。
#
# 运行元信息走环境变量：AG_TASK_ID / AG_ATTEMPT / AG_RUNNER_SEQ（缺省 local / 1 / 1，§5.10）
# 产物写到 /workspace/output（可用 AG_OUTPUT_DIR 覆盖）：
#   result.json（本 Runner 产物；产物契约三选一 D-74：result.json/html/csv 至少其一，本 Runner 选 result.json）、
#   logs/probe.log（日志每行带 [组 i/N] 前缀）、raw/group-<i>/last-response.txt（每组独立原始响应）、
#   raw/last-response.txt（兼容旧路径：最近一次请求的响应镜像）
#
# 判定（对齐 Jenkins E2E 的 probeCompletion）：
#   POST /v1/chat/completions，max_tokens=1、stream=true、temperature=0
#   - 2xx 且响应体出现 SSE 数据帧（data:）  -> 就绪
#   - 2xx 但无数据帧 / content 为空          -> 未就绪，继续等
#   - 401/403                                -> 立即失败（认证不会自愈）
#   - 其他状态码 / 连接失败                   -> 继续等，窗口用尽后失败
#
# 多组执行：按记录顺序逐组独立执行探测循环（每组有自己的等待窗口、间隔、max_tokens、stream
# 与重试次数，从该组开始时计时）。全部组就绪才整体 succeeded；任一组失败则整体 failed。
# 可重试失败（窗口用尽/不可达）之后继续执行其余组；出现不可重试失败（认证、请求参数错误、
# DNS/TLS 等）后不再发起后续组，后续组在 workload.groups 标 status=skipped 并在 notes 说明。
# 整体 error.code 取第一个不可重试失败组（若存在），否则取第一个失败组；error.message/detail
# 指明失败组，retryable 沿用该组的探活规则。退出码：0 全部就绪；1 未就绪/不可达/失败；2 参数或输入错误。
# =============================================================================
set -uo pipefail   # 不用 -e：探测失败也要把 result.json 写出来（本 Runner 的产物选择，D-74/§5.9）

VERSION="1.0.9"
OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" "${OUT}/raw" 2>/dev/null || { echo "无法创建 ${OUT}" >&2; exit 2; }

LOG="${OUT}/logs/probe.log"
LOG_PREFIX=""
log() { printf '[%s] %s%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${LOG_PREFIX}" "$*" | tee -a "${LOG}" >&2; }

# 元信息（§5.3）：平台注入；独立运行缺省 local / 1 / 1
TASK_ID="${AG_TASK_ID:-local}"
ATTEMPT_NO="${AG_ATTEMPT:-1}"
RUNNER_SEQ="${AG_RUNNER_SEQ:-1}"
IMAGE_REF="${AG_RUNNER_IMAGE:-unknown}"

# 公共参数 / 输出
MODEL_SOURCE=""
MODEL_NAME=""
URL=""
PARAMS_FILE=""
ERROR_GROUP=0
ERROR_LINE=0
ERROR_LAST_HTTP=0

# 输入记录：每条有效记录一行，配置数组与结果数组按下标一一对应。
declare -a G_LINE=()
declare -a G_WAIT=()
declare -a G_INTERVAL=()
declare -a G_MAX_TOKENS=()
declare -a G_STREAM=()
declare -a G_STATUS=()
declare -a G_ERROR_CODE=()
declare -a G_ERROR_MSG=()
declare -a G_ERROR_RETRYABLE=()
declare -a G_ATTEMPTS=()
declare -a G_WAIT_SECONDS=()
declare -a G_LAST_HTTP=()

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
START="$(date +%s)"

command -v jq >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 || { log "缺少 jq 或 curl"; exit 2; }

num() { case "$1" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$(( 10#$1 ))" ;; esac; }

# 把当前配置数组 + 结果数组拼成 workload.groups 的 JSON（下标 0-based，标签 group 1-based）。
# 结果数组未初始化（例如输入校验在构造结果前失败）时按 skipped / 全 0 展示。
build_groups_json() {
  local i=0 n="${#G_WAIT[@]}" json='[]'
  local group line wait interval mt stream status attempts waited http ecode emsg eretry retry_json
  while [ "$i" -lt "$n" ]; do
    group=$(( i + 1 ))
    line="${G_LINE[$i]:-0}"
    wait="${G_WAIT[$i]:-0}"
    interval="${G_INTERVAL[$i]:-0}"
    mt="${G_MAX_TOKENS[$i]:-0}"
    stream="${G_STREAM[$i]:-true}"
    status="${G_STATUS[$i]:-skipped}"
    attempts="${G_ATTEMPTS[$i]:-0}"
    waited="${G_WAIT_SECONDS[$i]:-0}"
    http="${G_LAST_HTTP[$i]:-0}"
    ecode="${G_ERROR_CODE[$i]:-}"
    emsg="${G_ERROR_MSG[$i]:-}"
    eretry="${G_ERROR_RETRYABLE[$i]:-false}"
    retry_json="false"; [ "${eretry}" = "true" ] && retry_json="true"
    json="$(jq -cn --argjson acc "${json}" --argjson group "${group}" --argjson line "${line}" \
      --argjson wait "${wait}" --argjson interval "${interval}" --argjson mt "${mt}" \
      --argjson stream "${stream}" --arg status "${status}" \
      --argjson attempts "${attempts}" --argjson waited "${waited}" --argjson http "${http}" \
      --arg ecode "${ecode}" --arg emsg "${emsg}" --argjson retry "${retry_json}" \
      '$acc + [{group: $group, line: $line,
                wait_timeout_seconds: $wait, retry_interval_seconds: $interval,
                max_tokens: $mt, stream: $stream, status: $status,
                precheck_attempts: $attempts, precheck_wait_seconds: $waited,
                precheck_last_http_status: $http,
                error: (if $ecode == "" then null else {code: $ecode, message: $emsg, retryable: $retry} end)}]')" || return 1
    i=$(( i + 1 ))
  done
  printf '%s' "${json}"
}

# --- result.json 写入与统一出口（先定义：输入解析阶段就可能调用）------------------
# 指标按组聚合：每组三项，labels.group 始终存在（单组也是 1）。同名指标的 statistic 不同，
# group 维度保证 (name, statistic, labels) 唯一（同组内三项同名指标各一条）。
write_result() {   # $1=status  $2=error.code  $3=message  $4=retryable(true/false)
  local waited=$(( $(date +%s) - START ))
  local groups gc retry_json
  groups="$(build_groups_json)" || return 1
  gc="${#G_WAIT[@]}"
  retry_json="false"; [ "${4:-false}" = "true" ] && retry_json="true"
  jq -n --arg sv "2.0" --arg task "${TASK_ID}" \
     --argjson attempt "$(num "${ATTEMPT_NO}")" --argjson seq "$(num "${RUNNER_SEQ}")" \
     --arg ver "${VERSION}" --arg img "${IMAGE_REF}" --arg status "$1" \
     --arg started "${STARTED}" --arg finished "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
     --arg url "${URL}" --arg model "${MODEL_NAME}" --arg msrc "${MODEL_SOURCE:-}" \
     --argjson groups "${groups}" --argjson gc "${gc}" \
     --argjson errgroup "$(num "${ERROR_GROUP:-0}")" \
     --argjson errline "$(num "${ERROR_LINE:-0}")" \
     --argjson http "$(num "${ERROR_LAST_HTTP:-0}")" \
     --arg code "$2" --arg msg "$3" --argjson retry "${retry_json}" \
     --argjson waited "${waited}" '
     def nums($st): [$groups[] | select(.status == $st) | (.group | tostring)] | join(",");
     {
       schema_version: $sv, task_id: $task, attempt_no: $attempt, runner_seq: $seq,
       runner: {name: "endpoint-probe", version: $ver, image_ref: $img},
       status: $status, started_at: $started, finished_at: $finished,
       duration_ms: ($waited * 1000),
       workload: (
         if $gc > 1 then
           {base_url: $url, model_name: $model, model_source: $msrc,
            max_tokens: $groups[0].max_tokens, stream: $groups[0].stream,
            group_count: $gc, groups: $groups}
         elif $gc == 1 then
           {base_url: $url, model_name: $model, model_source: $msrc,
            max_tokens: $groups[0].max_tokens, stream: $groups[0].stream}
         else
           {base_url: $url, model_name: $model, model_source: $msrc}
         end
       ),
       metrics: [
         $groups[] as $g |
         {name: "precheck_attempts",         value: $g.precheck_attempts,         unit: "count", statistic: "count", labels: {group: $g.group}},
         {name: "precheck_wait_seconds",     value: $g.precheck_wait_seconds,     unit: "s",     statistic: "max",   labels: {group: $g.group}},
         {name: "precheck_last_http_status", value: $g.precheck_last_http_status, unit: "code",  statistic: "max",   labels: {group: $g.group}}
       ],
       notes: (
         if $code == "VALIDATION_ERROR" then
           "输入校验失败，未执行任何探活探测。"
         elif ($groups | map(select(.status == "failed")) | length) > 0 then
           "成功组：[" + nums("succeeded") + "]；失败组：[" + nums("failed") + "]；跳过组：[" + nums("skipped") + "]。"
         elif ($groups | length) == 0 then
           "没有可执行的探活记录。"
         else
           "全部 " + ($groups | length | tostring) + " 组探活就绪。"
         end
       ),
       error: (
         if $code == "" then null else
           {code: $code, message: $msg,
            detail: (
              {last_http_status: $http} +
              (if $errgroup > 0 then {group: $errgroup, line: $errline} else {} end) +
              (if ($gc > 1) and (($groups | map(select(.status == "failed")) | length) > 0)
               then {failed_groups: [$groups[] | select(.status == "failed") | .group]}
               else {} end)
            ),
            retryable: $retry}
         end
       )
     }' \
     > "${OUT}/result.json" || return 1
}
finish() {         # $1=exit  $2=status  $3=code  $4=message  $5=retryable
  log "结论：status=$2 ${4}"
  write_result "$2" "$3" "$4" "${5:-false}" || { log "result.json 写入失败"; exit 2; }
  exit "$1"
}

# --- 输入与公共参数 -------------------------------------------------------------
# URL / MODEL_NAME：CLI（独立运行，§5.10）优先，回落 AG_SERVED_URL / AG_SERVED_MODEL_NAME（§5.4.1）。
# 业务参数只来自输入文件（JSONL）；url / model_name 不是业务参数，不进文件。
URL=""
MODEL_NAME=""
MODEL_SOURCE=""
UNKNOWN_ARGS=()

while [ $# -gt 0 ]; do
  arg="$1"; shift
  case "${arg}" in
    --params-file)   [ $# -ge 1 ] && { PARAMS_FILE="$1"; shift; } || { echo "--params-file 缺少路径" >&2; exit 2; } ;;
    --params-file=*) PARAMS_FILE="${arg#*=}" ;;
    --url)           [ $# -ge 1 ] && { URL="$1"; shift; } || { echo "--url 缺少值" >&2; exit 2; } ;;
    --url=*)         URL="${arg#*=}" ;;
    --model_name)    [ $# -ge 1 ] && { MODEL_NAME="$1"; shift; } || { echo "--model_name 缺少值" >&2; exit 2; } ;;
    --model_name=*)  MODEL_NAME="${arg#*=}" ;;
    --help|-h)
      printf '用法: %s [--params-file <jsonl>] [--url=<base URL>] [--model_name=<name>]\n' "$0" >&2
      printf '输入文件（JSONL，每个非空行一条独立记录；空白行与 # 注释行跳过）字段:\n' >&2
      printf '  {"wait_timeout_seconds":600,"retry_interval_seconds":15,"max_tokens":1,"stream":true}\n' >&2
      printf 'url 示例: --url=http://10.0.0.10:8000/v1 （不带 /v1 会自动补）\n' >&2
      exit 2 ;;
    --model_path|--) : ;;   # 公共参数保留字：平台可能注入（§5.4.1）；本 Runner 用不到，容忍
    *)       # 不是本 Runner 认识的参数：记下来，稍后统一报错
      UNKNOWN_ARGS+=("${arg}") ;;
  esac
done

# 公共参数回落（§5.4.1）：CLI 未给时读平台注入的环境变量
[ -n "${URL}" ] || URL="${AG_SERVED_URL:-}"
[ -n "${MODEL_NAME}" ] || MODEL_NAME="${AG_SERVED_MODEL_NAME:-}"

# 解析一个输入文件：每个非空非注释行独立套缺省值、独立校验，再追加到配置数组。
# 只做本地解析与校验，不访问网络；任何非法记录都立即 finish 2（此时尚未 sleep/探测）。
parse_params_file() {
  local file="$1" lineno=0 line group unknown_json unknown vals
  local r_wait r_interval r_max r_stream
  [ -r "${file}" ] || { finish 2 failed VALIDATION_ERROR "输入文件不存在或不可读：${file}"; }
  while IFS= read -r line || [ -n "${line}" ]; do
    lineno=$(( lineno + 1 ))
    # 空白行与 # 注释行跳过（注释行前允许空白）；行号仍按原文件 1-based 计。
    if [[ "${line}" =~ ^[[:space:]]*$ ]]; then continue; fi
    if [[ "${line}" =~ ^[[:space:]]*\# ]]; then continue; fi

    # 组号按有效记录从 1 开始；非法行占用它将要成为的组号。
    group=$(( ${#G_WAIT[@]} + 1 ))

    if ! printf '%s' "${line}" | jq -e 'type == "object"' >/dev/null 2>&1; then
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）不是合法的 JSON 对象：${line:0:120}"
    fi

    unknown_json="$(printf '%s' "${line}" | jq -c 'keys_unsorted - ["wait_timeout_seconds", "retry_interval_seconds", "max_tokens", "stream"]')"
    if [ "${unknown_json}" != "[]" ]; then
      unknown="$(printf '%s' "${unknown_json}" | jq -r '.[0] | if . == "" then "(空字符串)" else . end')"
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）含未声明字段：${unknown}（本 Runner 只接受 wait_timeout_seconds / retry_interval_seconds / max_tokens / stream）"
    fi

    # 每条记录独立套缺省值（不沿用上一行）。不能用 `.x // empty`：jq 的 `//` 会把
    # false 当空值，{"stream": false} 会被静默丢掉。类型 + 范围一起校验：
    #   wait_timeout_seconds 非负整数；retry_interval_seconds / max_tokens 正整数；stream 布尔。
    if ! vals="$(printf '%s' "${line}" | jq -r '
        def val($k; $d): if (has($k) and .[$k] != null) then .[$k] else $d end;
        (val("wait_timeout_seconds"; 600)) as $wait |
        (val("retry_interval_seconds"; 15)) as $interval |
        (val("max_tokens"; 1)) as $max_tokens |
        (val("stream"; true)) as $stream |
        [
          (if ($wait | type) != "number" then "wait_timeout_seconds 必须是数字（得到 \($wait | tojson)）"
           elif ($wait < 0) or ($wait != ($wait | floor)) then "wait_timeout_seconds 必须是非负整数（得到 \($wait | tojson)）"
           else empty end),
          (if ($interval | type) != "number" then "retry_interval_seconds 必须是数字（得到 \($interval | tojson)）"
           elif ($interval < 1) or ($interval != ($interval | floor)) then "retry_interval_seconds 必须是 >= 1 的整数（得到 \($interval | tojson)）"
           else empty end),
          (if ($max_tokens | type) != "number" then "max_tokens 必须是数字（得到 \($max_tokens | tojson)）"
           elif ($max_tokens < 1) or ($max_tokens != ($max_tokens | floor)) then "max_tokens 必须是 >= 1 的整数（得到 \($max_tokens | tojson)）"
           else empty end),
          (if ($stream | type) != "boolean" then "stream 只能是 true 或 false（得到 \($stream | tojson)）"
           else empty end)
        ] as $errs |
        if ($errs | length) > 0 then "ERR\t" + ($errs | join("；"))
        else [ $wait, $interval, $max_tokens, ($stream | tostring) ] | @tsv
        end
      ' 2>/dev/null)"; then
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）无法解析：${line:0:120}"
    fi
    case "${vals}" in
      ERR$'\t'*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：${vals#ERR$'\t'}" ;;
    esac
    if ! IFS=$'\t' read -r r_wait r_interval r_max r_stream <<< "${vals}"; then
      finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）无法解析：${line:0:120}"
    fi
    case "${r_wait}" in ''|*[!0-9]*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：wait_timeout_seconds 必须是非负整数" ;; esac
    case "${r_interval}" in ''|*[!0-9]*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：retry_interval_seconds 必须是 >= 1 的整数" ;; esac
    case "${r_max}" in ''|*[!0-9]*) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：max_tokens 必须是 >= 1 的整数" ;; esac
    case "${r_stream}" in true|false) ;; *) finish 2 failed VALIDATION_ERROR "输入第 ${lineno} 行（第 ${group} 组）：stream 只能是 true 或 false" ;; esac

    G_LINE+=("${lineno}")
    G_WAIT+=("${r_wait}")
    G_INTERVAL+=("${r_interval}")
    G_MAX_TOKENS+=("${r_max}")
    G_STREAM+=("${r_stream}")
  done < "${file}"
}

if [ -n "${PARAMS_FILE}" ]; then
  parse_params_file "${PARAMS_FILE}"           # 显式指定：必须存在且合法
elif [ -n "${AG_PARAMS_FILE:-}" ]; then
  parse_params_file "${AG_PARAMS_FILE}"        # 平台注入（§5.3）
elif [ -f /workspace/input/params.jsonl ]; then
  parse_params_file /workspace/input/params.jsonl   # 约定路径
#else 无输入文件：下方按一条缺省记录处理（独立运行场景，§5.10）
fi

# 没有任何有效记录（无输入文件 / 空文件 / 全为注释与空白）时，按一条缺省记录执行：
# 与旧版空输入直接探测一次的行为一致，也避免没有任何探测就 succeeded。
if [ "${#G_WAIT[@]}" -eq 0 ]; then
  G_LINE+=(1)
  G_WAIT+=(600)
  G_INTERVAL+=(15)
  G_MAX_TOKENS+=(1)
  G_STREAM+=("true")
fi

GROUP_COUNT="${#G_WAIT[@]}"
# 结果数组初始化：尚未执行的组默认 skipped / 全 0；探测开始后写真实结果。
for (( i = 0; i < GROUP_COUNT; i++ )); do
  G_STATUS[$i]="skipped"
  G_ERROR_CODE[$i]=""
  G_ERROR_MSG[$i]=""
  G_ERROR_RETRYABLE[$i]=""
  G_ATTEMPTS[$i]=0
  G_WAIT_SECONDS[$i]=0
  G_LAST_HTTP[$i]=0
done

# --- 参数校验（平台已做类型 + required 校验（§5.4），这里做范围/枚举等语义复核）----
# 至此全部输入记录都已本地校验通过；下面的参数检查与 /models 推断是首次网络访问。
if [ "${#UNKNOWN_ARGS[@]}" -gt 0 ]; then
  finish 2 failed VALIDATION_ERROR "无法识别的参数：${UNKNOWN_ARGS[*]}（只接受 --params-file / --url / --model_name）"
fi
[ -n "${URL}" ] || finish 2 failed VALIDATION_ERROR "缺少被测服务地址（--url 或环境变量 AG_SERVED_URL）"

# --- url 归一化：业界统一的 OpenAI 兼容 base URL --------------------------------
# url = http://host:port/v1；不带 /v1 会自动补，末尾斜杠会被去掉。
# 探活路径由 url 推导（/chat/completions、/models），不单独暴露 path 参数。
case "${URL}" in
  "")      ;;
  *://*)   URL="${URL%/}" ;;
  *)       URL="http://${URL%/}" ;;
esac
if [ -n "${URL}" ]; then
  case "${URL}" in
    */v1) : ;;
    *)    URL="${URL}/v1"; log "url 未带 /v1，已按 OpenAI 兼容约定补全为 ${URL}" ;;
  esac
fi
CHAT_URL="${URL}/chat/completions"
MODELS_URL="${URL}/models"

# 凭据与 curl 公共参数先就绪，下面的 model 推断也要用；凭据对所有组共用。
CURL_BASE=(-sS --noproxy '*' --connect-timeout 10 --max-time 300)
AUTH=()
if [ -n "${ENDPOINT_API_KEY:-}" ]; then
  AUTH=(-H "Authorization: Bearer ${ENDPOINT_API_KEY}")
fi

# --- model_name 可省：省略时从 /v1/models 取第一个可用模型（只推断一次，全组共用）---
# 场景：平台拿不到模型名，但服务已部署。探活只需要"能出字"，用哪个模型并不重要。
# 代价：服务多模型时可能选中的不是你想要的，所以必须把选中的模型写进日志与结果。
MODEL_SOURCE="arg"
if [ -z "${MODEL_NAME}" ]; then
  MODELS_RAW="$(curl -sS --noproxy '*' --connect-timeout 5 --max-time 10 \
                 ${AUTH[@]+"${AUTH[@]}"} -w '\n%{http_code}' "${MODELS_URL}" 2>/dev/null || true)"
  MODELS_CODE="$(printf '%s' "${MODELS_RAW}" | tail -n1 | tr -dc '0-9')"
  MODELS_BODY="$(printf '%s' "${MODELS_RAW}" | sed '$d')"
  case "${MODELS_CODE:-000}" in
    2*) MODEL_NAME="$(printf '%s' "${MODELS_BODY}" | jq -r '(.data[0].id) // (.models[0].id) // (.data[0]) // empty' 2>/dev/null || true)" ;;
    *)  MODEL_NAME="" ;;
  esac
  if [ -z "${MODEL_NAME}" ]; then
    finish 2 failed VALIDATION_ERROR "缺少模型名（--model_name 或 AG_SERVED_MODEL_NAME），且无法从 ${MODELS_URL} 推断（HTTP ${MODELS_CODE:-000}，响应：$(printf '%s' "${MODELS_BODY}" | head -c 160 | tr '\n\r' '  ')）"
  fi
  MODEL_SOURCE="models_list"
  log "未提供模型名，从 ${MODELS_URL} 自动选用：${MODEL_NAME}"
fi

log "探活 ${CHAT_URL} model_name=${MODEL_NAME}（source=${MODEL_SOURCE:-arg}）共 ${GROUP_COUNT} 组"

# 写入单组探测结果：idx status code msg retryable attempts waited http
record_result() {
  local idx="$1"
  G_STATUS[$idx]="$2"
  G_ERROR_CODE[$idx]="${3:-}"
  G_ERROR_MSG[$idx]="${4:-}"
  G_ERROR_RETRYABLE[$idx]="${5:-}"
  G_ATTEMPTS[$idx]="${6:-0}"
  G_WAIT_SECONDS[$idx]="${7:-0}"
  G_LAST_HTTP[$idx]="${8:-0}"
}

# --- 单组探测循环（每组独立的 wait/interval/max_tokens/stream、计时与重试次数）--------
# 使用该组自己的配置；成功/失败只写入该组结果，不直接退出整个 Runner。
probe_group() {
  local idx="$1" group=$(( $1 + 1 ))
  local wait="${G_WAIT[$idx]}" interval="${G_INTERVAL[$idx]}"
  local mt="${G_MAX_TOKENS[$idx]}" stream="${G_STREAM[$idx]}"
  local attempts=0 last_http="0" last_msg="" code rc nonretry payload
  local started_epoch deadline left sleep_for waited ecode
  local body_dir="${OUT}/raw/group-${group}"
  local body="${body_dir}/last-response.txt"
  local curl_err="${body_dir}/last-curl-error.txt"

  mkdir -p "${body_dir}" 2>/dev/null || true
  # 每组独立从本组开始时计时；等待窗口与重试次数不跨组累计。
  started_epoch="$(date +%s)"
  deadline=$(( started_epoch + wait ))

  while : ; do
    attempts=$(( attempts + 1 ))
    if [ "${stream}" = "true" ]; then
      payload="$(jq -nc --arg m "${MODEL_NAME}" --argjson mt "${mt}" \
        '{model:$m, messages:[{role:"user",content:"hello"}], max_tokens:$mt, temperature:0, stream:true}')"
    else
      payload="$(jq -nc --arg m "${MODEL_NAME}" --argjson mt "${mt}" \
        '{model:$m, messages:[{role:"user",content:"hello"}], max_tokens:$mt, temperature:0}')"
    fi

    code="$(curl "${CURL_BASE[@]}" ${AUTH[@]+"${AUTH[@]}"} -o "${body}" -w '%{http_code}' \
            -X POST -H 'Content-Type: application/json' --data-binary "${payload}" \
            "${CHAT_URL}" 2>"${curl_err}")"
    rc=$?
    case "${code}" in ''|*[!0-9]*) code="000" ;; esac
    last_http="${code}"
    # 兼容旧路径：raw/last-response.txt 始终是最近一次请求的响应；分组副本在 raw/group-<i>/。
    cp "${body}" "${OUT}/raw/last-response.txt" 2>/dev/null || true
    cp "${curl_err}" "${OUT}/raw/last-curl-error.txt" 2>/dev/null || true

    nonretry=0
    if [ "${rc}" -ne 0 ]; then
      last_msg="连接失败（curl exit=${rc}）：$(head -c 200 "${curl_err}" 2>/dev/null | tr '\n\r' '  ')"
      # DNS 解析失败、TLS 握手/证书错误属环境或配置问题，重试不会自愈
      case "${rc}" in 6|35|51|58|59|60|77) nonretry=1 ;; esac
    elif [ "${code}" -ge 200 ] && [ "${code}" -le 299 ]; then
      if [ "${stream}" = "true" ]; then
        if grep -q 'data:' "${body}" 2>/dev/null; then
          last_msg="HTTP ${code}，收到 SSE 数据帧，服务可出 token"
          log "第 ${attempts} 次探测：${last_msg}"
          record_result "$idx" succeeded "" "" "" "$attempts" "$(( $(date +%s) - started_epoch ))" "$(num "${code}")"
          return 0
        fi
        last_msg="HTTP ${code} 但无 SSE 数据帧"
      else
        if [ -n "$(jq -r '.choices[0].message.content // empty' "${body}" 2>/dev/null)" ]; then
          last_msg="HTTP ${code}，content 非空，服务可出 token"
          log "第 ${attempts} 次探测：${last_msg}"
          record_result "$idx" succeeded "" "" "" "$attempts" "$(( $(date +%s) - started_epoch ))" "$(num "${code}")"
          return 0
        fi
        last_msg="HTTP ${code} 但 content 为空"
      fi
      # 2xx 却带 error 对象：网关把错误包成了 200，属于配置问题，等下去不会变
      if grep -qi '"error"' "${body}" 2>/dev/null; then
        nonretry=1
        last_msg="HTTP ${code} 但响应是错误对象：$(head -c 200 "${body}" 2>/dev/null | tr '\n\r' '  ')"
      fi
    else
      last_msg="HTTP ${code}：$(head -c 200 "${body}" 2>/dev/null | tr '\n\r' '  ')"
      case "${code}" in
        401|403) last_msg="HTTP ${code}：认证失败（检查 ENDPOINT_API_KEY）" ;;
      esac
      # 4xx 客户端类错误：请求本身不对，重试不会自愈
      # 404 除外——PD 分离下 model server 注册需要时间，属"尚未就绪"
      case "${code}" in 400|405|406|413|415|422|501) nonretry=1 ;; esac
      case "${code}" in 401|403) nonretry=1 ;; esac
    fi

    log "第 ${attempts} 次探测：未就绪 —— ${last_msg}"

    # Fail Fast（§1 原则）：请求或环境本身有问题时立刻结束该组，不再等待。
    if [ "${nonretry}" -eq 1 ]; then
      log "判定为不可重试错误，立即结束本组，不再等待"
      waited=$(( $(date +%s) - started_epoch ))
      case "$(num "${code}")" in
        0) ecode="ENDPOINT_UNREACHABLE" ;;
        *) ecode="PRECHECK_FAILED" ;;
      esac
      record_result "$idx" failed "${ecode}" "不可重试：${last_msg}" false "$attempts" "$waited" "$(num "${code}")"
      return 1
    fi

    left=$(( deadline - $(date +%s) ))
    [ "${left}" -le 0 ] && break
    sleep_for="${interval}"; [ "${sleep_for}" -gt "${left}" ] && sleep_for="${left}"
    [ "${sleep_for}" -lt 1 ] && sleep_for=1
    sleep "${sleep_for}"
  done

  # 窗口用尽：服务一直没就绪，但错误本身可重试（可能只是加载慢）
  waited=$(( $(date +%s) - started_epoch ))
  case "$(num "${last_http}")" in
    0)
      ecode="ENDPOINT_UNREACHABLE"
      record_result "$idx" failed "${ecode}" "${wait}s 内始终无法连接：${last_msg}" true "$attempts" "$waited" "0"
      ;;
    *)
      ecode="PRECHECK_FAILED"
      record_result "$idx" failed "${ecode}" "${wait}s 内未就绪：${last_msg}" true "$attempts" "$waited" "$(num "${last_http}")"
      ;;
  esac
  return 1
}

# --- 按记录顺序逐组执行；可重试失败继续其余组，不可重试失败后后续组标 skipped ---------
STOP=0
for (( i = 0; i < GROUP_COUNT; i++ )); do
  group=$(( i + 1 ))
  LOG_PREFIX="[组 ${group}/${GROUP_COUNT}] "
  if [ "${STOP}" -eq 1 ]; then
    G_STATUS[$i]="skipped"
    log "跳过：前面存在不可重试失败，本组未执行"
    continue
  fi
  log "开始探活：wait_timeout_seconds=${G_WAIT[$i]} retry_interval_seconds=${G_INTERVAL[$i]} max_tokens=${G_MAX_TOKENS[$i]} stream=${G_STREAM[$i]}"
  probe_group "${i}"
  if [ "${G_STATUS[$i]}" = "failed" ] && [ "${G_ERROR_RETRYABLE[$i]}" = "false" ]; then
    STOP=1
  fi
done

# --- 汇总：全部组就绪才 succeeded；否则取第一个不可重试失败组（没有则第一个失败组）----
FAIL_IDX=-1
NONRETRY_IDX=-1
for (( i = 0; i < GROUP_COUNT; i++ )); do
  if [ "${G_STATUS[$i]}" = "failed" ]; then
    [ "${FAIL_IDX}" -lt 0 ] && FAIL_IDX=$i
    if [ "${G_ERROR_RETRYABLE[$i]}" = "false" ] && [ "${NONRETRY_IDX}" -lt 0 ]; then
      NONRETRY_IDX=$i
    fi
  fi
done

LOG_PREFIX=""
if [ "${FAIL_IDX}" -lt 0 ]; then
  finish 0 succeeded "" "全部 ${GROUP_COUNT} 组探活就绪" false
fi

SEL_IDX="${FAIL_IDX}"
[ "${NONRETRY_IDX}" -ge 0 ] && SEL_IDX="${NONRETRY_IDX}"
ERROR_GROUP=$(( SEL_IDX + 1 ))
ERROR_LINE="${G_LINE[$SEL_IDX]}"
ERROR_LAST_HTTP="${G_LAST_HTTP[$SEL_IDX]}"
FAIL_MSG="第 ${ERROR_GROUP} 组（输入第 ${ERROR_LINE} 行）失败：${G_ERROR_MSG[$SEL_IDX]}"
finish 1 failed "${G_ERROR_CODE[$SEL_IDX]}" "${FAIL_MSG}" "${G_ERROR_RETRYABLE[$SEL_IDX]}"

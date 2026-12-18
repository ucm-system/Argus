#!/bin/bash
# =============================================================================
# Argus 内置 Runner: service-deploy —— 服务部署（role: deploy，仅内置）
#
# 契约：design/ARCHITECTURE.md §5.2/§5.3/§5.8（entry、调用契约、退出码）、§9.1（内置
#       deploy/clean 行为契约）、§5.12（导出契约）、附录 C；
#       design/impl/execution.md §9.2/§9.3（Genet 事实基线与行为契约，D-44/D-45/D-46/D-47）；
#       server/internal/deploystate/deploystate.go（deploy-state.json 的解析 schema，
#       本 Runner 写出的字段必须能被 deploystate.Parse 通过）。
#
# 行为序列（execution §9.3）：
#   1. 读部署描述（三通道：--params-file > $AG_PARAMS_FILE > /workspace/input/params.yaml，
#      §5.3）；语义原样透传 Genet（values），只解析少量展示/路由字段（package_type、
#      template_path、model、model_path），不修改、不校验业务语义；
#   2. releaseName = "arg-" + sha256("${AG_TASK_ID}:${AG_ATTEMPT}")[:12]（D-44，确定性；
#      与 server/internal/domain.ReleaseName 同式，同 Task 同 attempt 恒等）；
#   3. 幂等拉起：GET /api/open/helm/releases/{name}
#        200          → 恢复场景，直接进入轮询；
#        404          → POST /api/open/helm/uc-packages/{stack|pd}/releases
#                       body = {releaseName, noWait:true, values:<params.yaml 原文>}
#                       （values/templatePath/templateId 不能全空，参数预检期拦截 → 退出 2）；
#        POST 202     → 进入轮询；
#        POST 400/409 → GET 复核当幂等成功（文案含 already has protected metadata 视为已存在；
#                       复核仍 404 → 请求被真拒，DEPLOY_FAILED）；
#        POST 401 / 凭据类 403 → 认证失败 genet_auth_failed，退出码 2；
#        POST 其它 403（策略/资源/配额等，如 fullPool policy 无可用节点）→ 业务拒绝
#          DEPLOY_FAILED/genet_rejected，保留 Genet 原文并提示检查队列/节点/策略，退出码 1；
#        POST 5xx/超时→ **不断定"未创建"**（Genet 202 后台异步 apply），进入轮询。
#   4. 轮询（单飞）：前 AG_DEPLOY_POLL_FAST_WINDOW 秒每 AG_DEPLOY_POLL_FAST_INTERVAL 秒，
#      之后指数退避至上限 AG_DEPLOY_POLL_SLOW_INTERVAL 秒；单请求 connect 5s / 总 10s；
#      每轮把状态**原子写** $AG_OUTPUT_DIR/deploy-state.json（mktemp + mv，temp+rename）；
#      队列观测低频查询（每 5 轮一次，best-effort）：全局水位 GET /api/open/queue +
#      任务级队列项 GET /api/open/queue/services（按 releaseName + namespace 匹配）。
#      新接口的 queuePosition/queueStatus/blockReason 等写进 deploy-state.queue；
#      旧 Genet 无该接口或调用失败时降级为只有全局水位（position 仍为 null，不判失败）；
#      GET 404 在宽限窗（AG_DEPLOY_POLL_NOTFOUND_GRACE，缺省 180s）内 → phase=accepted；
#      5xx / 连接失败 / 超时 → 瞬态，**不得断定失败**，窗口内继续轮询。
#   5. 就绪（两根轴，D-45）：genet_status=deployed 且 callInfo.endpoint.status=ready
#      且 endpoint.url 非空 → 写 exports.env（三/四件套：模型路径解析不到时不导出空的
#      AG_MODEL_PATH，issue #306C）+ deploy-state phase=ready，退出 0。
#      （ready 只代表地址可解析，可用性由 pre_check runner 判定。）
#   5b. 排队完成后的就绪等待上限（issue #394）：任务级队列项实际观测到 running/completed 时
#      记录 queue_done_at（RFC3339 UTC，单调保留）；此后若服务仍未就绪超过
#      AG_DEPLOY_POST_QUEUE_TIMEOUT（秒，缺省 3600；0/off 关闭）→ phase=blocked，
#      DEPLOY_BLOCKED(reason_code=post_queue_not_ready)，退出 1；仅提前结束部署等待阶段，
#      已就绪后的测试/清理不受影响。旧 Genet 无任务级队列信息时绝不启动该计时（不误杀排队）。
#   6. 失败：release status ∈ {failed,superseded,uninstalling,uninstalled}（D-47 折叠为
#      phase=blocked，平台五值没有 deploy failed 子态）或 endpoint.status=blocked
#        → failure{code:DEPLOY_BLOCKED, reason, message=Genet 原文}，退出 1；
#      Genet 调不通 / 5xx / 超窗（AG_DEPLOY_TIMEOUT，缺省 259200s）
#        → 超窗/blocked：failure{code:DEPLOY_BLOCKED, reason:timeout|blocked}；Genet 调用被拒/认证失败：failure{code:DEPLOY_FAILED, reason:...}，退出 1（认证失败退出 2）；
#      参数/凭据类错误 → 退出码 2（§5.8：输入/环境错误在任何执行动作前退出）。
#
# deploy-state.json 字段（与 deploystate.Parse 对齐）：release_name / namespace /
# genet_status / endpoint_status / phase(五值) / reason / waited_seconds /
# label_selector / values_digest(前向兼容扩展，Parse 放行未知字段) / pods[] /
# queue{phase,pending,inqueue,running,position,status,name,pool_type,waiting_seconds,
# total_queued,block_reason,pod_group_name,conditions[],observed_at,source} / exports / identity(审计，
# issue #310：task/attempt/runner/submitted_by/user_label) / model_path + model_path_source
# + served_model_name(只读展示字段，issue #315B：任何 phase 都写) / queue_done_at(可选，issue #394
# 观测到排完队的时刻) / failure。
#
# 日志只到 stdout 与 logs/deploy.log；凭据（GENET_API_KEY）绝不打印（§12.4 / K-5）。
# 退出码：0 就绪；1 部署未就绪 / Genet 调用失败；2 参数或输入错误。
# =============================================================================
set -euo pipefail

VERSION="1.0.24"
RUNNER_NAME="genet-deploy"
OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" "${OUT}/raw" 2>/dev/null || { echo "无法创建输出目录 ${OUT}" >&2; exit 2; }

LOG="${OUT}/logs/deploy.log"
DIAG_LOG="${OUT}/raw/diagnostics.log"
START="$(date +%s)"
log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${LOG}"; }
# diag —— 诊断日志：接口路径、字段名、原始响应、设计/issue 编号、releaseName 等内部细节。
# 默认只落 raw/diagnostics.log（不混入用户日志）；AG_DEPLOY_DEBUG=1 时同步到 stderr。
diag() {
  local line; line="$(printf '[%s] %s' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*")"
  printf '%s\n' "$line" >> "${DIAG_LOG}" 2>/dev/null || true
  case "${AG_DEPLOY_DEBUG:-}" in 1|true|TRUE|yes|on) printf '[诊断] %s\n' "${line}" >&2 ;; esac
}
elapsed() { local d=$(( $(date +%s) - START )); [ "${d}" -lt 0 ] && d=0; printf '%s' "${d}"; }
fmt_duration() {
  local s="${1:-0}"
  if [ "${s}" -lt 60 ]; then printf '%s 秒' "${s}"
  elif [ "${s}" -lt 3600 ]; then printf '%s 分 %s 秒' "$(( s / 60 ))" "$(( s % 60 ))"
  else printf '%s 小时 %s 分' "$(( s / 3600 ))" "$(( (s % 3600) / 60 ))"
  fi
}

# values 预检（issue #244/#303/#306）：恒为 warn-only。预检是启发式，误杀比漏报贵，更
# 不允许无输出的静默退出（#306A：1.0.11 的启发式回退路径曾被函数尾部 && 链 + set -e 打成
# 静默 exit 1）——values 合法性问题交给 Genet/就绪判据暴露（endpoint pending 节流告警 +
# 超窗收尾）。兼容：旧版本 AG_DEPLOY_PRECHECK 的设置从 1.0.12 起忽略并告警一次。
case "${AG_DEPLOY_PRECHECK:-}" in
  '') : ;;
  *) log "提示：AG_DEPLOY_PRECHECK 已废弃，当前版本的配置预检只提示、不拦截，该设置会被忽略。"
     diag "AG_DEPLOY_PRECHECK=${AG_DEPLOY_PRECHECK} ignored since 1.0.12 (warn-only precheck, issue #306)" ;;
esac

# 凭据不出现在任何日志/exports（§12.4）：API_KEY 只进 Authorization 头。
command -v curl >/dev/null 2>&1 || { log "运行环境缺少必要的下载工具 curl，无法执行部署。"; exit 2; }
command -v jq >/dev/null 2>&1   || { log "运行环境缺少必要的配置处理工具 jq，无法执行部署。"; exit 2; }
command -v sha256sum >/dev/null 2>&1 || { log "运行环境缺少必要的校验工具 sha256sum，无法执行部署。"; exit 2; }

# --- 退出与状态写入（先定义：参数预检阶段就会用到）------------------------------
STATE_FILE="${OUT}/deploy-state.json"
RELEASE_NAME=""     # 在下方派生
LABEL_SELECTOR=""   # 派生后置值
NAMESPACE=""        # 来自 Genet 返回（API Key 绑定的 ns），不自行推导（R7）
GENET_STATUS=""     # helm release.status 原值
ENDPOINT_STATUS=""  # callInfo.endpoint.status 原值
PODS_JSON="[]"      # PodRef[]
EP_MSG=""           # callInfo.endpoint.message；GET 持续失败时尚未 parse_release 也可能被超时提示引用
PODS_HINT=""        # 用户可读的未就绪原因摘要（只用于日志，不写 deploy-state schema）
QUEUE_JSON="null"   # QueueWatermark | null
EXPORTS_JSON="null" # ready 时的四件套副本 | null
VALUES_DIGEST=""
QUEUE_DONE_AT=""      # issue #394：观测到任务级队列 running/completed 的时刻（epoch 秒，单调保留）
QUEUE_DONE_AT_ISO=""  # 同一时刻的 RFC3339 UTC，写入 deploy-state.queue_done_at
POST_QUEUE_WARN_STAGE=0  # 渐进告警已报到的阶段（1/6、1/2、11/12）

num() { case "${1:-}" in ''|*[!0-9]*) printf '0' ;; *) printf '%s' "$(( 10#$1 ))" ;; esac; }

FAIL_REASON_CODE=""  # 机器可读的细分原因（新增，前向兼容；旧 reason 保留）
FAIL_NEXT_ACTION=""  # 给提交者的下一步建议（中文可读）

# write_state PHASE REASON FCODE FREASON FMSG [REASON_CODE] [NEXT_ACTION]
# 原子写 deploy-state.json（temp+rename）。FCODE 空 = 无 failure（exports/queue 等 See 全局变量）。
# 写失败不中断主流程：坏文件平台按"下轮重读"处理（execution §9.5）。
write_state() {
  local phase="$1" reason="$2" fcode="${3:-}" freason="${4:-}" fmsg="${5:-}" rcode="${6:-}" nextact="${7:-}"
  local waited; waited="$(num "$(( $(date +%s) - START ))")"
  local tmp; tmp="$(mktemp "${STATE_FILE}.XXXXXX" 2>/dev/null)" || return 0
  # MSYS2_ARG_CONV_EXCL='*'：model_path 是路径形态的值（/models/...），Git Bash 会把
  # jq.exe 的这类 argv 转成 Windows 路径（实测 /models/X → D:/Software/Git/models/X）。
  # 仅此调用关闭转换；其余 jq 调用的 argv 不含路径形态值。Linux 下该变量无意义。
  if MSYS2_ARG_CONV_EXCL='*' jq -n \
      --arg rn "$RELEASE_NAME" --arg ns "$NAMESPACE" \
      --arg gs "$GENET_STATUS" --arg es "$ENDPOINT_STATUS" \
      --arg ph "$phase" --arg reason "$reason" \
      --arg ls "$LABEL_SELECTOR" --arg vd "$VALUES_DIGEST" \
      --argjson waited "$waited" \
      --argjson pods "$PODS_JSON" --argjson queue "$QUEUE_JSON" \
      --argjson exports "$EXPORTS_JSON" --argjson identity "${IDENTITY_JSON:-null}" \
      --arg mp "$(printf '%s' "${MODEL_PATH:-}" | tr -d '\r\n')" \
      --arg mps "${MODEL_PATH_SOURCE:-}" \
      --arg smn "$(printf '%s' "${SERVED_NAME:-}" | tr -d '\r\n')" \
      --arg qda "${QUEUE_DONE_AT_ISO:-}" \
      --arg fc "$fcode" --arg fr "$freason" --arg fm "$fmsg" \
      --arg rc "$rcode" --arg na "$nextact" \
      '{release_name:$rn, namespace:$ns, genet_status:$gs, endpoint_status:$es,
        phase:$ph, reason:$reason, waited_seconds:$waited, label_selector:$ls,
        values_digest:$vd, pods:$pods, queue:$queue, exports:$exports,
        identity:$identity,
        model_path:$mp, model_path_source:$mps, served_model_name:$smn,
        failure:(if $fc == "" then null else
          ({code:$fc, reason:$fr, message:$fm}
           + (if $rc != "" then {reason_code:$rc} else {} end)
           + (if $na != "" then {next_action:$na} else {} end)) end)}
        + (if $qda != "" then {queue_done_at:$qda} else {} end)' \
      > "$tmp" 2>>"${LOG}" && mv -f "$tmp" "$STATE_FILE"; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null || true
  log "提示：部署进度暂存失败，平台可能暂时看不到最新状态；流程会继续并在下一轮自动重试。"
  diag "WARN deploy-state.json write failed: ${STATE_FILE}"
  return 0
}

# finish EXIT PHASE REASON FCODE FREASON FMSG [REASON_CODE] [NEXT_ACTION]
# 统一出口：写终态 + 退出码表达结果（§5.8）。用户日志只给可读结论与下一步。
finish() {
  local rc="$1" phase="$2" reason="$3" fcode="${4:-}" freason="${5:-}" fmsg="${6:-}" rcode="${7:-}" nextact="${8:-}"
  local waited; waited="$(fmt_duration "$(elapsed)")"
  if [ "${rc}" = "0" ]; then
    log "部署流程结束：成功（已等待 ${waited}）。"
  elif [ -n "${fmsg}" ]; then
    log "部署失败：${fmsg}（已等待 ${waited}）。${nextact:+建议：${nextact}}"
  else
    log "部署失败：${reason}（已等待 ${waited}）。"
  fi
  diag "finish exit=${rc} phase=${phase} state_reason=${reason} failure.code=${fcode} failure.reason=${freason} reason_code=${rcode} waited_seconds=$(elapsed)"
  write_state "$phase" "$reason" "${fcode}" "${freason}" "${fmsg}" "${rcode}" "${nextact}"
  exit "$rc"
}

# --- 环境变量与参数预检（任何执行动作前完成，§5.8）------------------------------
env_int() { # $1=变量名 $2=缺省值：可选调优项，非法值告警后回落缺省（容忍，不致命）
  local name="$1" def="$2" v="${!1:-}"
  case "$v" in
    '') printf '%s' "$def" ;;
    *[!0-9]*) log "提示：环境变量 ${name}=${v} 不是非负整数，已改用默认值 ${def}。"; printf '%s' "$def" ;;
    *) printf '%s' "$v" ;;
  esac
}

GENET_BASE="${AG_GENET_BASE_URL:-}"
API_KEY="${GENET_API_KEY:-}"
[ -n "${GENET_BASE}" ] || finish 2 blocked "缺少 Genet 服务地址配置，无法发起部署。" \
  DEPLOY_FAILED invalid_input "未配置 Genet 服务地址，无法发起部署。" "missing_genet_base_url" \
  "请联系平台管理员检查 Genet 接入配置（AG_GENET_BASE_URL）后重试。"
[ -n "${API_KEY}" ]    || finish 2 blocked "缺少 Genet 访问凭据，无法发起部署。" \
  DEPLOY_FAILED invalid_input "未配置 Genet 访问凭据，无法发起部署。" "missing_genet_api_key" \
  "请联系平台管理员检查任务密钥配置（GENET_API_KEY）后重试。"

WINDOW="$(env_int AG_DEPLOY_TIMEOUT 259200)"
FAST_INTERVAL="$(env_int AG_DEPLOY_POLL_FAST_INTERVAL 2)"
FAST_WINDOW="$(env_int AG_DEPLOY_POLL_FAST_WINDOW 30)"
SLOW_INTERVAL="$(env_int AG_DEPLOY_POLL_SLOW_INTERVAL 15)"
GRACE="$(env_int AG_DEPLOY_POLL_NOTFOUND_GRACE 180)"
PROGRESS_INTERVAL="$(env_int AG_DEPLOY_PROGRESS_INTERVAL 30)"
[ "${PROGRESS_INTERVAL}" -ge 1 ] || PROGRESS_INTERVAL=1
[ "${FAST_INTERVAL}" -ge 1 ] || FAST_INTERVAL=1
[ "${SLOW_INTERVAL}" -ge "${FAST_INTERVAL}" ] || SLOW_INTERVAL="${FAST_INTERVAL}"

# issue #394：排队完成后的服务就绪等待上限（秒）。0 / off / false / no 关闭。
POST_QUEUE_TIMEOUT_RAW="${AG_DEPLOY_POST_QUEUE_TIMEOUT:-3600}"
case "${POST_QUEUE_TIMEOUT_RAW}" in
  ''|0|off|OFF|Off|false|FALSE|False|no|NO|No|disabled|DISABLED)
    POST_QUEUE_TIMEOUT=0 ;;
  *[!0-9]*)
    log "提示：环境变量 AG_DEPLOY_POST_QUEUE_TIMEOUT=${POST_QUEUE_TIMEOUT_RAW} 不是非负整数或 off，已改用默认值 3600。"
    POST_QUEUE_TIMEOUT=3600 ;;
  *)
    POST_QUEUE_TIMEOUT="$((10#${POST_QUEUE_TIMEOUT_RAW}))" ;;
esac

# 元信息（§5.3）：平台注入；独立运行缺省 local / 1 / 1
TASK_ID="${AG_TASK_ID:-local}"
ATTEMPT="${AG_ATTEMPT:-1}"

# releaseName（D-44）：**平台权威值优先**（AG_DEPLOY_RELEASE_NAME，0.14.1 起注入、
# 冻结自 tasks.deploy——issue #334：杜绝「平台冻结值 ≠ runner 自算值」的重试漂移；
# 恢复 GET / 重试 POST 都按这个名找 release）。缺失（独立/老平台）才自算：
# `arg-<hash12>`[ + `-<片段>`]——片段 = AG_TASK_USER_SLUG（邮箱前缀，issue #334）优先，
# 回落工号 AG_TASK_USER_LABEL（issue #310：userName 合法进 podName——Genet 由 release
# 派生工作负载名，Pod 名前缀自带提交者）；K8s/Genet 名字只认 [a-z0-9-]，压字符集并截 16
# （总长 ≤33，稳在 ^[a-z][a-z0-9-]{0,52}$ 内）。本地/外接（无注入）→ 无片段旧格式。
RELEASE_NAME="${AG_DEPLOY_RELEASE_NAME:-}"
if [ -z "${RELEASE_NAME}" ]; then
  RELEASE_NAME="arg-$(printf '%s' "${TASK_ID}:${ATTEMPT}" | sha256sum | cut -c1-12)"
  USER_FRAG="${AG_TASK_USER_SLUG:-}"
  if [ -z "${USER_FRAG}" ] && [ -n "${AG_TASK_SUBMITTED_BY:-}" ] && [ -n "${AG_TASK_USER_LABEL:-}" ]; then
    USER_FRAG="$(printf '%s' "${AG_TASK_USER_LABEL:-}" | tr '._' '--' | sed -E 's/^[-]+//; s/[-]+$//')"
    if [ -n "${USER_FRAG}" ]; then
      USER_FRAG="$(printf '%s' "${USER_FRAG}" | cut -c1-16 | sed -E 's/[-]+$//')"
    fi
  fi
  if [ -n "${USER_FRAG}" ]; then
    RELEASE_NAME="${RELEASE_NAME}-${USER_FRAG}"
  fi
fi
LABEL_SELECTOR="helm-release-name=${RELEASE_NAME}"

# issue #394：runner 重启/恢复时从已有 deploy-state 恢复计时锚点，保证单调性（旧快照无该字段则忽略）。
# 只在开启该上限时恢复；用 jq 的 fromdateiso8601 解析，避免依赖 busybox date -d。
if [ "${POST_QUEUE_TIMEOUT}" -gt 0 ] && [ -r "${STATE_FILE}" ]; then
  _prev_qda="$(jq -r --arg rn "${RELEASE_NAME}" '
    if ((.release_name // "") == $rn) or ((.release_name // "") == "")
    then (.queue_done_at // "") else "" end' "${STATE_FILE}" 2>/dev/null || true)"
  if [ -n "${_prev_qda}" ]; then
    _prev_done_epoch="$(jq -rn --arg t "${_prev_qda}" '$t | try fromdateiso8601 catch empty' 2>/dev/null || true)"
    if [ -n "${_prev_done_epoch}" ]; then
      QUEUE_DONE_AT="${_prev_done_epoch}"
      QUEUE_DONE_AT_ISO="${_prev_qda}"
      diag "post-queue ready timer restored queue_done_at=${QUEUE_DONE_AT_ISO} releaseName=${RELEASE_NAME}"
    fi
  fi
fi

# 身份块（issue #310 审计）：Pod 名前缀 = release_name（arg-<hash>），OOM/异常 Pod 反查
# 任务与提交者靠它——映射随 deploy-state.json 落盘（NFS 持久），不再依赖「用户自己报」。
# AG_TASK_SUBMITTED_BY 是提交者原文（user:u1234567），AG_TASK_USER_LABEL 是平台脱敏后的
# K8s label value（':' 不合法、63 上限）；独立运行（无平台注入）回落 unknown。
IDENTITY_JSON="$(jq -cn --arg tid "${TASK_ID}" --arg att "$(num "${ATTEMPT}")" \
  --arg sb "${AG_TASK_SUBMITTED_BY:-}" --arg ul "${AG_TASK_USER_LABEL:-unknown}" \
  '{task_id:$tid, attempt:($att|tonumber), runner:"genet-deploy", user_label:$ul}
   + (if $sb == "" then {} else {submitted_by:$sb} end)')"

# 输入文件三通道（§5.3）；部署描述是本 Runner 的必要业务输入 → 三通道皆无 = 退出 2。
PARAMS_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --params-file)   [ $# -ge 2 ] || { log "--params-file 缺少路径"; exit 2; }
                     PARAMS_FILE="$2"; shift 2 ;;
    --params-file=*) PARAMS_FILE="${1#*=}"; shift ;;
    --help|-h) printf '用法: %s [--params-file <params.yaml>]\n（平台内 entry argv 恒空，§5.3）\n' "$0"; exit 0 ;;
    *) log "无法识别的参数：$1（只接受 --params-file）"; exit 2 ;;
  esac
done
[ -n "${PARAMS_FILE}" ] || PARAMS_FILE="${AG_PARAMS_FILE:-}"
[ -n "${PARAMS_FILE}" ] || { [ -f /workspace/input/params.yaml ] && PARAMS_FILE=/workspace/input/params.yaml; }
[ -n "${PARAMS_FILE}" ] || finish 2 blocked "未找到部署配置（params.yaml），无法开始部署。" \
  DEPLOY_FAILED invalid_input "未找到部署配置（params.yaml），无法开始部署。" "missing_deploy_spec" \
  "请为部署步骤提供部署配置后重新提交任务。"
[ -r "${PARAMS_FILE}" ] || finish 2 blocked "部署配置不可读：${PARAMS_FILE}" \
  DEPLOY_FAILED invalid_input "部署配置不可读：${PARAMS_FILE}" "unreadable_deploy_spec" \
  "请检查部署配置是否存在且可读后重新提交任务。"

# values 体量约束（R11）：≤100KB，超限在参数预检期拒绝（不动 Genet）。
BYTES="$(wc -c < "${PARAMS_FILE}" | tr -d '[:space:]')"
[ "$(num "${BYTES}")" -le 102400 ] || finish 2 blocked "部署配置超过 100KB 限制（当前 ${BYTES} 字节）。" \
  DEPLOY_FAILED invalid_input "部署配置超过 100KB 限制（当前 ${BYTES} 字节）。" "deploy_spec_too_large" \
  "请精简部署配置后重新提交任务。"

# 空描述拦截（Genet 实测：values/templatePath/templateId 全空 → 400，§9.2）：
# 参数预检期发现全空 → 退出码 2，不发请求（execution §9.2）。
TEMPLATE_PATH="$(sed -n -E 's/^template_path[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\1/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
if [ -z "${TEMPLATE_PATH}" ]; then
  TEMPLATE_PATH="$(sed -n -E 's/^templatePath[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\1/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
fi
# 内容行 = 非空白、非纯注释行（逐行判定；不能先 tr——会把整份文件并成一行、
# 让"文件以注释开头"被误判为空）。
NONWS="$(grep -cvE '^[[:space:]]*(#|$)' "${PARAMS_FILE}" || true)"
if [ "$(num "${NONWS}")" -eq 0 ] && [ -z "${TEMPLATE_PATH}" ]; then
  finish 2 blocked "部署配置为空：values 与 templatePath 不能同时为空。" \
    DEPLOY_FAILED invalid_input "部署配置为空：values 与 templatePath 不能同时为空。" "empty_deploy_spec" \
    "请填写部署配置后重新提交任务。"
fi

# 展示/路由字段（只读，不透传语义改动；解析失败不致命）：
PACKAGE_TYPE="$(sed -n -E 's/^package_type[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\1/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
case "${PACKAGE_TYPE}" in
  '') PACKAGE_TYPE="stack" ;;   # D-53：本地/CI 一律 stack
  stack|pd) : ;;
  *) finish 2 blocked "部署配置中的 package_type 只能是 stack 或 pd，当前为 ${PACKAGE_TYPE}。" \
       DEPLOY_FAILED invalid_input "部署配置中的 package_type 只能是 stack 或 pd，当前为 ${PACKAGE_TYPE}。" "invalid_package_type" \
       "请修改部署配置后重新提交任务。" ;;
esac

# --- values 预检（issue #244 / #303 / #306：POST 之前提示「endpoint 永远不会 ready」的配置）----
# Genet 的就绪判据是 genet_status=deployed 且 callInfo.endpoint.status=ready（D-45），
# endpoint 由 Genet 从 <release>-api Service 推导——values 不声明 service.role / HTTP
# 端口时该 Service 根本不会生成，表现为「Pod 全 Ready、release deployed、endpoint
# 永远 pending」，一路空转到 AG_DEPLOY_TIMEOUT（缺省 72h，现场空转 75 分钟）。
#
# 预检是启发式，恒为 warn-only（#306B：预检没有拦截权，block/finish 路径已删除）——
# 误杀比漏报贵，且绝不允许无输出的静默退出（#306A：1.0.11 的启发式回退路径曾被函数尾部
# && 链 + set -e 打成静默 exit 1）。函数显式 return 0 收尾、调用点 || true 双保险；告警
# 里的条件判断全部走 if 条件上下文，不依赖 && 链的返回值。
# precheck_warn MSG —— 恒为告警继续（#306B：预检没有拦截权）。values 问题由 Genet 侧
# 暴露：endpoint pending 节流告警（classify_release）与超窗收尾兜底。顶层定义，
# values_precheck 与 values_resource_precheck 共用。
# precheck_warn USER_MSG [DIAG_MSG] —— 用户日志只给可读配置建议；内部判据/编号进诊断日志。
precheck_warn() {
  log "配置提示：$1"
  diag "precheck WARN: ${2:-$1}"
}

values_precheck() {
  local f="$1" ptype="$2" vc="${3:-}"

  # 精确路径：vc 由调用方传入（顶层只跑一次 values-check，两处消费——本函数消费
  # service/roles 事实，model_path 链消费 .model_path）。行级启发式有确定性的误放行
  # 路径——service 块里嵌套的 annotations.role、脚本体（块标量）里的 role: 字样都会被
  # 误当「已声明 service.role」。解析不了的结构（ok=false）回退下方启发式，不会误杀。
  if [ -n "${vc}" ]; then
    if [ -n "${vc}" ] && printf '%s' "${vc}" | jq -e '(.ok == true)' >/dev/null 2>&1; then
      local svc_present roles_present
      svc_present="$(jq -r '.service_present' <<<"${vc}")"
      roles_present="$(jq -r '.roles_present' <<<"${vc}")"
      # 自相矛盾：正常 stack values 至少能解析出 service 或 roles 之一；两者都缺说明
      # 解析器在某个不支持的结构处提前收工了（1.0.10 的静默截断）。按解析失败回退启发式。
      if [ "${ptype}" = "stack" ] && [ "${svc_present}" != "true" ] && [ "${roles_present}" != "true" ]; then
        diag "WARN values-check inconsistent (neither service nor roles found); falling back to line heuristic (issue #303)"
      else
        if [ "${ptype}" = "stack" ]; then
          if [ "${svc_present}" != "true" ] || [ -z "$(jq -r '.service_role' <<<"${vc}")" ]; then
            precheck_warn "values 未声明 service.role，Genet 可能不会生成服务端点，部署会一直等待直到超时。请在 values 中补充 service: {role: <角色名>, type: ClusterIP, port: <端口>}。" \
              "values missing service.role: Genet will not create <release>-api Service; callInfo.endpoint never ready (D-45, issue #244/#303)"
          fi
        fi
        if [ "${roles_present}" = "true" ] && [ "$(jq -r '.any_role_ports' <<<"${vc}")" != "true" ]; then
          precheck_warn "values 的角色未声明任何 HTTP 端口（http.ports），Genet 无法生成可访问的服务端点，部署会一直等待直到超时。请给角色补充 http.ports，并确认 service.role 指向该角色。" \
            "roles declare no ports/http.ports: no HTTP Service, endpoint never ready (issue #244)"
        fi
        if [ "$(jq -r '.max_pods_per_instance' <<<"${vc}")" -gt 1 ]; then
          precheck_warn "podsPerInstance > 1 时多个实例共用同一 HTTP 端口，可能因端口冲突调度失败；建议降低实例数或为每实例使用独立端口。" \
            "podsPerInstance > 1 shares http.ports; Genet webhook forces hostNetwork=true -> port conflict (issue #244)"
        fi
        if [ "$(jq -r '.has_engine_like_role' <<<"${vc}")" = "true" ] && [ "$(jq -r '.pod_defaults_accelerator_declared' <<<"${vc}")" != "true" ] \
           && [ "$(jq -r '.any_role_accelerator_declared' <<<"${vc}")" != "true" ]; then
          precheck_warn "values 未声明加速卡资源 huawei.com/Ascend910，engine/prefill/decode 角色默认按 8 卡申请；请确认符合预期。" \
            "values behind huawei.com/Ascend910: engine/prefill/decode inherit 8 cards via podDefaults.resources (issue #244)"
        fi
        return 0
      fi
    else
      diag "WARN values-check parse failed ($(jq -r '.reason // "unknown"' <<<"${vc}" 2>/dev/null)); falling back to line heuristic (issue #244)"
    fi
  fi

  if [ "${ptype}" = "stack" ]; then
    declared="$(awk '
      /^[[:space:]]*#/ { next }
      /^service:[[:space:]]*$/ { inblk = 1; next }              # 裸键 = 块映射，扫块内 role
      /^service:/ {                                             # 单行（flow/scalar）：role 在本行
        if ($0 ~ /(^|[,{[:space:]])role[[:space:]]*[:=]/) { print "yes"; exit }
        inblk = 2; next }
      /^[^[:space:]]/ { inblk = 0 }                             # 下一个顶层键，service 块结束
      inblk == 1 && /^[[:space:]]+role[[:space:]]*[:=]/ { print "yes"; exit }
    ' "${f}" 2>/dev/null | head -n 1)"
    if [ "${declared}" != "yes" ]; then
      precheck_warn "values 未声明 service.role，Genet 可能不会生成服务端点，部署会一直等待直到超时。请在 values 中补充 service: {role: <角色名>, type: ClusterIP, port: <端口>}。" \
        "values missing service.role (line heuristic): endpoint never ready (D-45, issue #244/#303)"
    fi
  fi

  if grep -qE '^roles[[:space:]]*:' "${f}"; then
    if ! grep -qE 'ports[[:space:]]*:' "${f}"; then
      precheck_warn "values 的角色未声明任何 HTTP 端口（http.ports），Genet 无法生成可访问的服务端点，部署会一直等待直到超时。请给角色补充 http.ports，并确认 service.role 指向该角色。" \
        "roles declare no ports/http.ports (line heuristic): endpoint never ready (issue #244)"
    fi
    # #306A：告警条件全部走 if 条件上下文（&& 链的返回值曾把函数尾部打成非零，
    # 被 set -e 放大成整个脚本静默 exit 1）。
    if grep -qE 'podsPerInstance[[:space:]]*:[[:space:]]*([2-9]|[1-9][0-9])' "${f}"; then
      precheck_warn "podsPerInstance > 1 时多个实例共用同一 HTTP 端口，可能因端口冲突调度失败；建议降低实例数或为每实例使用独立端口。" \
        "podsPerInstance > 1 shares http.ports (line heuristic, issue #244)"
    fi
    if grep -qE '^[[:space:]]*(name|role)[[:space:]]*:[[:space:]]*(engine|prefill|decode)([[:space:]]|$)' "${f}" \
       && ! grep -q 'huawei.com/Ascend910' "${f}"; then
      precheck_warn "values 未声明加速卡资源 huawei.com/Ascend910，engine/prefill/decode 角色默认按 8 卡申请；请确认符合预期。" \
        "values behind huawei.com/Ascend910 (line heuristic, issue #244)"
    fi
  fi
  return 0   # #306A：函数显式收尾——返回值绝不表达 values 评价，只表达「预检跑完了」
}

# bytes_of VALUE —— K8s 资源量 → 字节（Gi|G|Mi|M|Ki|K|Ti|T 后缀 + 纯数字，支持小数）。
# 解析不了输出空（启发式容错，调用方判空跳过）。
bytes_of() {
  printf '%s\n' "$1" | awk '{
    v = $1
    if (v == "") exit 1
    mult = 1
    if (match(v, /[A-Za-z]+$/)) {
      u = substr(v, RSTART); n = substr(v, 1, RSTART - 1)
      if (u == "Ki" || u == "k") mult = 1024
      else if (u == "Mi") mult = 1024 * 1024
      else if (u == "Gi" || u == "g") mult = 1024 * 1024 * 1024
      else if (u == "Ti") mult = 1024 * 1024 * 1024 * 1024
      else if (u == "K") mult = 1000
      else if (u == "M") mult = 1000 * 1000
      else if (u == "G") mult = 1000 * 1000 * 1000
      else if (u == "T") mult = 1000 * 1000 * 1000 * 1000
      else exit 1
    } else n = v
    if (n !~ /^[0-9]+(\.[0-9]+)?$/) exit 1
    printf "%.0f\n", n * mult
  }' 2>/dev/null
}

# values_resource_precheck FILE —— 资源上限体检（issue #310 诉求 4，恒 warn-only）。
# 现场事故：limits.memory=512Gi 而单 NUMA 只有 ~252Gi → Guaranteed Pod 拿 oom_score_adj
# ≈-997 的保护，节点 global OOM 时内核只能杀系统守护进程（tuned/rsyslogd/runc 累计 700
# 次），CSI CrashLoop、节点长时间不可用。runner 拿不到节点 allocatable（R7：一切经
# Genet），阈值走 AG_DEPLOY_WARN_MEMORY_LIMIT（缺省 200Gi；设 0/off 关闭本体检）。
# 两条启发式：① max(limits.memory) > 阈值；② /dev/shm 的 emptyDir sizeLimit >
# limits.memory 的一半（shm 吃同一份 cgroup 内存）。硬拦不由本 runner 做——外部准入
# （Genet/运维侧）若要拦请用独立机制，预检保持无拦截权（#306B 同口径）。
values_resource_precheck() {
  local f="$1"
  local thresh="${AG_DEPLOY_WARN_MEMORY_LIMIT:-200Gi}"
  case "${thresh}" in 0|off|OFF) return 0 ;; esac
  local thresh_bytes
  thresh_bytes="$(bytes_of "${thresh}")"
  if [ -z "${thresh_bytes}" ]; then
    log "提示：AG_DEPLOY_WARN_MEMORY_LIMIT=${thresh} 格式无法识别（示例：200Gi），已跳过内存配置检查。"
    diag "AG_DEPLOY_WARN_MEMORY_LIMIT parse failed (issue #310)"
    return 0
  fi

  # 行级启发式：limits: 块内的 memory: 值（flow 单行 `limits: {memory: …}` 也认）；
  # volume 名含 shm 的 emptyDir sizeLimit。输出 MAX_MEM=<bytes> / MAX_MEM_RAW=<原文> /
  # SHM_MEM=<bytes> / SHM_MEM_RAW=<原文>。注意 BEGIN 必须显式置 -1（awk 未初始化变量
  # 是 0，会让首个缩进 memory 行被误收）；\047 是单引号的八进制转义（awk 正则内用，
  # 避免在 shell 单引号字符串里嵌套引号）。
  local awkout mem_max="" mem_raw="" shm_max="" shm_raw=""
  awkout="$(awk '
    BEGIN { lim = -1; shm = -1 }
    function val(s) {                       # 取 "key: value" 的 value（剥引号与行内注释）
      sub(/^[^:]*:[ \t]*/, "", s); sub(/[ \t]*#.*$/, "", s)
      gsub(/"/, "", s); gsub(/\047/, "", s); gsub(/[ \t]+$/, "", s)
      return s
    }
    function size(v,  mult, n, u) {         # K8s 资源量 → 字节数值；解析不了返回 -1
      mult = 1; n = v
      if (match(v, /[A-Za-z]+$/)) {
        u = substr(v, RSTART); n = substr(v, 1, RSTART - 1)
        if (u == "Ki" || u == "k") mult = 1024
        else if (u == "Mi") mult = 1024 * 1024
        else if (u == "Gi" || u == "g") mult = 1024 * 1024 * 1024
        else if (u == "Ti") mult = 1024 * 1024 * 1024 * 1024
        else if (u == "K") mult = 1000
        else if (u == "M") mult = 1000 * 1000
        else if (u == "G") mult = 1000 * 1000 * 1000
        else if (u == "T") mult = 1000 * 1000 * 1000 * 1000
        else return -1
      }
      if (n !~ /^[0-9]+(\.[0-9]+)?$/) return -1
      return n * mult
    }
    {
      ind = 0
      while (substr($0, ind + 1, 1) == " ") ind++
      c = substr($0, ind + 1, 1)
      if (c == "" || c == "#") next
      if ($0 ~ /^[ \t]*limits:[ \t]*$/) { lim = ind; next }
      if (lim >= 0 && ind > lim && $0 ~ /^[ \t]*memory:[ \t]*/) {
        v = val($0)
        b = size(v)
        if (b >= 0) print "MAX_MEM=" sprintf("%.0f", b), "MAX_MEM_RAW=" v
      } else if (lim >= 0 && ind <= lim && $0 !~ /^[ \t]*limits:/) {
        lim = -1
      }
      if ($0 ~ /limits:/ && $0 ~ /memory:/ && $0 ~ /\{/) {   # flow 形态 limits: {memory: …}
        line = $0
        if (match(line, /memory:[ \t]*[^,}]+/)) {
          v = val("=" substr(line, RSTART, RLENGTH))
          b = size(v)
          if (b >= 0) print "MAX_MEM=" sprintf("%.0f", b), "MAX_MEM_RAW=" v
        }
      }
      if ($0 ~ /^[ \t]*(- |name:).*shm/) { shm = ind; next }
      if ($0 ~ /sizeLimit:/ && $0 ~ /shm/) {                  # flow 形态
        v = val($0)
        b = size(v)
        if (b >= 0) print "SHM_MEM=" sprintf("%.0f", b), "SHM_MEM_RAW=" v
      } else if (shm >= 0 && ind > shm && $0 ~ /^[ \t]*sizeLimit:[ \t]*/) {
        v = val($0)
        b = size(v)
        if (b >= 0) print "SHM_MEM=" sprintf("%.0f", b), "SHM_MEM_RAW=" v
      } else if (shm >= 0 && ind <= shm && $0 !~ /^[ \t]*(- |name:).*shm/) {
        shm = -1
      }
    }
  ' "${f}" 2>/dev/null || true)"
  for raw in $(printf '%s\n' "${awkout}" | sed -n 's/^MAX_MEM=[0-9]* MAX_MEM_RAW=//p'); do
    local b; b="$(bytes_of "${raw}")"
    if [ -n "${b}" ] && { [ -z "${mem_max}" ] || [ "${b}" -gt "${mem_max}" ]; }; then
      mem_max="${b}"; mem_raw="${raw}"
    fi
  done
  for raw in $(printf '%s\n' "${awkout}" | sed -n 's/^SHM_MEM=[0-9]* SHM_MEM_RAW=//p'); do
    local b; b="$(bytes_of "${raw}")"
    if [ -n "${b}" ] && { [ -z "${shm_max}" ] || [ "${b}" -gt "${shm_max}" ]; }; then
      shm_max="${b}"; shm_raw="${raw}"
    fi
  done

  if [ -n "${mem_max}" ] && [ "${mem_max}" -gt "${thresh_bytes}" ]; then
    precheck_warn "values 的 limits.memory=${mem_raw} 超过建议上限 ${thresh}，可能引发节点内存紧张；建议按节点可用内存下调（阈值可用 AG_DEPLOY_WARN_MEMORY_LIMIT 调整）。" \
      "limits.memory=${mem_raw} exceeds ${thresh}; guaranteed Pod oom_score_adj≈-997, node global OOM risk (issue #310)"
  fi
  if [ -n "${shm_max}" ] && [ -n "${mem_max}" ] && [ $(( shm_max * 2 )) -gt "${mem_max}" ]; then
    precheck_warn "values 的共享内存 /dev/shm sizeLimit=${shm_raw} 超过 limits.memory 的一半，会放大节点内存和 OOM 风险；建议设为不超过 limits.memory 的一半。" \
      "/dev/shm sizeLimit=${shm_raw} exceeds half of limits.memory (emptyDir shares cgroup memory, issue #310)"
  fi
  return 0
}
values_resource_precheck "${PARAMS_FILE}" || true
# values-check（Go YAML 子集解析器，镜像内多阶段构建编译；native 模式无二进制 → 空）。
# 一次运行两处消费：values_precheck（service/roles 事实）+ model_path 简易解析器
# （.model_path，issue #315 增强）。ok=false 时保留原值——values_precheck 据此打回退告警。
VC_JSON=""
vc_bin="$(command -v values-check 2>/dev/null || true)"
if [ -z "${vc_bin}" ] && [ -x "/runner/values-check" ]; then
  vc_bin="/runner/values-check"   # PATH 兜底：/runner 不在默认 PATH 里
fi
if [ -n "${vc_bin}" ]; then
  VC_JSON="$("${vc_bin}" "${PARAMS_FILE}" 2>/dev/null || true)"
fi
values_precheck "${PARAMS_FILE}" "${PACKAGE_TYPE}" "${VC_JSON}" || true
# 模型路径/服务名解析（只读展示字段，issue #315B：任何 phase 都写进 deploy-state，
# 失败时也能看到「当时解析成了什么」；MODEL_PATH_SOURCE 记录来源，枚举：
# spec_top_key（顶层 model_path 键＝终极约定，最高优先级）| script_parse（values-check
# 简易解析器，变量名无关）| script_body | serve_first | mount_infer | 空=未解析到）。
MODEL_PATH_SOURCE=""
SPEC_MODEL="$(sed -n -E 's/^model(_name|Name)?[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\2/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
MODEL_PATH="$(sed -n -E 's/^model_path[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\1/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
[ -n "${MODEL_PATH}" ] || MODEL_PATH="$(sed -n -E 's/^modelPath[[:space:]]*:[[:space:]]*([^#]*)[[:space:]]*#?.*$/\1/p' "${PARAMS_FILE}" | head -n 1 | sed -E 's/^[[:space:]]+|[[:space:]]+$//g; s/^["'"'"']//; s/["'"'"']$//')"
if [ -n "${MODEL_PATH}" ]; then MODEL_PATH_SOURCE="spec_top_key"; fi

# ② values-check 简易解析器（变量名无关，issue #315 增强）：解析脚本体赋值表 + serve
# 命令引用——变量叫什么都行（WEIGHTS/CKPT/…），沿「实际被加载的路径」命中。顶层
# model_path 键是终极约定（最高优先级，见上一步）；这里缺省安全降级，解析不了再落到
# 下方 M1/M2 行级启发式与挂载推断。
if [ -z "${MODEL_PATH}" ] && printf '%s' "${VC_JSON}" | jq -e '(.ok == true)' >/dev/null 2>&1; then
  VC_MP="$(MSYS2_ARG_CONV_EXCL='*' jq -r '.model_path // ""' <<<"${VC_JSON}")"
  if [ -n "${VC_MP}" ]; then
    MODEL_PATH="${VC_MP}"
    MODEL_PATH_SOURCE="script_parse"
  fi
fi

# roles 模板（unified-cache-stack 新版）启发式提取：模型路径/服务名以 shell 形态藏在
# roles[].files 的脚本体里（如 MODEL_PATH="/mnt/model/X" 与 --served-model-name glm）。
# best-effort：找不到保持原值（顶层键优先），解析失败不影响部署（这里只是给下游测试
# 用的路由字段，§9.1 不解释部署语义）。
#
# #306C：stack values 的 files: 脚本体常写成 YAML 双引号标量，换行是**字面量 \n**
# （整段脚本挤在一行里）。文本启发式按「行」工作，先把字面量 \n 折成真实换行再跑
# M1/M2/S；只影响提取，values 原文照旧透传 Genet。折行失败回退原文（best-effort）。
#   M1: MODEL_PATH="…"（可带 export 前缀；剥行内注释与引号，含 YAML \" 转义引号）
#   M2: `vllm serve` 首参回退——$MODEL_PATH 引用（含 "$MODEL_PATH" 引号包裹形态）用
#       M1 的值解析，其它变量宁缺勿错
#   S:  --served-model-name（仅当 Genet 的 callInfo.model 只是 release 兜底时采用）
HEUR_FILE="${PARAMS_FILE}"
if grep -q '\\n' "${PARAMS_FILE}" 2>/dev/null; then
  HEUR_FILE="${OUT}/raw/params-unescaped.txt"
  # stdin 重定向形态：Git Bash(MSYS2) 会把 `sed 'script' file` 形态的脚本参数当路径
  # 转换破坏（实测文件参数时 \n 折行失效）；重定向形态 GNU/BusyBox/Git Bash 行为一致。
  sed 's/\\n/\n/g' < "${PARAMS_FILE}" > "${HEUR_FILE}" 2>/dev/null || HEUR_FILE="${PARAMS_FILE}"
fi
SCRIPT_MODEL_PATH="$(grep -m1 -E '(^|[;[:space:]])(export[[:space:]]+)?MODEL_PATH=' "${HEUR_FILE}" 2>/dev/null | head -n 1 \
  | sed -E "s/[[:space:]]+#.*\$//; s/^[^=]*=[[:space:]]*//; s/^\\\\\"//; s/^\"//; s/^'//; s/\\\\\"\$//; s/[\"']\$//; s/[[:space:]]*\$//" \
  || true )"
if [ -z "${MODEL_PATH}" ] && [ -n "${SCRIPT_MODEL_PATH}" ]; then
  MODEL_PATH="${SCRIPT_MODEL_PATH}"
  MODEL_PATH_SOURCE="script_body"
fi
SERVED_NAME="$(grep -m1 -E '(^|[;&[:space:]])--served-model-name[= ]' "${HEUR_FILE}" 2>/dev/null | head -n 1 \
  | sed -E "s/.*--served-model-name[= ][[:space:]]*//; s/\\\\//g; s/[\"']//g; s/[[:space:]].*\$//" \
  || true )"
if [ -z "${MODEL_PATH}" ]; then
  SERVE_LINE="$(grep -m1 -E '(^|[;&[:space:]])vllm serve[[:space:]]' "${HEUR_FILE}" 2>/dev/null | head -n 1 || true)"
  SERVE_MODEL=""
  if [ -n "${SERVE_LINE}" ]; then
    # 首参剥掉引号与 YAML 转义（"$MODEL_PATH" / \"$MODEL_PATH\" 都归一成 $MODEL_PATH），
    # 引号包裹的变量引用不再落进「宁缺勿错」分支（issue #306C）。
    SERVE_MODEL="$(printf '%s\n' "${SERVE_LINE}" | awk '{for (i = 1; i <= NF; i++) if ($i == "serve") { print $(i + 1); exit }}' | tr -d '"\\')"
  fi
  case "${SERVE_MODEL}" in
    ''|'-') : ;;
    '$MODEL_PATH'|'${MODEL_PATH}')
      if [ -n "${SCRIPT_MODEL_PATH}" ]; then
        MODEL_PATH="${SCRIPT_MODEL_PATH}"
        MODEL_PATH_SOURCE="script_body"
      fi ;;
    *'$'*) : ;;   # 解析不了的其它变量引用：宁缺勿错（保持为空）
    *) MODEL_PATH="${SERVE_MODEL}"; MODEL_PATH_SOURCE="serve_first" ;;
  esac
fi

# 兜底（issue #315B4）：deploy Job 已挂载 /mnt/model（共享挂载）。MODEL_PATH 为空且
# 该目录下恰好只有一个子目录 → 采用它（救「忘了写 model_path」的绝大多数场景）；
# 多目录时宁缺勿错——选错路径会让下游 tokenizer 加载到无关权重，比缺路径更糟。
if [ -z "${MODEL_PATH}" ] && [ -d /mnt/model ]; then
  SUBS="$(find /mnt/model -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n 5 || true)"
  if [ "$(printf '%s\n' "${SUBS}" | grep -c . || true)" = "1" ]; then
    MODEL_PATH="${SUBS}"
    MODEL_PATH_SOURCE="mount_infer"
    log "提示：部署配置未写模型路径，已采用挂载目录 /mnt/model 下唯一的模型目录 ${MODEL_PATH}；推荐在部署配置顶层显式填写 model_path。"
    diag "model_path inferred from /mnt/model (issue #315B)"
  fi
fi

# model_path 回显（issue #315B1）：日志带值——旧版只打来源不打值，现场体感是「没解析出来」。
if [ -n "${MODEL_PATH}" ]; then
  log "模型路径：${MODEL_PATH}"
  diag "model_path=${MODEL_PATH} source=${MODEL_PATH_SOURCE}"
else
  log "提示：未能从部署配置中解析出模型路径；如果后续测试需要模型路径，请在部署配置顶层显式填写 model_path。"
  diag "model_path unresolved (spec_top_key/script_parse/script_body/serve_first/mount_infer all missed)"
fi

VALUES_DIGEST="$(sha256sum "${PARAMS_FILE}" | cut -c1-16)"

log "${RUNNER_NAME} v${VERSION} 开始部署：任务 ${TASK_ID}（第 ${ATTEMPT} 次尝试，已等待 0 秒）"
diag "start runner=genet-deploy version=${VERSION} task=${TASK_ID} attempt=${ATTEMPT} releaseName=${RELEASE_NAME}"
diag "genet=${GENET_BASE} package_type=${PACKAGE_TYPE} spec=${PARAMS_FILE} bytes=${BYTES} values_digest=${VALUES_DIGEST}"

# --- Genet OpenAPI 客户端（单飞；connect 5s / 总 10s，§9.2）----------------------
RAW="${OUT}/raw"
# genet_request METHOD PATH [BODY_FILE] —— stdout=HTTP code（000=连接失败）；
# 响应体 → ${RAW}/body.json；curl 退出码 → ${RAW}/curl-rc.txt。函数恒返回 0（配合 set -e）。
# 退出码走**文件**而不是父级变量：genet_request 恒被 `CODE="$(genet_request …)"` 调用，
# 函数在命令替换子 shell 里执行，改父级变量传不出来——日志会恒显示 "curl rc=0"
# （2026-12-05 现场即如此，连接失败却标 rc=0，误导排障）。
# BODY_FILE 走 stdin（--data-binary @-）而不是 argv：Windows 的 ANSI 代码页会把 argv 里
# 的非 ASCII 转成 GBK（中文 values → Genet 400 invalid JSON），且 100KB values（R11）经
# JSON 转义膨胀可能撞单参数长度上限（Linux MAX_ARG_STRLEN=128KB）；stdin 字节流任何
# 平台都原样传输。
genet_request() {
  local method="$1" path="$2" body_file="${3:-}" code
  local args=(-sS --noproxy '*' --connect-timeout 5 --max-time 10
              -H "Authorization: Bearer ${API_KEY}"
              -o "${RAW}/body.json" -w '%{http_code}' -X "${method}")
  printf '0' > "${RAW}/curl-rc.txt"
  if [ -n "${body_file}" ]; then
    args+=(-H 'Content-Type: application/json' --data-binary @-)
    code="$(curl "${args[@]}" "${GENET_BASE}${path}" < "${body_file}" 2>"${RAW}/curl-error.txt")"     || printf '%s' "$?" > "${RAW}/curl-rc.txt"
  else
    code="$(curl "${args[@]}" "${GENET_BASE}${path}" 2>"${RAW}/curl-error.txt")"     || printf '%s' "$?" > "${RAW}/curl-rc.txt"
  fi
  case "${code:-}" in ''|*[!0-9]*) code="000" ;; esac
  printf '%s' "${code}"
}
# curl_rc 读最近一次 curl 的退出码（文件缺失 = 还没发起过请求）。
curl_rc() { cat "${RAW}/curl-rc.txt" 2>/dev/null || printf '0'; }

# Genet 错误响应里的 reason 原文（截断 300B；带上下文进日志与 failure.message，D-47）。
genet_err_msg() {
  jq -r '(.message // .error // "") | tostring' "${RAW}/body.json" 2>/dev/null \
    | head -c 300 | tr '\r\n' '  ' || true
}

curl_err_msg() { head -c 200 "${RAW}/curl-error.txt" 2>/dev/null | tr '\r\n' '  ' || true; }

# genet_error_is_auth CODE —— 只有真正的认证失败才归 genet_auth_failed（issue #377）。
#   · 401 按 RFC 7235 恒为认证失败；
#   · 403 是「已识别身份、但无权/被策略拒绝」，Genet 同时用它承载资源池策略、配额、
#     namespace 绑定范围等业务拒绝（如 fullPool policy has no effective nodes in pool
#     exclusive）。只有响应体明确指向 API Key / 令牌 / 凭据/认证问题时才按认证失败处理；
#     其余 403 必须保留原文，按 Genet 业务拒绝（genet_rejected）给出队列/节点/策略建议。
# genet_err_msg 已单行化、截断 300B；这里只看大小写无关的关键词，不拿 HTTP code 一刀切。
genet_error_is_auth() {
  local code="$1" msg
  case "${code}" in
    401) return 0 ;;
    403) ;;
    *) return 1 ;;
  esac
  msg="$(genet_err_msg | tr '[:upper:]' '[:lower:]' || true)"
  case "${msg}" in
    *"api key"*|*"api_key"*|*"apikey"*|*"unauthorized"*|*"unauthenticated"*|*"authentication"*|*"credential"*|\
    *"invalid token"*|*"expired token"*|*"token expired"*|*"missing token"*|*"access token"*|*"bearer token"*|\
    *"鉴权"*|*"认证"*|*"凭据"*|*"令牌"*|*"密钥"*)
      return 0 ;;
  esac
  return 1
}

# finish_genet_denied CODE SUBJECT —— 统一处理 401/403（POST 与 GET 共用，issue #377）。
# 认证失败：genet_auth_failed + 退出码 2（与既有契约一致）；
# 非鉴权 403：DEPLOY_FAILED / genet_rejected + 退出码 1，message 保留 Genet 可读原文，
# next_action 指向队列、节点、资源池策略/配额（不得再让用户去检查 API Key）。
finish_genet_denied() {
  local code="$1" subject="$2" msg
  msg="$(genet_err_msg | sed -E 's/[[:space:]]+$//')"
  if genet_error_is_auth "${code}"; then
    diag "${subject} ${code} auth failed: ${msg}"
    finish 2 blocked "Genet 认证失败，无法部署。" \
      DEPLOY_FAILED genet_auth_failed "Genet 认证失败：平台配置的访问凭据无效或已过期。" \
      "genet_auth_failed" "请联系平台管理员检查 Genet API Key 配置后重试。"
  fi
  diag "${subject} ${code} non-auth rejection (policy/resource/quota): ${msg}"
  finish 1 blocked "Genet 拒绝了${subject}。" \
    DEPLOY_FAILED genet_rejected "Genet 拒绝了${subject}（HTTP ${code}）${msg:+：${msg}}。" \
    "genet_rejected" "请检查 Genet 队列、节点资源与资源池策略（队列/节点是否可用、配额是否充足）后重试任务。"
}

# log2 MSG —— 写日志文件 + **stderr**。在命令替换子 shell 里必须用它（log 走 stdout 会
# 被 `VAR="$(fn)"` 捕获污染返回值——post_release 的重试日志曾把返回的 HTTP code 拼成
# 「202（  ）<日志全文>」，外层 case 全部失配）。
log2() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${LOG}" >&2; }

# post_err_context —— 读最近一次 POST 失败的上下文（文件传递：post_release 在命令替换
# 子 shell 里执行，改父级变量传不出来；同 curl_rc 的坑）。
post_err_context() { cat "${RAW}/post-err.txt" 2>/dev/null || printf ''; }

# post_release —— POST /api/open/helm/uc-packages/{type}/releases 一次（返回 HTTP code）；
# 对 Genet namespace identity fence 类 5xx 做退避重试（issue #315A）。
# 现场：两个任务 73ms 内先后 POST 同一 namespace → 栅栏只放一个 fresh reservation，
# 第二个 500；栅栏 ~1s 即释放，**重试一次就能成功**。旧行为「不断定未创建、只轮询」
# 会白白轮询一个永远不会存在的 release，180s 宽限窗用尽后报 release_not_visible，
# 真正的 500 原因只在日志里（failure.message 是 404，排查极易误判成「Genet 没收到请求」）。
# 重试预算 5 次 / 总 ~60s（2+8+18+32，指数退避），远小于宽限窗缺省 180s；其它 5xx / 000 保持
# 「不断定未创建、只轮询」语义（202 后台异步，R-G:320）。最后失败的原因写入
# ${RAW}/post-err.txt（子 shell 传不出变量），终态 failure.message 经 post_err_context 带上。
post_release() {
  local attempt=0 code msg w
  while :; do
    code="$(genet_request POST "/api/open/helm/uc-packages/${PACKAGE_TYPE}/releases" "${RAW}/post-body.json")"
    case "${code}" in
      5*)
        msg="$(genet_err_msg)"
        if printf '%s' "${msg}" | grep -qiE 'fresh Helm reservation|identity fence|already has a .*reservation'; then
          attempt=$(( attempt + 1 ))
          if [ "${attempt}" -ge 5 ]; then
            printf '%s' "HTTP ${code}（栅栏重试 ${attempt} 次仍拒绝）: ${msg}" > "${RAW}/post-err.txt"
            diag "POST ${code} namespace identity fence still rejecting after ${attempt} retries; polling anyway (issue #315A): ${msg}"
            log2 "部署申请提交繁忙，已自动重试 ${attempt} 次；将继续确认部署是否已创建。"
            printf '%s' "${code}"
            return 0
          fi
          w=$(( attempt * attempt * 2 ))   # 2s/8s/18s/32s —— 指数退避，总预算内
          diag "POST ${code} namespace identity fence rejected; retry ${attempt}/5 after ${w}s (issue #315A): ${msg}"
          log2 "部署申请提交繁忙，${w} 秒后自动重试（第 ${attempt}/5 次）。"
          sleep "${w}" &
          wait $! || true
          continue
        fi
        printf '%s' "HTTP ${code}: ${msg}" > "${RAW}/post-err.txt"
        printf '%s' "${code}"
        return 0 ;;
      *)
        printf '' > "${RAW}/post-err.txt"
        printf '%s' "${code}"
        return 0 ;;
    esac
  done
}

# 轮询间隔：窗口到期前允许的剩余睡眠
window_left() { local l=$(( WINDOW - $(date +%s) + START )); [ "${l}" -lt 0 ] && l=0; printf '%s' "${l}"; }
window_expired() { [ "$(window_left)" -le 0 ]; }

# --- 队列观测（低频 best-effort；失败保留旧值，绝不判部署失败）--------------------
# 全局水位 GET /api/open/queue 是基础；任务级队列项 GET /api/open/queue/services 是增强：
# 仅接受 releaseName == RELEASE_NAME 且（NAMESPACE 非空时）namespace == NAMESPACE 的项，
# 不跨 release / 跨租户。旧 Genet 没有 /services（404）或 5xx/超时/不可解析时，只写全局
# 水位（position: null，不写任务级字段），与旧行为兼容。
fetch_queue() {
  local code observed base merged
  code="$(genet_request GET /api/open/queue)"
  if [ "${code}" != "200" ]; then
    diag "queue: GET /api/open/queue -> ${code} (keep previous watermark)"
    return 0
  fi
  if ! jq -e 'type == "object"' "${RAW}/body.json" >/dev/null 2>&1; then
    diag "queue: /api/open/queue response is not a JSON object (keep previous watermark)"
    return 0
  fi
  cp -f "${RAW}/body.json" "${RAW}/queue.json" 2>/dev/null || true
  observed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  base="$(jq -c --arg observed "${observed}" '
    def nn: if type == "number" and . >= 0 then (floor | tonumber) else 0 end;
    def oneline: tostring | gsub("[\r\n\t]+"; " ") | gsub(" +"; " ") | sub("^ +"; "") | sub(" +$"; "");
    def optstr: if . == null then "" else (tostring | oneline) end;
    def cap($n): .[0:$n];
    ((.queue // {}) | if type == "object" then . else {} end) as $q |
    {
      phase: ((($q.state // $q.phase // "") | optstr) | cap(256)),
      pending: (($q.pending // 0) | nn),
      inqueue: (($q.inqueue // 0) | nn),
      running: (($q.running // 0) | nn),
      position: null
    }
    + ((((.queueName // $q.name // "") | optstr) | cap(256)) as $n | if $n != "" then {name: $n} else {} end)
    + ((((.poolType // $q.poolType // "") | optstr) | cap(64)) as $p | if $p != "" then {pool_type: $p} else {} end)
    + {observed_at: $observed, source: "genet:/api/open/queue"}
  ' "${RAW}/body.json" 2>/dev/null || true)"
  if [ -z "${base}" ] || ! printf '%s' "${base}" | jq -e 'type == "object"' >/dev/null 2>&1; then
    diag "queue: failed to build watermark from /api/open/queue (keep previous watermark)"
    return 0
  fi
  QUEUE_JSON="${base}"

  code="$(genet_request GET /api/open/queue/services)"
  if [ "${code}" != "200" ]; then
    diag "queue: GET /api/open/queue/services -> ${code} (task-level queue unavailable; keep global watermark)"
    return 0
  fi
  if ! jq -e '(.items | type) == "array"' "${RAW}/body.json" >/dev/null 2>&1; then
    diag "queue: /api/open/queue/services response has no items array (keep global watermark)"
    return 0
  fi
  cp -f "${RAW}/body.json" "${RAW}/queue-services.json" 2>/dev/null || true
  merged="$(jq -c --argjson base "${base}" --arg rn "${RELEASE_NAME}" --arg ns "${NAMESPACE}" --arg observed "${observed}" '
    def nn: if type == "number" and . >= 0 then (floor | tonumber) else 0 end;
    def oneline: tostring | gsub("[\r\n\t]+"; " ") | gsub(" +"; " ") | sub("^ +"; "") | sub(" +$"; "");
    def optstr: if . == null then "" else (tostring | oneline) end;
    def cap($n): .[0:$n];
    def taskmatch: ((.releaseName // "") == $rn) and (($ns == "") or ((.namespace // "") == $ns));
    def prio:
      ((.queueStatus // "") | tostring | ascii_downcase) as $s |
      if $s == "queued" or $s == "blocked" then 0
      elif $s == "running" then 1
      elif $s == "completed" then 3
      else 2 end;
    def pick:
      ([.items[]? | select(type == "object") | select(taskmatch)]
       | sort_by(prio, ((.queuePosition // 0) | nn))) | .[0];
    if ((.items | type) != "array") then $base
    else (pick) as $it |
      if $it == null then $base
      else
        $base as $b |
        ((($it.podGroupConditions // []) | if type == "array" then . else [] end
          | [ .[]? | select(type == "object") | {
                type: (((.type // "") | optstr) | cap(64)),
                status: (((.status // "") | optstr) | cap(64)),
                reason: (((.reason // "") | optstr) | cap(128)),
                message: (((.message // "") | optstr) | cap(512))
              } | select((.type + .status + .reason + .message) != "") ] | .[0:8])) as $cs |
        {
          phase: ((($it.phase // "") | optstr) as $p | if $p != "" then $p else ($b.phase // "") end | cap(256)),
          pending: $b.pending, inqueue: $b.inqueue, running: $b.running,
          position: (if (($it.queuePosition | type) == "number") and ($it.queuePosition > 0) then ($it.queuePosition | floor) else null end),
          name: ((($it.queueName // "") | optstr) as $n | if $n != "" then $n else ($b.name // "") end | cap(256)),
          pool_type: ((($it.poolType // "") | optstr) as $p | if $p != "" then $p else ($b.pool_type // "") end | cap(64))
        }
        + (((($it.queueStatus // "") | tostring | ascii_downcase | oneline) | cap(64)) as $st | if $st != "" then {status: $st} else {} end)
        + (if (($it.waitingSeconds | type) == "number") and ($it.waitingSeconds >= 0) then {waiting_seconds: ($it.waitingSeconds | floor)} else {} end)
        + (if (($it.totalQueued | type) == "number") and ($it.totalQueued >= 0) then {total_queued: ($it.totalQueued | floor)} else {} end)
        + (((($it.blockReason // "") | optstr) | cap(1024)) as $br | if $br != "" then {block_reason: $br} else {} end)
        + (((($it.podGroupName // "") | optstr) | cap(256)) as $pg | if $pg != "" then {pod_group_name: $pg} else {} end)
        + (if ($cs | length) > 0 then {conditions: $cs} else {} end)
        + {observed_at: $observed, source: "genet:/api/open/queue+services"}
      end
    end
  ' "${RAW}/body.json" 2>/dev/null || true)"
  if [ -z "${merged}" ] || ! printf '%s' "${merged}" | jq -e 'type == "object"' >/dev/null 2>&1; then
    diag "queue: failed to merge task-level queue item (keep global watermark)"
    return 0
  fi
  QUEUE_JSON="${merged}"
  diag "queue: $(printf '%s' "${QUEUE_JSON}" | jq -c 'del(.observed_at)' 2>/dev/null || printf '%s' "${QUEUE_JSON}")"
}

# issue #394：任务级队列项实际观测到 running/completed 时记录计时锚点（只写一次，单调保留）。
# queued/blocked/旧 Genet 无 item/接口失败都不启动计时。
note_queue_done() {
  [ "${POST_QUEUE_TIMEOUT}" -gt 0 ] || return 0
  [ -z "${QUEUE_DONE_AT}" ] || return 0
  [ -n "${QUEUE_JSON:-}" ] && [ "${QUEUE_JSON}" != "null" ] || return 0
  local st
  st="$(printf '%s' "${QUEUE_JSON}" | jq -r '(.status // "") | tostring | ascii_downcase' 2>/dev/null || true)"
  case "${st}" in
    running|completed)
      QUEUE_DONE_AT="$(date +%s)"
      QUEUE_DONE_AT_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      POST_QUEUE_WARN_STAGE=0
      diag "post-queue ready timer started queue_done_at=${QUEUE_DONE_AT_ISO} timeout=${POST_QUEUE_TIMEOUT}s releaseName=${RELEASE_NAME}"
      log "队列排队已完成，开始等待服务就绪（就绪等待上限：$(fmt_duration "${POST_QUEUE_TIMEOUT}")）。"
      ;;
  esac
  return 0
}

queue_done_elapsed() {
  [ -n "${QUEUE_DONE_AT}" ] || { printf '0'; return 0; }
  local d=$(( $(date +%s) - QUEUE_DONE_AT ))
  [ "${d}" -lt 0 ] && d=0
  printf '%s' "${d}"
}

pod_restarts_hint() {
  local s
  s="$(printf '%s' "${PODS_JSON}" | jq -r '
    [.[]? | select(((.restarts // 0) | type) == "number" and (.restarts // 0) > 0)
     | (((.name // "pod") | tostring) + " 重启 " + ((.restarts // 0) | tostring) + " 次")]
    | join("、")' 2>/dev/null || true)"
  [ -n "${s}" ] && printf '；%s' "${s}"
  return 0
}

# issue #394：按 1/6（10 分钟）、1/2（30 分钟）、11/12（55 分钟）比例渐进告警；到期即收口。
check_post_queue_timeout() {
  [ "${POST_QUEUE_TIMEOUT}" -gt 0 ] || return 0
  [ -n "${QUEUE_DONE_AT}" ] || return 0
  # 总窗口优先：单次请求跨过 AG_DEPLOY_TIMEOUT 时，不在失败分支里把 post-queue
  # 超时覆盖成更高优先级；交回循环顶部的 deploy_timeout 收口。
  if window_expired; then return 0; fi
  local el="$1" stage=0 msg
  if [ "$(( el * 12 ))" -ge "$(( POST_QUEUE_TIMEOUT * 11 ))" ]; then
    stage=3
  elif [ "$(( el * 2 ))" -ge "${POST_QUEUE_TIMEOUT}" ]; then
    stage=2
  elif [ "$(( el * 6 ))" -ge "${POST_QUEUE_TIMEOUT}" ]; then
    stage=1
  fi
  if [ "${stage}" -gt "${POST_QUEUE_WARN_STAGE:-0}" ]; then
    POST_QUEUE_WARN_STAGE="${stage}"
    msg="提示：排队已完成，等待服务就绪已 $(fmt_duration "${el}")（上限 $(fmt_duration "${POST_QUEUE_TIMEOUT}")）；当前发布状态：$(status_cn "${GENET_STATUS}")（${GENET_STATUS:-未知}），服务端点：$(status_cn "${ENDPOINT_STATUS}")（${ENDPOINT_STATUS:-未知}），$(pod_progress)$(pod_restarts_hint)${EP_MSG:+；Genet 提示：$(printf '%s' "${EP_MSG:-}" | cut -c1-160)}"
    log "${msg}"
    diag "post-queue WARN stage=${stage} elapsed=${el}s limit=${POST_QUEUE_TIMEOUT}s release=${GENET_STATUS} endpoint=${ENDPOINT_STATUS} pods=${PODS_JSON} ep_msg=${EP_MSG}"
  fi
  if [ "${el}" -ge "${POST_QUEUE_TIMEOUT}" ]; then
    msg="排队已完成后的就绪等待超时：已等待 $(fmt_duration "${el}")（上限 $(fmt_duration "${POST_QUEUE_TIMEOUT}")），服务仍未就绪。当前发布状态：$(status_cn "${GENET_STATUS}")（${GENET_STATUS:-未知}），服务端点：$(status_cn "${ENDPOINT_STATUS}")（${ENDPOINT_STATUS:-未知}），$(pod_progress)$(pod_restarts_hint)${EP_MSG:+；Genet 提示：$(printf '%s' "${EP_MSG:-}" | cut -c1-160)}"
    diag "post-queue timeout queue_done_at=${QUEUE_DONE_AT_ISO} elapsed=${el}s limit=${POST_QUEUE_TIMEOUT}s release=${GENET_STATUS} endpoint=${ENDPOINT_STATUS} pods=${PODS_JSON} ep_msg=${EP_MSG}"
    finish 1 blocked "部署未就绪：排队已完成后的就绪等待超时。" \
      DEPLOY_BLOCKED blocked "${msg}" \
      "post_queue_not_ready" "请检查 Pod 事件与日志（CrashLoop / 配置错误），修正部署配置后重试任务；服务就绪后的测试不受此等待上限影响。"
  fi
  return 0
}

# --- release 响应解析（只取 Genet 返回值，禁止自行推导，R8）----------------------
# 解析结果写入全局：NAMESPACE / GENET_STATUS / ENDPOINT_STATUS / EP_MSG / EP_URL / EP_MODEL / REL_DESC / PODS_JSON
parse_release() {
  NAMESPACE="$(jq -r '(.namespace // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  GENET_STATUS="$(jq -r '(.status // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  ENDPOINT_STATUS="$(jq -r '(.callInfo.endpoint.status // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  EP_MSG="$(jq -r '(.callInfo.endpoint.message // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  EP_URL="$(jq -r '(.callInfo.endpoint.url // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  EP_MODEL="$(jq -r '(.callInfo.model // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  REL_DESC="$(jq -r '(.description // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
  # PodRef[]：name/role/node/restarts/ready/phase；role 是展示性提示（按名字约定，非权威）；
  # restarts 防负（deploystate 校验 pods[].restarts >= 0）。phase 原样取 Genet 的
  # Pod phase（缺失回落 status），#373：等待卡据此区分 Pending / Running。
  PODS_JSON="$(jq -c '[(.pods // [])[] | {
      name: ((.name // "") | tostring),
      role: (if ((.name // "") | tostring | test("engine")) then "engine"
             elif ((.name // "") | tostring | test("router")) then "router"
             else "" end),
      node: ((.nodeName // "") | tostring),
      restarts: (if ((.restarts // .restartCount // 0) | type == "number" and . >= 0)
                 then (.restarts // .restartCount // 0) else 0 end),
      phase: (((.phase // .status // "") | tostring | gsub("[\r\n\t]+"; " ")) | .[0:32]),
      ready: (.ready // false)}]' "${RAW}/body.json" 2>/dev/null || printf '[]')" || PODS_JSON="[]"
  # 未就绪原因（用户日志）：只取 phase/status/reason/message 做摘要，原始响应仍留在 raw/。
  PODS_HINT="$(jq -r '[ (.pods // [])[] | select((.ready // false) != true)
      | (((.phase // .status // "状态未知") | tostring)
         + (if (((.reason // .message // "") | tostring) | length) > 0
            then "：" + ((.reason // .message // "") | tostring) else "" end)) ]
      | unique | join("；") | .[0:160]' "${RAW}/body.json" 2>/dev/null || printf '')" || PODS_HINT=""
}

# 是否"未调度"（启发式，R3）：没有任何 Pod 带 nodeName。
pods_unscheduled() {
  [ "$(printf '%s' "${PODS_JSON}" | jq '[.[]? | select((.node // "") != "")] | length' 2>/dev/null || printf 0)" -eq 0 ]
}

# --- exports（§5.12：KV 行、值不含换行、无凭据；platform 收割注入下游）------------
write_exports() { # $1=url $2=model $3=model_path
  local url model mpath ref
  url="$(printf '%s' "$1" | tr -d '\r\n')"
  model="$(printf '%s' "$2" | tr -d '\r\n')"
  mpath="$(printf '%s' "$3" | tr -d '\r\n')"
  ref="$(printf '%s' "${NAMESPACE:+${NAMESPACE}/}${RELEASE_NAME}" | tr -d '\r\n')"
  {
    printf '# genet-deploy exports（§5.12）—— ready 时写入，平台按管道序收割注入下游 runner\n'
    printf 'AG_SERVED_URL=%s\n' "${url}"
    printf 'AG_SERVED_MODEL_NAME=%s\n' "${model}"
    # #306C：解析不到模型路径时不导出空 AG_MODEL_PATH——空值也是「后到的值」，会把
    # 下游 Runner 的缺省与用户 Task env 一起废掉（管道合并后到者不覆盖先到者）；不导出
    # = 下游用自己的缺省/显式 env，真的缺路径时由下游给出明确的 VALIDATION_ERROR。
    if [ -n "${mpath}" ]; then
      printf 'AG_MODEL_PATH=%s\n' "${mpath}"
    fi
    printf 'AG_DEPLOY_REF=%s\n' "${ref}"
  } > "${OUT}/exports.env"
  # 提示只能写用户日志/诊断日志，不能写进 exports.env。write_exports 的 stdout 正被
  # 重定向到 exports.env，调用 log（stdout|tee）会把日志行混入 KV 文件，平台收割时会以
  # EXPORT_INVALID 拒绝整个 exports。模型路径缺失时导出省略 AG_MODEL_PATH 是预期行为。
  if [ -z "${mpath}" ]; then
    log "提示：未能解析出模型路径，导出结果不含模型路径；下游测试如需该路径，请在部署配置顶层显式填写 model_path。"
    diag "exports omits AG_MODEL_PATH (model path unresolved, issue #306C)"
  fi
  # MSYS2_ARG_CONV_EXCL：mpath（AG_MODEL_PATH）是路径形态值，Git Bash 会转换 jq.exe 的
  # argv（同 write_state 的注释）；Linux 下该变量无意义。
  EXPORTS_JSON="$(MSYS2_ARG_CONV_EXCL='*' jq -n --arg u "${url}" --arg m "${model}" --arg p "${mpath}" --arg r "${ref}" \
    '{AG_SERVED_URL:$u, AG_SERVED_MODEL_NAME:$m, AG_DEPLOY_REF:$r}
     + (if $p == "" then {} else {AG_MODEL_PATH:$p} end)')" || EXPORTS_JSON="null"
  diag "exports AG_SERVED_URL=${url} AG_SERVED_MODEL_NAME=${model} AG_MODEL_PATH=${mpath:-<unresolved>} AG_DEPLOY_REF=${ref}"
}

# --- 状态合成（研究基线映射表：research/genet-lifecycle.md「状态映射表」#1-#8）----
ACCEPTED_AT=""   # 受理锚点（POST 202 / 400-protected / 恢复 GET 200 的时刻）
LAST_PHASE="queued"
LAST_REASON=""
EP_WARN_AT=0     # issue #244：endpoint pending 早期告警的上次报告时刻（秒）
LAST_PROGRESS_KEY=""
LAST_PROGRESS_AT=0
LAST_QUEUE_LOG_KEY=""

set_phase() { LAST_PHASE="$1"; LAST_REASON="$2"; write_state "${LAST_PHASE}" "${LAST_REASON}" "" "" ""; }

status_cn() {
  case "$1" in
    pending) printf '等待中' ;;
    ready) printf '就绪' ;;
    blocked) printf '不可用' ;;
    deployed) printf '已发布' ;;
    failed) printf '失败' ;;
    pending-install) printf '安装中' ;;
    pending-upgrade) printf '升级中' ;;
    uninstalling) printf '卸载中' ;;
    uninstalled) printf '已卸载' ;;
    superseded) printf '已被替代' ;;
    '') printf '未知' ;;
    *) printf '%s' "$1" ;;
  esac
}

# pod_progress —— 用户可读的 Pod 进度：就绪 x/y + 未就绪原因（有则带）。
pod_progress() {
  local total ready
  total="$(printf '%s' "${PODS_JSON}" | jq 'length' 2>/dev/null || printf 0)"
  ready="$(printf '%s' "${PODS_JSON}" | jq '[.[]? | select(.ready == true)] | length' 2>/dev/null || printf 0)"
  if [ "${total}" -eq 0 ]; then
    printf 'Pod 信息尚未上报'
  else
    printf 'Pod 已就绪 %s/%s' "${ready}" "${total}"
    [ -n "${PODS_HINT:-}" ] && printf '（未就绪原因：%s）' "${PODS_HINT}"
  fi
}

queue_hint() {
  [ -n "${QUEUE_JSON:-}" ] && [ "${QUEUE_JSON}" != "null" ] || return 0
  printf '%s' "${QUEUE_JSON}" | jq -r '
    def st_cn:
      if . == "queued" then "排队中"
      elif . == "blocked" then "已阻塞"
      elif . == "running" then "运行中"
      elif . == "completed" then "已完成"
      else . end;
    (.status // "") as $st |
    (.position // 0) as $pos |
    (.waiting_seconds // null) as $wait |
    (if $st != "" then
       "；队列 " + ((.name // "") | if . == "" then "未知" else . end) + "：" + ($st | st_cn)
       + (if ($pos > 0) or ($wait != null) then
            "（"
            + (if $pos > 0 then "第 " + ($pos | tostring) + " 位" else "" end)
            + (if ($pos > 0) and ($wait != null) then "，" else "" end)
            + (if $wait != null then "已等 " + (($wait | floor) | tostring) + " 秒" else "" end)
            + "）"
          else "" end)
       + "；队列水位：待入队 " + ((.pending // 0) | tostring) + " / 排队中 " + ((.inqueue // 0) | tostring) + " / 运行中 " + ((.running // 0) | tostring)
     else
       "；队列水位：等待 " + ((.pending // 0) | tostring) + " / 排队 " + ((.inqueue // 0) | tostring) + " / 运行 " + ((.running // 0) | tostring)
     end)
    + (if ((.block_reason // "") | length) > 0 then "；阻塞原因：" + .block_reason else "" end)
  ' 2>/dev/null || true
}

# queue_signature —— 稳定队列指纹（去掉 observed_at，避免只因抓取时间变化而重复打日志）。
queue_signature() {
  [ -n "${QUEUE_JSON:-}" ] && [ "${QUEUE_JSON}" != "null" ] || return 0
  printf '%s' "${QUEUE_JSON}" | jq -c 'del(.observed_at)' 2>/dev/null || printf '%s' "${QUEUE_JSON}"
}

# log_queue_update —— 队列信息发生变化时只打一条用户可读摘要（不刷屏、不含原始 JSON）；
# 无任务级队列信息时保持原有水位文案。原始字段/来源只进 raw/diagnostics.log。
log_queue_update() {
  local sig hint
  sig="$(queue_signature)"
  [ -n "${sig}" ] || return 0
  [ "${sig}" = "${LAST_QUEUE_LOG_KEY}" ] && return 0
  LAST_QUEUE_LOG_KEY="${sig}"
  hint="$(queue_hint)"
  hint="${hint#；}"
  [ -n "${hint}" ] && log "${hint}"
  diag "queue update: ${sig}"
}

# progress KEY MESSAGE —— 状态变化立即输出；同一状态按 PROGRESS_INTERVAL 输出心跳。
# 用户日志只给阶段、Pod/端点状态与已等待时长（不同步内部原始响应）。
progress() {
  local key="$1" msg="$2" now
  now="$(date +%s)"
  if [ "${key}" != "${LAST_PROGRESS_KEY}" ]; then
    LAST_PROGRESS_KEY="${key}"
    LAST_PROGRESS_AT="${now}"
    log "进度：${msg}（已等待 $(fmt_duration "$(elapsed)")）"
    diag "progress key=${key} msg=${msg} waited=$(elapsed)"
  elif [ $(( now - ${LAST_PROGRESS_AT:-0} )) -ge "${PROGRESS_INTERVAL}" ]; then
    LAST_PROGRESS_AT="${now}"
    log "仍在等待：${msg}（已等待 $(fmt_duration "$(elapsed)")）"
    diag "heartbeat key=${key} msg=${msg} waited=$(elapsed)"
  fi
}

classify_release() {  # 前提：parse_release 已执行
  case "${GENET_STATUS}" in
    failed|superseded|uninstalling|uninstalled)
      # D-47：Genet 终态失败折叠为 blocked（平台五值没有 deploy failed 子态）。
      diag "release terminal failure status=${GENET_STATUS} description=${REL_DESC:-${EP_MSG}} releaseName=${RELEASE_NAME} endpoint=${ENDPOINT_STATUS} (D-47)"
      finish 1 blocked "部署未完成：Genet 报告部署状态为 $(status_cn "${GENET_STATUS}")" \
        DEPLOY_BLOCKED blocked "部署未完成：Genet 报告部署状态为 ${GENET_STATUS}${REL_DESC:+（${REL_DESC}）}。" \
        "release_${GENET_STATUS}" "请检查部署配置（values）和集群资源；修正后重试任务，或联系平台管理员查看 Genet 部署详情。"
      ;;
  esac
  case "${ENDPOINT_STATUS}" in
    blocked)
      diag "endpoint blocked message=${EP_MSG} releaseName=${RELEASE_NAME}"
      finish 1 blocked "部署未完成：Genet 将服务端点标记为不可用" \
        DEPLOY_BLOCKED blocked "部署未完成：服务端点被 Genet 标记为不可用${EP_MSG:+：${EP_MSG}}。" \
        "endpoint_blocked" "请检查服务端口配置与资源配额；修正后重试任务。"
      ;;
    ready)
      if [ "${GENET_STATUS}" = "deployed" ] && [ -n "${EP_URL}" ]; then
        # 就绪两根轴（D-45）。AG_SERVED_MODEL_NAME 优先级：
        #   callInfo.model（非 release 兜底时）→ roles 脚本体 --served-model-name（启发式）→ 描述 model → releaseName。
        # 队列状态在就绪瞬间会从 queued/blocked 变成 running；最后一次定期抓取可能还是
        # 就绪前的旧值。收尾前补一次 best-effort 刷新，避免成功快照仍显示“排队中”。
        fetch_queue
        log_queue_update
        note_queue_done
        local model_src="genet"
        if [ "${EP_MODEL}" = "${RELEASE_NAME}" ] && [ -n "${SERVED_NAME}" ]; then
          EP_MODEL="${SERVED_NAME}"; model_src="spec(script served-model-name)"
        fi
        [ -n "${EP_MODEL}" ] || { EP_MODEL="${SPEC_MODEL}"; model_src="spec"; }
        [ -n "${EP_MODEL}" ] || { EP_MODEL="${RELEASE_NAME}"; model_src="release_name"; }
        write_exports "${EP_URL}" "${EP_MODEL}" "${MODEL_PATH}"
        log "部署成功：服务地址 ${EP_URL}；模型 ${EP_MODEL}；模型路径 ${MODEL_PATH:-未解析到}。"
        log "说明：地址已可解析，服务是否真正可用由后续预检步骤判断。"
        diag "ready status=deployed endpoint.status=ready model_source=${model_src} releaseName=${RELEASE_NAME} D-45"
        finish 0 ready "服务已就绪，地址已解析；可用性由后续预检判断。" "" "" "" "" ""
      fi
      set_phase deploying "服务端点已就绪，等待发布完成（当前发布状态：$(status_cn "${GENET_STATUS}")）"
      progress "endpoint_ready_wait_release:${GENET_STATUS}" "服务端点已就绪，等待发布完成（当前发布状态：$(status_cn "${GENET_STATUS}")）"
      return 0
      ;;
  esac
  case "${GENET_STATUS}" in
    pending-*)
      if pods_unscheduled; then
        set_phase queued "等待调度：尚未分配节点，Pod 还未开始运行"
        # 队列摘要由 log_queue_update 在队列信息变化时单独输出一条；进度心跳不再重复携带，
        # 避免同一队列水位每个心跳刷屏（queue_signature 不含 observed_at）。
        progress "queued:${GENET_STATUS}:${PODS_JSON}:${PODS_HINT}" \
          "等待集群调度资源，尚未分配节点（$(pod_progress)）"
      else
        set_phase deploying "正在创建和启动 Pod：$(pod_progress)"
        progress "pods:${GENET_STATUS}:${PODS_JSON}:${PODS_HINT}" "服务正在启动，$(pod_progress)"
      fi ;;
    deployed)
      # deployed + endpoint pending **不可**当 ready（D-45 / 映射表 #8）。
      set_phase deploying "服务已部署，等待服务端点就绪：$(pod_progress)"
      progress "endpoint_wait:${ENDPOINT_STATUS:-pending}:${PODS_JSON}:${PODS_HINT}" \
        "服务已部署，正在等待服务端点就绪：$(pod_progress)${EP_MSG:+；Genet 提示：$(printf '%s' "${EP_MSG:-}" | cut -c1-160)}"
      # issue #244：deployed 但 endpoint 长时间 pending ≈ values 缺 service.role/HTTP
      # 端口（Genet 没有可暴露的 Service 就永远不会 ready）。轮询原本全程静默，
      # 只能靠翻日志判断卡住——这里做节流告警（首报 10 分钟、之后每 5 分钟一条）。
      if [ "${ENDPOINT_STATUS:-pending}" != "ready" ]; then
        w=$(( $(date +%s) - START ))
        if [ "${w}" -ge 600 ] && [ "$(( w - ${EP_WARN_AT:-0} ))" -ge 300 ]; then
          EP_WARN_AT="${w}"
          log "提示：服务已部署 $(fmt_duration "${w}")，但服务端点仍未就绪；请确认部署配置已声明 service.role 和 HTTP 端口，并检查资源配额是否充足。"
          diag "endpoint still ${ENDPOINT_STATUS:-pending} after ${w}s; release deployed; check service.role/http ports (issue #244)"
        fi
      fi ;;
    *)
      set_phase deploying "正在等待部署完成（当前发布状态：$(status_cn "${GENET_STATUS}")）"
      progress "wait:${GENET_STATUS}" "正在等待部署完成（当前发布状态：$(status_cn "${GENET_STATUS}")）" ;;
  esac
}

# --- 终止信号（C-6.1 的 runner 侧，#361）---------------------------------------
# 平台取消/超时/跳过 = 删 Job；kubelet 对容器 PID1 发 SIGTERM，宽限期后 SIGKILL。PID1 必须
# 装 trap：先**原子写终态**（phase=blocked，保留最后阶段/已等待时长/终止原因/下一步），
# 再退出 143。OOMKilled 等 SIGKILL 不可捕获——由平台按 K8s 事实收口并覆盖归档快照。
# 信号本身不携带取消/超时原因：可观测事实只有耗时是否已到部署窗口；更细的归因（用户取消/
# 平台超时/Job 被删除/外部终止）由平台在终态收口时按已知事实覆盖归档快照。
TERM_HANDLED=0
on_term() {
  local sig="${1:-TERM}"
  if [ "${TERM_HANDLED}" = "1" ]; then
    exit 143
  fi
  TERM_HANDLED=1
  local waited phase_cn msg rcode legacy rc nextact
  waited="$(elapsed)"
  phase_cn="$(case "${LAST_PHASE}" in
    queued) printf '排队等待调度' ;;
    accepted) printf '等待 Genet 创建部署资源' ;;
    deploying) printf '启动和等待服务就绪' ;;
    blocked) printf '准备收尾' ;;
    ready) printf '已就绪' ;;
    *) printf '%s' "${LAST_PHASE}" ;;
  esac)"
  if [ "${waited}" -ge "${WINDOW}" ]; then
    rcode="platform_timeout"; legacy="timeout"
    msg="部署等待已超过部署窗口，被平台终止；服务未就绪。"
    nextact="请检查部署配置和集群资源后重试任务。"
  elif [ "${sig}" = "INT" ]; then
    rcode="interrupted"; legacy="blocked"
    msg="部署被中断信号终止（通常是用户取消）；服务未完成部署。"
    nextact="如仍需部署，请重新提交任务。"
  else
    rcode="terminated"; legacy="blocked"
    msg="部署收到终止信号（常见于任务取消、平台超时或 Job 被删除/外部终止）；服务未完成部署。"
    nextact="请在任务事件中确认终止原因；如仍需部署，请重新提交任务。"
  fi
  diag "signal=SIG${sig} last_phase=${LAST_PHASE} waited_seconds=${waited} window=${WINDOW} releaseName=${RELEASE_NAME} reason_code=${rcode}"
  log "部署已终止：${msg}最后阶段：${phase_cn}；已等待 $(fmt_duration "${waited}")。建议：${nextact}"
  write_state blocked "部署已终止（最后阶段：${phase_cn}；等待 $(fmt_duration "${waited}")）：${msg}" \
    DEPLOY_BLOCKED "${legacy}" "${msg}" "${rcode}" "${nextact}"
  rc=143
  [ "${sig}" = "INT" ] && rc=130
  exit "${rc}"
}
trap 'on_term TERM' TERM
trap 'on_term INT' INT

# --- 幂等拉起（§9.3 第 2 步）----------------------------------------------------
POLL_INTERVAL="${FAST_INTERVAL}"
backoff() { # 指数退避：快速窗之后 interval 翻倍至上限
  if [ "$(( $(date +%s) - START ))" -ge "${FAST_WINDOW}" ]; then
    POLL_INTERVAL=$(( POLL_INTERVAL * 2 ))
    if [ "${POLL_INTERVAL}" -gt "${SLOW_INTERVAL}" ]; then
      POLL_INTERVAL="${SLOW_INTERVAL}"
    fi
  fi
  return 0
}
nap() { # 睡眠不超过窗口剩余；`sleep & wait` 让 TERM 信号立刻打断（取消即退）
  local s="${POLL_INTERVAL}" left; left="$(window_left)"
  [ "${s}" -gt "${left}" ] && s="${left}"
  [ "${s}" -lt 1 ] && s=1
  sleep "${s}" &
  wait $!
}

# 先落状态再发起任何 Genet 调用（POST 超时不代表没创建；execution §9.2）。
write_state queued "已读取部署配置，正在准备提交部署申请" "" "" ""

ACCEPTED_AT=""          # 非空 = 已进入轮询资格（受理或恢复）
POLL_N=0

while :; do
  if window_expired; then
    # 超窗（AG_DEPLOY_TIMEOUT 缺省 259200s，K-6）：排队计入窗口。
    # 超窗归类（文档三方口径，D-47/§7.5）：DEPLOY_BLOCKED(reason=timeout) → 平台映射
    # service_unavailable（可重试）；DEPLOY_FAILED 仅保留给 Genet 调用本身失败。
    diag "timeout window=${WINDOW}s waited=$(elapsed)s last_phase=${LAST_PHASE} releaseName=${RELEASE_NAME}"
    finish 1 blocked "部署超时：服务在部署窗口内仍未就绪。" \
      DEPLOY_BLOCKED timeout "部署超时：已等待 $(fmt_duration "$(elapsed)")，服务仍未就绪。" \
      "deploy_timeout" "请检查部署配置（values）、资源配额和集群状态后重试任务。"
  fi

  if [ -z "${ACCEPTED_AT}" ]; then
    # ---- 幂等拉起前置：先 GET（恢复场景直接进轮询）----
    CODE="$(genet_request GET "/api/open/helm/releases/${RELEASE_NAME}")"
    case "${CODE}" in
      200)
        parse_release
        ACCEPTED_AT="$(date +%s)"
        diag "recovered existing release status=${GENET_STATUS} namespace=${NAMESPACE} releaseName=${RELEASE_NAME}"
        log "检测到已有部署记录，继续跟踪部署进度。"
        classify_release
        check_post_queue_timeout "$(queue_done_elapsed)"
        ;;
      404)
        # 未存在 → POST（noWait=true 恒真：timeoutSec 是 helm --wait deadline，排队会误判 failed，§9.2）。
        diag "GET 404 (release missing) -> POST /api/open/helm/uc-packages/${PACKAGE_TYPE}/releases noWait=true releaseName=${RELEASE_NAME}"
        log "正在提交部署申请…"
        jq -n --arg rn "${RELEASE_NAME}" --rawfile values "${PARAMS_FILE}" --arg tp "${TEMPLATE_PATH}" \
          '{releaseName:$rn, noWait:true, values:$values}
           + (if $tp != "" then {templatePath:$tp} else {} end)' \
          > "${RAW}/post-body.json" 2>/dev/null || \
          finish 2 blocked "无法构造部署申请，部署未开始。" DEPLOY_FAILED invalid_input \
            "无法构造部署申请，部署未开始。" "request_build_failed" "请检查部署配置后重新提交任务。"
        CODE="$(post_release)"
        case "${CODE}" in
          202)
            NAMESPACE="$(jq -r '(.namespace // "") | tostring' "${RAW}/body.json" 2>/dev/null || printf '')"
            ACCEPTED_AT="$(date +%s)"
            diag "POST 202 accepted namespace=${NAMESPACE} releaseName=${RELEASE_NAME} package_type=${PACKAGE_TYPE}"
            log "部署申请已提交，等待 Genet 创建部署资源。"
            set_phase accepted "部署申请已提交，等待 Genet 创建部署资源"
            progress "accepted" "部署申请已提交，等待 Genet 创建部署资源"
            ;;
          400|409)
            MSG="$(genet_err_msg)"
            case "${MSG}" in
              *"already has protected metadata"*)
                # 同名已存在（Genet 同名再 POST → 400，不是幂等成功；§9.2）→ 视为已存在，进轮询。
                diag "POST ${CODE} release already has protected metadata -> treat as recovered releaseName=${RELEASE_NAME}"
                log "检测到已有部署记录，继续跟踪部署进度。"
                ACCEPTED_AT="$(date +%s)"
                set_phase accepted "检测到已有部署记录，继续跟踪部署进度"
                progress "accepted" "检测到已有部署记录，继续跟踪部署进度"
                ;;
              *)
                # 其他 400：GET 复核当幂等成功；复核仍 404 = 请求被真拒。
                local_code="$(genet_request GET "/api/open/helm/releases/${RELEASE_NAME}")"
                case "${local_code}" in
                  200)
                    parse_release
                    diag "POST ${CODE} rejected (${MSG}) but recheck GET 200 -> treat as recovered releaseName=${RELEASE_NAME}"
                    log "检测到已有部署记录，继续跟踪部署进度。"
                    ACCEPTED_AT="$(date +%s)"
                    classify_release
                    check_post_queue_timeout "$(queue_done_elapsed)"
                    ;;
                  404)
                    diag "POST ${CODE} rejected: ${MSG}; recheck GET 404; releaseName=${RELEASE_NAME} package_type=${PACKAGE_TYPE}"
                    finish 1 blocked "部署申请被 Genet 拒绝。" \
                      DEPLOY_FAILED genet_rejected "部署申请被 Genet 拒绝（HTTP ${CODE}）${MSG:+：${MSG}}。" \
                      "genet_rejected" "请检查部署配置（values）和 package_type 是否符合 Genet 要求，修正后重新提交任务。"
                    ;;
                  *)
                    diag "POST ${CODE} (${MSG}); recheck GET ${local_code}; state unknown -> poll with 404 grace releaseName=${RELEASE_NAME}"
                    log "部署申请状态暂未确认，正在继续确认部署进度。"
                    ACCEPTED_AT="$(date +%s)"
                    set_phase accepted "部署申请状态暂未确认，正在继续确认部署进度"
                    progress "accepted" "部署申请状态暂未确认，正在继续确认部署进度"
                    ;;
                esac
                ;;
            esac
            ;;
          401|403)
            finish_genet_denied "${CODE}" "部署申请"
            ;;
          000|5*)
            # 超时 / 5xx：**不得断定未创建**（202 后台异步，R-G:320）→ 按受理处理进轮询。
            diag "POST ${CODE} curl_rc=$(curl_rc) curl_err=$(curl_err_msg) genet_err=$(genet_err_msg) -> outcome unknown, poll with 404 grace"
            log "提交部署申请时 Genet 暂时不可用或响应超时；将继续确认部署是否已创建，不会直接判定失败。"
            ACCEPTED_AT="$(date +%s)"
            set_phase accepted "部署申请状态暂未确认，正在继续确认部署是否已创建"
            progress "accepted" "部署申请状态暂未确认，正在继续确认部署是否已创建"
            ;;
          *)
            GENET_MSG="$(genet_err_msg)"
            diag "POST unexpected HTTP ${CODE}: ${GENET_MSG}"
            finish 1 blocked "部署申请未成功：Genet 返回未预期的响应（HTTP ${CODE}）。" \
              DEPLOY_FAILED genet_call_failed "部署申请未成功：Genet 返回未预期的响应（HTTP ${CODE}）${GENET_MSG:+：${GENET_MSG}}。" \
              "genet_call_failed" "请稍后重试任务；若持续出现，请联系平台管理员检查 Genet 服务。"
            ;;
        esac
        ;;
      401|403)
        finish_genet_denied "${CODE}" "部署记录查询"
        ;;
      *)
        # 5xx / 连接失败 / 其他：瞬态，重试 GET（不盲 POST——release 可能已存在）。
        diag "GET ${CODE} before POST curl_rc=$(curl_rc) curl_err=$(curl_err_msg) genet_err=$(genet_err_msg) -> transient, retry"
        set_phase queued "暂时无法连接 Genet，正在自动重试"
        progress "connecting:${CODE}" "正在连接 Genet 并确认部署申请状态（暂时失败，将自动重试）"
        # 重启恢复后 ACCEPTED_AT 为空：即使 release GET 持续失败，也要按恢复的锚点
        # 检查 post-queue 截止时间（不能一直拖到总窗口）。
        check_post_queue_timeout "$(queue_done_elapsed)"
        backoff; nap
        continue
        ;;
    esac
  else
    # ---- 轮询（单飞）----
    POLL_N=$(( POLL_N + 1 ))
    if [ $(( POLL_N % 5 )) -eq 1 ]; then fetch_queue; log_queue_update; note_queue_done; fi   # 低频队列观测（每 5 轮，best-effort）
    CODE="$(genet_request GET "/api/open/helm/releases/${RELEASE_NAME}")"
    case "${CODE}" in
      200)
        parse_release
        classify_release
        check_post_queue_timeout "$(queue_done_elapsed)"
        ;;
      404)
        if [ -n "${ACCEPTED_AT}" ] && [ "$(( $(date +%s) - ACCEPTED_AT ))" -le "${GRACE}" ]; then
          set_phase accepted "部署申请已提交，等待 Genet 创建部署资源"
          progress "not_visible" "部署申请已提交，等待 Genet 创建部署资源"
          check_post_queue_timeout "$(queue_done_elapsed)"
        else
          # issue #315A：真实原因必须进 failure.message——POST 被栅栏/5xx 拒过时，
          # 「404 beyond grace」只是表象，不带 POST 上下文极易误判成「Genet 没收到请求」。
          POST_ERR_CONTEXT="$(post_err_context)"
          diag "GET 404 beyond ${GRACE}s grace; releaseName=${RELEASE_NAME} accepted_at=${ACCEPTED_AT} post_err=${POST_ERR_CONTEXT}"
          finish 1 blocked "部署失败：Genet 未能找到已提交的部署申请。" \
            DEPLOY_FAILED release_not_visible "提交部署申请后，Genet 未能在等待时间内查到该部署（可能未被受理或 Genet 内部异常）。${POST_ERR_CONTEXT:+ 提交时的错误：${POST_ERR_CONTEXT}}" \
            "release_not_visible" "请稍后重试任务；若持续出现，请联系平台管理员检查 Genet 服务状态。"
        fi
        ;;
      401|403)
        finish_genet_denied "${CODE}" "部署状态查询"
        ;;
      *)
        # 5xx / 000 / 其他 4xx：瞬态，不得断定失败，继续轮询到窗口用尽。
        diag "GET ${CODE} curl_rc=$(curl_rc) curl_err=$(curl_err_msg) genet_err=$(genet_err_msg) -> transient, keep polling"
        set_phase "${LAST_PHASE}" "与 Genet 通信暂时失败，正在自动重试（部署未被判定失败）"
        progress "transient:${LAST_PHASE}" "与 Genet 通信暂时失败，正在自动重试（部署未被判定失败）"
        check_post_queue_timeout "$(queue_done_elapsed)"
        ;;
    esac
  fi

  backoff
  nap
done

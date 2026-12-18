#!/bin/bash
# =============================================================================
# service-deploy 内置 Runner 冒烟测试（stub Genet，不依赖真实集群 / genet-local）
#
# 覆盖路径（execution §9.3 / 任务验收）：
#   S1 ready           ：GET 404 → POST 202 → 轮询 → deployed+endpoint ready
#                        → exports 四件套 + deploy-state phase=ready，exit 0
#   S2 幂等恢复        ：GET 200（release 已存在）→ 直接轮询，绝不重发 POST
#   S3 POST 400 冲突   ：GET 404 → POST 400(protected metadata) → GET 复核当幂等成功
#                        → 404 宽限窗内 accepted → 可见后 ready
#   S4 blocked（helm） ：release failed（D-47 折叠）→ DEPLOY_BLOCKED，exit 1
#   S5 blocked（endpoint）：deployed 但 endpoint.status=blocked → DEPLOY_BLOCKED，exit 1
#   —   S6 窗口用尽        ：Genet 不可达/未就绪 + AG_DEPLOY_TIMEOUT 用尽 → DEPLOY_BLOCKED(timeout)，exit 1
#   S7 缺部署描述      ：三通道皆无 → 退出码 2（§5.3/§5.8）
#   S8 空部署描述      ：values/templatePath 全空 → 退出码 2（参数预检，不发请求）
#   S11 旧 env 显式 block：AG_DEPLOY_PRECHECK=block 被忽略（1.0.12 起恒 warn-only，#306）
#   S12 roles 无 ports  ：WARN 不拦截，继续部署（#306：预检没有拦截权）
#   S13 嵌套 role 诱饵  ：values-check 精确告警（docker）；native 启发式误放行（记录在案）
#   S14 缺 service.role ：WARN 继续部署（issue #303）
#   S15 无缩进块序列    ：values-check 正常解析，不误杀（issue #303）
#   S17 锚点/别名       ：values-check ok=false → 回退启发式（issue #303）
#   S19 锚点+声明 Ascend910：回退启发式必须 exit 0（回归 #306A 的静默 exit 1）
#   S20 files 字面量 \n：YAML 双引号标量脚本体提取 MODEL_PATH（issue #306C）
#   S21 identity 块     ：deploy-state 落盘 task/attempt/runner/submitted_by/user_label（issue #310）
#   S22 资源上限体检    ：limits.memory 超阈值 + /dev/shm 超半 → WARN 不拦（issue #310）
#   S23 栅栏 500 重试   ：Genet namespace identity fence → 退避重试后成功（issue #315A）
#   S24 model_path 回显 ：失败终态也写 deploy-state.model_path（含来源），日志带值（issue #315B）
#   S25 简易解析器      ：脚本体变量名无关（WEIGHTS）→ script_parse（docker；issue #315 增强）
#   S26 权威 release 名 ：AG_DEPLOY_RELEASE_NAME 优先（issue #334；防重试漂移）
#   S35 任务级队列 (queued)：/api/open/queue/services 命中 → 真实位次/状态/阻塞原因/条件
#                       入 deploy-state.queue，用户日志有简洁摘要（原始字段只在 raw/）
#   S36 任务级队列状态更新：排队中 → 运行中（item 变化只打一条摘要，不刷屏）
#   S37 services 404 降级：旧 Genet（只有旧 /queue 形状）→ 只留水位，position null
#   S38 services 500 降级：任务级不可用 → 保留全局水位与 queueName/poolType，不判失败
#   S39 services 200 但无本任务 item：不跨 release 复用别人的位次，position null
#   S40 旧 /queue 形状 + 新 services：任务级字段仍能合并，计数仍取全局水位
#   S41 ready 瞬间队列切 running：收尾补取队列，成功快照不停在 queued
#   S42 POST 403 策略/资源拒绝：DEPLOY_FAILED/genet_rejected，保留原文，下一步查队列/节点/策略（#377）
#   S43 POST 403 凭据错误：仍归 genet_auth_failed，退出 2，下一步检查 API Key（#377）
#   S44 GET 403 策略/资源拒绝：同 S42（不误报认证，不发 POST）（#377）
#   S45 GET 403 凭据错误：仍归 genet_auth_failed，退出 2（#377）
#   S46 GET 401（错误 API Key）：仍归 genet_auth_failed，退出 2（#377 回归）
#   S47 一直 queued 超过阈值：不启动 post-queue 计时（#394）
#   S48 queued→running 后超过阈值仍未 ready：post_queue_not_ready，早于总窗口（#394）
#   S49 running 后 /queue/services 500：计时锚点保留，不重置/不延后（#394）
#   S50 running 后任务项消失：计时锚点保留（#394）
#   S51 旧 Genet 无 /queue/services 或 item 缺失：不启动 post-queue 计时（#394）
#   S52 阈值内 ready：正常成功，不误报（#394）
#   S53 AG_DEPLOY_POST_QUEUE_TIMEOUT=0/off：关闭，保持旧行为（#394）
#   S54 总窗口先耗尽：仍按 deploy_timeout 收口，不被 post-queue 覆盖（#394）
#   S55 重启恢复 queue_done_at：jq 正确解析旧锚点且不覆盖（#394 评审）
#   S56 重启恢复后 release GET 持续失败：仍按 post-queue 截止时间收口（#394 评审）
#
# 每个 case 断言 deploy-state.json：
#   1. python -c "import json;json.load(...)" 可解析（任务验收口径）；
#   2. tests/validate_deploystate.py 通过（逐条对齐 deploystate.Parse/validate）。
#
# 运行方式（自动选择）：
#   - native：宿主机有 bash+curl+jq（jq>=1.6，--rawfile）→ 直接跑 run.sh；
#   - docker：否则构建 build/Dockerfile（argus-service-deploy:dev）并在容器内跑
#     （容器经 host.docker.internal 访问宿主上的 stub）。
# 用法：bash runners/service-deploy/tests/run_tests.sh
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
DEPLOY_DIR="$(cd "${HERE}/.." && pwd)"
DEPLOY_IMAGE="${DEPLOY_IMAGE:-argus-service-deploy:dev}"
TOKEN="stub-genet-key"

# ---- 依赖与模式 --------------------------------------------------------------
# 注意：Windows 的 python3 可能是 Microsoft Store 别名（存在但不可用），必须实际验证。
PY=""
for cand in python python3 py; do
  cand_path="$(command -v "${cand}" 2>/dev/null || true)"
  if [ -n "${cand_path}" ] && "${cand_path}" -c "import json" >/dev/null 2>&1; then PY="${cand_path}"; break; fi
done
[ -n "${PY}" ] || { echo "需要可用的 python（stub 与断言用）"; exit 1; }
HAVE_JQ=0; HAVE_CURL=0
command -v jq   >/dev/null 2>&1 && HAVE_JQ=1
command -v curl >/dev/null 2>&1 && HAVE_CURL=1
MODE=""
if [ "${HAVE_JQ}" -eq 1 ] && [ "${HAVE_CURL}" -eq 1 ]; then
  MODE="native"
elif command -v docker >/dev/null 2>&1; then
  MODE="docker"
else
  echo "需要（bash+curl+jq）原生运行，或 docker 运行；二者皆缺。" >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/svc-deploy-tests.XXXXXX")"
PASS=0; FAIL=0; STUB_PID=""; STUB_PORT=""

cleanup() {
  [ -n "${STUB_PID}" ] && kill "${STUB_PID}" 2>/dev/null
  rm -rf "${WORK}" 2>/dev/null
}
trap cleanup EXIT

ok()  { printf '  [PASS] %s\n' "$1"; PASS=$((PASS + 1)); }
bad() { printf '  [FAIL] %s\n' "$1"; FAIL=$((FAIL + 1)); }
check_eq() { # desc want got
  if [ "$3" = "$2" ]; then ok "$1"; else bad "$1（want=[$2] got=[$3]）"; fi
}
check_contains() { # desc needle haystack
  case "$3" in *"$2"*) ok "$1" ;; *) bad "$1（未包含 [$2]）" ;; esac
}

# jf FILE EXPR —— 用 python 当断言用 jq（宿主机可能没有 jq）
jf() {
  "${PY}" -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
x = eval(sys.argv[2])
if isinstance(x, (dict, list)):
    print(json.dumps(x, ensure_ascii=False))
elif x is None:
    print("null")
else:
    print(x)
' "$1" "$2" 2>/dev/null
}

start_stub() { # start_stub <case名> [stub 参数...]
  local case_name="$1"; shift
  "$PY" "${HERE}/stub_genet.py" --token "${TOKEN}" "$@" >"${WORK}/stub-${case_name}.log" 2>&1 &
  STUB_PID=$!
  STUB_PORT=""
  local i port
  for i in $(seq 1 50); do
    port="$(sed -n 's/^STUB_PORT=//p' "${WORK}/stub-${case_name}.log" | head -n 1)"
    if [ -n "${port}" ]; then STUB_PORT="${port}"; break; fi
    sleep 0.1
  done
  if [ -z "${STUB_PORT}" ]; then
    echo "stub 启动失败（case=${case_name}）"; cat "${WORK}/stub-${case_name}.log"; exit 1
  fi
  for i in $(seq 1 50); do
    curl -s -o /dev/null --max-time 1 "http://127.0.0.1:${STUB_PORT}/__counters" && break
    sleep 0.1
  done
}
stop_stub() { [ -n "${STUB_PID}" ] && kill "${STUB_PID}" 2>/dev/null && wait "${STUB_PID}" 2>/dev/null; STUB_PID=""; }

counters() { curl -s --max-time 3 "http://127.0.0.1:${STUB_PORT}/__counters"; }
counter()  { counters | "${PY}" -c 'import json,sys; print(json.load(sys.stdin)["counters"][sys.argv[1]])' "$1" 2>/dev/null; }

# releaseName 派生（与 run.sh / domain.ReleaseName 同式，断言确定性）
relname() { printf 'arg-%s' "$(printf '%s' "$1:$2" | sha256sum | cut -c1-12)"; }

BASE_URL=""   # runner 视角的 stub 地址（docker 用 host.docker.internal）

# run_deploy <case名> <params文件|空> <task_id> [KEY=VAL ...] —— 跑一次 runner，回传 RC
run_deploy() {
  local case_name="$1" params="$2" task_id="$3"; shift 3
  local out="${WORK}/${case_name}/out"
  mkdir -p "${out}"
  local rc=0
  if [ "${MODE}" = "docker" ]; then
    local args=(-e "AG_TASK_ID=${task_id}" -e "AG_ATTEMPT=1" -e "AG_RUNNER_SEQ=1"
                -e "AG_OUTPUT_DIR=/workspace/output"
                -e "AG_GENET_BASE_URL=${BASE_URL}" -e "GENET_API_KEY=${TOKEN}"
                -e "AG_DEPLOY_POLL_FAST_INTERVAL=1")
    local kv
    for kv in "$@"; do args+=(-e "${kv}"); done
    # Git Bash 下 -v /tmp/... 会被 MSYS 路径改写吞掉：统一转成 Windows 混合形式（C:/...）
    local out_host="${out}" params_host="${params}"
    if command -v cygpath >/dev/null 2>&1; then
      out_host="$(cygpath -m "${out}")"
      [ -n "${params_host}" ] && params_host="$(cygpath -m "${params_host}")"
    fi
    [ -n "${params_host}" ] && args+=(-v "${params_host}:/workspace/input/params.yaml:ro")
    # MSYS 自动路径转换会破坏挂载参数（容器写进被调包的目标）→ 仅对 docker run 禁用；
    # 挂载路径已用 cygpath -m 显式转成 Windows 形式，build 等其他 docker 调用不受影响。
    MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL="*" docker run --rm "${args[@]}" \
      -v "${out_host}:/workspace/output" "${DEPLOY_IMAGE}" || rc=$?
  else
    local envs=(AG_TASK_ID="${task_id}" AG_ATTEMPT=1 AG_RUNNER_SEQ=1 AG_OUTPUT_DIR="${out}"
                AG_GENET_BASE_URL="${BASE_URL}" GENET_API_KEY="${TOKEN}"
                AG_DEPLOY_POLL_FAST_INTERVAL=1)
    local kv
    for kv in "$@"; do envs+=("${kv}"); done
    [ -n "${params}" ] && envs+=(AG_PARAMS_FILE="${params}")
    env "${envs[@]}" bash "${DEPLOY_DIR}/run.sh" || rc=$?
  fi
  RUN_OUT_DIR="${out}"
  return "${rc}"
}

# assert_state <case名> <期望phase> <期望failure.code|none> —— json.load + Parse 等价校验
assert_state() {
  local case_name="$1" want_phase="$2" want_failure="$3"
  local f="${WORK}/${case_name}/out/deploy-state.json"
  if [ ! -s "$f" ]; then bad "${case_name}: deploy-state.json 缺失或为空"; return 1; fi
  # 任务验收口径：python -c "import json;json.load(...)" 可解析（路径走 argv，勿内嵌字符串——
  # 内嵌时 Git Bash 的 MSYS 路径转换不会生效，Windows python 会打不开 /tmp/... 形态的路径）。
  if "${PY}" -c "import json,sys;json.load(open(sys.argv[1],encoding='utf-8'))" "$f" >/dev/null 2>&1; then
    ok "${case_name}: deploy-state.json 可被 json.load 解析"
  else
    bad "${case_name}: deploy-state.json 不是合法 JSON"
  fi
  local vout; vout="$("${PY}" "${HERE}/validate_deploystate.py" "$f" 2>&1)"
  if [ $? -eq 0 ]; then ok "${case_name}: ${vout}"; else bad "${case_name}: ${vout}"; fi
  check_eq "${case_name}: phase=${want_phase}" "${want_phase}" "$(jf "$f" 'd["phase"]')"
  local got_failure
  got_failure="$(jf "$f" '(d.get("failure") or {}).get("code", "none")')"
  check_eq "${case_name}: failure.code=${want_failure}" "${want_failure}" "${got_failure}"
}

echo "== service-deploy 冒烟测试（mode=${MODE}）=="

if [ "${MODE}" = "docker" ]; then
  echo "-- 构建 ${DEPLOY_IMAGE}（build/Dockerfile，上下文=Runner 根目录）"
  # Git Bash（MSYS）会把 /d/... 形态的路径改写进 docker 参数——构建上下文同样要用
  # Windows 混合形式（与下方 run 阶段的 cygpath 处理同因，实测 /mnt/d/... 会被 docker 拒绝）。
  local_deploy_dir="${DEPLOY_DIR}"
  if command -v cygpath >/dev/null 2>&1; then local_deploy_dir="$(cygpath -m "${DEPLOY_DIR}")"; fi
  if ! docker build -q -f "${DEPLOY_DIR}/build/Dockerfile" -t "${DEPLOY_IMAGE}" "${local_deploy_dir}" >/dev/null 2>&1; then
    echo "   默认源构建失败，改用清华 apk 镜像重试（网络环境旋钮 APK_MIRROR）"
    docker build -q --build-arg APK_MIRROR=https://mirrors.tuna.tsinghua.edu.cn/alpine \
      -f "${DEPLOY_DIR}/build/Dockerfile" -t "${DEPLOY_IMAGE}" "${local_deploy_dir}" >/dev/null || {
      echo "镜像构建失败"; exit 1; }
  fi
fi

# ---- 部署描述 fixture（Genet 部署描述原文；values 透传）------------------------
PARAMS="${WORK}/params.yaml"
cat > "${PARAMS}" <<'EOF'
# Genet 部署描述（原文透传为 values）
replicaCount: 1
model: Qwen3-32B
model_path: /models/Qwen3-32B
package_type: stack
service:
  role: mock-llm
  type: ClusterIP
  port: 18080
EOF
EMPTY_PARAMS="${WORK}/params-empty.yaml"
: > "${EMPTY_PARAMS}"

# ============== S1 ready ==============
echo "-- S1 ready：POST 202 → 轮询 → ready（exports 四件套）"
CASE="s1"; start_stub "${CASE}" --ready-after 0 --queue-services 404 --legacy-queue
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
RN="$(relname t-s1 1)"
run_deploy "${CASE}" "${PARAMS}" "t-s1" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S1: exit=0" "0" "${RC}"
E="${RUN_OUT_DIR}/exports.env"
for k in AG_SERVED_URL AG_SERVED_MODEL_NAME AG_MODEL_PATH AG_DEPLOY_REF; do
  grep -q "^${k}=" "${E}" 2>/dev/null && ok "S1: exports.env 含 ${k}" || bad "S1: exports.env 缺 ${k}"
done
check_eq "S1: AG_SERVED_URL（Genet 返回值原样）" \
  "http://${RN}-mock-llm.argus-svc.svc:18080/v1" "$(sed -n 's/^AG_SERVED_URL=//p' "${E}" 2>/dev/null)"
check_eq "S1: AG_SERVED_MODEL_NAME" "Qwen3-32B" "$(sed -n 's/^AG_SERVED_MODEL_NAME=//p' "${E}" 2>/dev/null)"
check_eq "S1: AG_MODEL_PATH（描述字段）" "/models/Qwen3-32B" "$(sed -n 's/^AG_MODEL_PATH=//p' "${E}" 2>/dev/null)"
check_eq "S1: AG_DEPLOY_REF（ns/releaseName）" "argus-svc/${RN}" "$(sed -n 's/^AG_DEPLOY_REF=//p' "${E}" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S1: deploy-state.release_name" "${RN}" "$(jf "$F" 'd["release_name"]')"
check_eq "S1: deploy-state.genet_status=deployed" "deployed" "$(jf "$F" 'd["genet_status"]')"
check_eq "S1: deploy-state.endpoint_status=ready" "ready" "$(jf "$F" 'd["endpoint_status"]')"
check_eq "S1: 旧 Genet 降级时 queue.position 为 null" "null" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S1: 旧队列水位保留 pending|inqueue|running=3|1|2" "3|1|2" \
  "$(jf "$F" 'str(d["queue"]["pending"])+"|"+str(d["queue"]["inqueue"])+"|"+str(d["queue"]["running"])')"
check_eq "S1: 旧 Genet 降级不编造 status" "null" "$(jf "$F" 'd["queue"].get("status")')"
check_eq "S1: 旧水位来源标识" "genet:/api/open/queue" "$(jf "$F" 'd["queue"].get("source")')"
check_eq "S1: deploy-state.exports 与 exports.env 四件套一致" "4" "$(jf "$F" 'len(d["exports"])')"
check_contains "S1: label_selector" "helm-release-name=${RN}" "$(jf "$F" 'd["label_selector"]')"
check_eq "S1: deploy-state pods[0].phase 原样保留 Genet 的 Running" "Running" "$(jf "$F" 'd["pods"][0]["phase"]')"
check_eq "S1: POST 恰好 1 次" "1" "$(counter post_install)"
stop_stub

# ============== S2 幂等恢复（GET 200，不重发 POST）==============
echo "-- S2 幂等恢复：release 已存在（GET 200）→ 直接轮询，绝不 POST"
CASE="s2"; RN="$(relname t-s2 1)"
start_stub "${CASE}" --preinstall "${RN}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s2" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S2: exit=0" "0" "${RC}"
check_eq "S2: 未发 POST（幂等恢复）" "0" "$(counter post_install)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S3 POST 400 冲突 → GET 复核幂等 ==============
echo "-- S3 POST 400(protected metadata) → GET 复核当幂等 → 宽限窗后 ready"
CASE="s3"; RN="$(relname t-s3 1)"
start_stub "${CASE}" --preinstall "${RN}" --delayed-visible 4
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s3" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S3: exit=0" "0" "${RC}"
check_eq "S3: POST 恰好 1 次（400 后不再重发）" "1" "$(counter post_install)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S4 blocked（helm failed，D-47 折叠）==============
echo "-- S4 blocked：release failed → DEPLOY_BLOCKED"
CASE="s4"; start_stub "${CASE}" --fail-after 3
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
RN="$(relname t-s4 1)"
run_deploy "${CASE}" "${PARAMS}" "t-s4" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S4: exit=1" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S4: genet_status=failed（原值保留）" "failed" "$(jf "$F" 'd["genet_status"]')"
check_contains "S4: failure.message 中文可读" "部署未完成" "$(jf "$F" 'd["failure"]["message"]')"
check_eq "S4: failure.reason_code=release_failed（机器原码）" "release_failed" "$(jf "$F" 'd["failure"]["reason_code"]')"
check_eq "S4: deploy-state pods[0].phase 原样保留 Genet 的 Failed" "Failed" "$(jf "$F" 'd["pods"][0]["phase"]')"
check_contains "S4: failure.next_action 给出下一步建议" "重试" "$(jf "$F" 'd["failure"]["next_action"]')"
check_contains "S4: 诊断日志保留 releaseName/Genet 原文" "${RN}" "$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
stop_stub

# ============== S5 blocked（endpoint.status=blocked）==============
echo "-- S5 blocked：deployed 但 endpoint blocked → DEPLOY_BLOCKED"
CASE="s5"; start_stub "${CASE}" --ready-after 1 --endpoint-blocked
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s5" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S5: exit=1" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S5: genet_status=deployed 且 endpoint_status=blocked" "deployed|blocked" \
  "$(jf "$F" 'd["genet_status"]+"|"+d["endpoint_status"]')"
stop_stub

# ============== S6 窗口用尽 → DEPLOY_BLOCKED(timeout) ==============
echo "-- S6 窗口用尽：AG_DEPLOY_TIMEOUT 用尽 → DEPLOY_BLOCKED(reason=timeout)"
CASE="s6"
run_deploy "${CASE}" "${PARAMS}" "t-s6" "AG_DEPLOY_TIMEOUT=3" "AG_GENET_BASE_URL=http://127.0.0.1:9"; RC=$?
check_eq "S6: exit=1" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S6: failure.reason=timeout" "timeout" "$(jf "$F" 'd["failure"]["reason"]')"
stop_stub

# ============== S7 缺部署描述 → 退出码 2 ==============
echo "-- S7 缺部署描述（三通道皆无）→ exit 2"
CASE="s7"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "" "t-s7" "AG_DEPLOY_TIMEOUT=10"; RC=$?
check_eq "S7: exit=2（参数错误，任何执行动作前）" "2" "${RC}"
check_eq "S7: 未发任何 POST" "0" "$(counter post_install)"
stop_stub

# ============== S8 空部署描述 → 退出码 2 ==============
echo "-- S8 空部署描述（values/templatePath 全空）→ exit 2"
CASE="s8"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${EMPTY_PARAMS}" "t-s8" "AG_DEPLOY_TIMEOUT=10"; RC=$?
check_eq "S8: exit=2" "2" "${RC}"
check_eq "S8: 未发任何 POST（参数预检拦截，§9.2）" "0" "$(counter post_install)"
stop_stub

# ============== S11 旧 env 显式 block：被忽略（1.0.12 起恒 warn-only，issue #306）==============
echo "-- S11 AG_DEPLOY_PRECHECK=block 显式设置 → 忽略并告警，不拦截（issue #306B）"
NOSVC_PARAMS="${WORK}/params-no-service-role.yaml"
cat > "${NOSVC_PARAMS}" <<'EOF'
replicaCount: 1
model: Qwen3-32B
package_type: stack
gang:
  - prefill
EOF
CASE="s11"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${NOSVC_PARAMS}" "t-s11" "AG_DEPLOY_TIMEOUT=60" "AG_DEPLOY_PRECHECK=block"; RC=$?
check_eq "S11: exit=0（block 已删除，不再硬拦）" "0" "${RC}"
check_eq "S11: 已发 POST（继续部署）" "1" "$(counter post_install)"
check_contains "S11: 日志有废弃告警" "已废弃" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S12 roles 无任何 ports → WARN 不拦截（issue #306）==============
echo "-- S12 roles 未声明 ports → WARN 继续部署（预检没有拦截权，issue #306B）"
NOPORT_PARAMS="${WORK}/params-no-ports.yaml"
cat > "${NOPORT_PARAMS}" <<'EOF'
roles:
  - name: engine
    image: example/vllm-ascend:dev
    script: /uc-stack/engine.sh
service:
  role: engine
EOF
CASE="s12"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${NOPORT_PARAMS}" "t-s12" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S12: exit=0（WARN 不拦）" "0" "${RC}"
check_eq "S12: 已发 POST（继续部署）" "1" "$(counter post_install)"
check_contains "S12: 日志有可读的 HTTP 端口告警" "未声明任何 HTTP 端口" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S13 values-check 精确解析：嵌套 annotations.role 不是 service.role（issue #244）==============
# 行级启发式会把 service 块里嵌套的 annotations.role 误当已声明（放行 → 空转）；
# 镜像里的 values-check（Go YAML 子集解析器）必须告警。native 模式没有二进制，
# 走启发式回退（此时无告警），故告警断言仅 docker 模式。warn-only（issue #306B）。
echo "-- S13 嵌套 annotations.role 诱饵 → values-check 精确告警（exit 0 继续部署）"
DECOY_PARAMS="${WORK}/params-decoy.yaml"
cat > "${DECOY_PARAMS}" <<'EOF'
package_type: stack
service:
  type: ClusterIP
  annotations:
    role: my-annotation
roles:
  - name: engine
    http:
      ports:
        - port: 80
EOF
CASE="s13"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${DECOY_PARAMS}" "t-s13" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S13: exit=0（warn-only）" "0" "${RC}"
check_eq "S13: 已发 POST（继续部署）" "1" "$(counter post_install)"
if [ "${MODE}" = "docker" ]; then
  check_contains "S13(docker): 日志有 service.role 告警（values-check 精确解析）" \
    "values 未声明 service.role" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
else
  check_eq "S13(native): 启发式误放行 → 无告警（记录在案，不视为缺陷）" \
    "0" "$(grep -c 'values 未声明 service.role' "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null || true)"
fi
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S14 缺 service.role：WARN 继续部署（issue #303）==============
echo "-- S14 缺 service.role + 默认 warn → 告警但继续部署（exit 0）"
CASE="s14"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${NOSVC_PARAMS}" "t-s14" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S14: exit=0（默认 warn 不拦）" "0" "${RC}"
check_eq "S14: 已发 POST（继续部署）" "1" "$(counter post_install)"
check_contains "S14: 日志有 warn 提示" "values 未声明 service.role" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S15 无缩进块序列：默认 warn 不误杀（issue #303）==============
echo "-- S15 roles/containers 与父键同列 → 默认 warn 正常解析（exit 0）"
UNINDENTED_PARAMS="${WORK}/params-unindented.yaml"
cat > "${UNINDENTED_PARAMS}" <<'EOF'
environment:
  podTemplate:
    spec:
      containers:
      - name: main
roles:
- name: engine
  http:
    ports:
    - port: 80
service:
  role: engine
  type: ClusterIP
  port: 80
EOF
CASE="s15"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${UNINDENTED_PARAMS}" "t-s15" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S15: exit=0" "0" "${RC}"
check_eq "S15: 已发 POST" "1" "$(counter post_install)"
check_eq "S15: 不应误报缺 service.role" "0" "$(grep -c 'values 未声明 service.role' "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null || true)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S17 锚点/别名：默认 warn 回退启发式（issue #303）==============
echo "-- S17 锚点/别名 → values-check ok=false，回退启发式（exit 0）"
ANCHOR_PARAMS="${WORK}/params-anchor.yaml"
cat > "${ANCHOR_PARAMS}" <<'EOF'
package_type: stack
podDefaults:
  resources: &r
    cpu: '1'
roles:
- name: engine
  http:
    ports:
    - port: 80
service:
  role: engine
  type: ClusterIP
  port: 80
EOF
CASE="s17"; start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${ANCHOR_PARAMS}" "t-s17" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S17: exit=0" "0" "${RC}"
check_eq "S17: 已发 POST" "1" "$(counter post_install)"
check_eq "S17: 不应误报缺 service.role" "0" "$(grep -c 'values 未声明 service.role' "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null || true)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S19 锚点 + 声明 Ascend910：回退启发式必须 exit 0（回归 issue #306A）==============
# 1.0.11 的启发式尾部是 && 链且无 return 0：values 声明了 huawei.com/Ascend910 时
# `! grep` 为假 → 函数返回 1 → set -e 静默 exit 1（现场 Task 7 秒失败、无任何错误输出）。
# 本 case 是那次事故的回归向量：锚点触发 values-check ok=false（docker）/ 直接启发式
# （native），且 values 里声明了加速卡——无论哪条路径都必须 exit 0 并照常部署。
echo "-- S19 锚点 + 声明 huawei.com/Ascend910 → 回退启发式 exit 0（issue #306A 回归）"
ANCHOR_ASCEND_PARAMS="${WORK}/params-anchor-ascend.yaml"
cat > "${ANCHOR_ASCEND_PARAMS}" <<'EOF'
package_type: stack
podDefaults:
  resources: &r
    requests:
      huawei.com/Ascend910: "8"
roles:
- name: engine
  http:
    ports:
    - port: 8100
service:
  role: engine
  type: ClusterIP
  port: 8100
EOF
CASE="s19"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${ANCHOR_ASCEND_PARAMS}" "t-s19" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S19: exit=0（1.0.11 在此静默 exit 1）" "0" "${RC}"
check_eq "S19: 已发 POST（部署照常）" "1" "$(counter post_install)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S20 files: 单行字面量 \n 脚本体提取 MODEL_PATH（issue #306C）==============
# stack values 的 files: 常写成 YAML 双引号标量，换行是字面量 \n：M1 要求 MODEL_PATH= 前
# 是空白/;/行首，\nMODEL_PATH= 不命中 → AG_MODEL_PATH 为空 → 下游 aisbench-prefix
# VALIDATION_ERROR。修复：先把字面量 \n 折成真实换行再跑启发式。
echo "-- S20 files 单行字面量 \\n 脚本体 → AG_MODEL_PATH=/mnt/model/X（issue #306C）"
LITNL_PARAMS="${WORK}/params-files-literal-nl.yaml"
cat > "${LITNL_PARAMS}" <<'EOF'
roles:
- name: engine
  http:
    ports:
    - port: 8100
  files:
    /uc-stack/engine.sh: "#!/usr/bin/env bash\nset -euo pipefail\nexport PATH=/usr/local/python3.12.13/bin:$PATH\nMODEL_PATH=/mnt/model/X\nexec vllm serve \"$MODEL_PATH\" --port 8100"
service:
  role: engine
  type: ClusterIP
  port: 8100
EOF
CASE="s20"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${LITNL_PARAMS}" "t-s20" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S20: exit=0" "0" "${RC}"
E="${RUN_OUT_DIR}/exports.env"
check_eq "S20: AG_MODEL_PATH（字面量 \\n 脚本体提取）" "/mnt/model/X" "$(sed -n 's/^AG_MODEL_PATH=//p' "${E}" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S21 deploy-state identity 块（issue #310 审计）==============
echo "-- S21 identity 块：task/attempt/runner/submitted_by/user_label 落盘可反查"
CASE="s21"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s21" "AG_DEPLOY_TIMEOUT=60" \
  "AG_TASK_SUBMITTED_BY=user:u1234567" "AG_TASK_USER_LABEL=u1234567"; RC=$?
check_eq "S21: exit=0" "0" "${RC}"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S21: identity.task_id" "t-s21" "$(jf "$F" 'd["identity"]["task_id"]')"
check_eq "S21: identity.attempt" "1" "$(jf "$F" 'd["identity"]["attempt"]')"
check_eq "S21: identity.runner" "genet-deploy" "$(jf "$F" 'd["identity"]["runner"]')"
check_eq "S21: identity.submitted_by（原文保留，审计用）" "user:u1234567" "$(jf "$F" 'd["identity"]["submitted_by"]')"
check_eq "S21: identity.user_label（脱敏，可作 K8s label value）" "u1234567" "$(jf "$F" 'd["identity"]["user_label"]')"
# userName 进 podName（issue #310 终极落地）：提交者片段进 release 名 → Genet 派生的
# 工作负载/Pod 名前缀自带提交者；hash 前缀不变（与 relname 同式，幂等键语义不变）。
check_eq "S21: release_name 带用户片段" "$(relname t-s21 1)-u1234567" "$(jf "$F" 'd["release_name"]')"
check_contains "S21: label_selector 带用户片段" "-u1234567" "$(jf "$F" 'd["label_selector"]')"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S22 资源上限体检：warn-only 不拦（issue #310 诉求 4）==============
echo "-- S22 limits.memory=512Gi 超阈值 + /dev/shm 超半 → 两条 WARN，部署照常"
BIGMEM_PARAMS="${WORK}/params-bigmem.yaml"
cat > "${BIGMEM_PARAMS}" <<'EOF'
podDefaults:
  resources:
    limits:
      memory: 512Gi
      cpu: "32"
roles:
- name: engine
  http:
    ports:
    - port: 8100
  resources:
    limits:
      memory: 512Gi
  volumes:
  - name: dev-shm
    emptyDir:
      sizeLimit: 512Gi
service:
  role: engine
  type: ClusterIP
  port: 8100
EOF
CASE="s22"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${BIGMEM_PARAMS}" "t-s22" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S22: exit=0（warn-only，预检没有拦截权）" "0" "${RC}"
check_eq "S22: 已发 POST（继续部署）" "1" "$(counter post_install)"
check_contains "S22: limits.memory 超阈值提示" "limits.memory=512Gi 超过建议上限" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S22: /dev/shm 超半提示" "超过 limits.memory 的一半" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S23 Genet namespace 栅栏 500 → 退避重试成功（issue #315A）==============
echo "-- S23 前 2 次 POST 500（identity fence）→ 重试第 3 次成功（旧版必 404 beyond grace）"
CASE="s23"; start_stub "${CASE}" --ready-after 0 --fence 2
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s23" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S23: exit=0（栅栏重试后部署成功）" "0" "${RC}"
check_eq "S23: POST 恰好 3 次（2 次栅栏拒 + 1 次成功）" "3" "$(counter post_install)"
check_contains "S23: 用户日志有可读的重试提示" "部署申请提交繁忙" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S23: 诊断日志保留栅栏细节" "identity fence" "$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S24 model_path 回显：失败终态也可见（issue #315B）==============
echo "-- S24 release failed → deploy-state 仍带 model_path（含来源），日志带值"
MPFAIL_PARAMS="${WORK}/params-mp-fail.yaml"
cat > "${MPFAIL_PARAMS}" <<'EOF'
replicaCount: 1
model: Qwen3-32B
model_path: /models/MP-Visibility-7B
package_type: stack
service:
  role: mock-llm
  type: ClusterIP
  port: 18080
EOF
CASE="s24"; start_stub "${CASE}" --fail-after 2
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${MPFAIL_PARAMS}" "t-s24" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S24: exit=1（release failed，D-47 折叠）" "1" "${RC}"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S24: deploy-state.model_path（失败终态也写）" "/models/MP-Visibility-7B" "$(jf "$F" 'd["model_path"]')"
check_eq "S24: model_path_source（顶层键，推荐写法）" "spec_top_key" "$(jf "$F" 'd["model_path_source"]')"
check_contains "S24: 用户日志带模型路径值" "模型路径：/models/MP-Visibility-7B" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S24: 诊断日志带 model_path 来源" "model_path=/models/MP-Visibility-7B source=spec_top_key" "$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
stop_stub

# ============== S25 简易解析器：变量名无关（issue #315 增强，docker-only）==============
echo "-- S25 脚本体用 WEIGHTS 变量（不叫 MODEL_PATH）→ values-check 解析出真实路径"
VARFREE_PARAMS="${WORK}/params-varfree.yaml"
cat > "${VARFREE_PARAMS}" <<'EOF'
roles:
- name: engine
  http:
    ports:
    - port: 8100
  files:
    /uc-stack/engine.sh: "#!/usr/bin/env bash\nset -euo pipefail\nWEIGHTS=/mnt/model/Qwen3-32B\nexec vllm serve \"$WEIGHTS\" --port 8100"
service:
  role: engine
  type: ClusterIP
  port: 8100
EOF
CASE="s25"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${VARFREE_PARAMS}" "t-s25" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S25: exit=0" "0" "${RC}"
F="${RUN_OUT_DIR}/deploy-state.json"
if [ "${MODE}" = "docker" ]; then
  check_eq "S25(docker): model_path（变量名无关，赋值表+serve 引用解析）" "/mnt/model/Qwen3-32B" "$(jf "$F" 'd["model_path"]')"
  check_eq "S25(docker): model_path_source=script_parse" "script_parse" "$(jf "$F" 'd["model_path_source"]')"
else
  check_eq "S25(native): 无 values-check → 启发式不认改名变量 → 空（记录在案，终极约定=顶层键）" \
    "" "$(jf "$F" 'd["model_path"]')"
fi
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S26 权威 release 名：AG_DEPLOY_RELEASE_NAME 优先（issue #334）==============
echo "-- S26 平台下发权威 release 名 → 原样采用（不再自算，防漂移）"
AUTH_PARAMS="${WORK}/params-auth-rel.yaml"
cat > "${AUTH_PARAMS}" <<'EOF'
package_type: stack
service:
  role: engine
  type: ClusterIP
  port: 8100
EOF
CASE="s26"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${AUTH_PARAMS}" "t-s26" "AG_DEPLOY_TIMEOUT=60" "AG_DEPLOY_RELEASE_NAME=arg-authoritative-42" "AG_TASK_SUBMITTED_BY=user:u1234567"; RC=$?
check_eq "S26: exit=0" "0" "${RC}"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S26: release_name=平台权威值（非自算 hash）" "arg-authoritative-42" "$(jf "$F" 'd["release_name"]')"
check_contains "S26: label_selector 指向权威名" "helm-release-name=arg-authoritative-42" "$(jf "$F" 'd["label_selector"]')"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S9 roles 模板启发式：脚本体里的模型路径与服务名 ==============
echo "-- S9 roles 模板：MODEL_PATH= 赋值 + --served-model-name（启发式导出）"
ROLES_PARAMS="${WORK}/params-roles.yaml"
cat > "${ROLES_PARAMS}" <<'EOF'
# roles 模板（unified-cache-stack 新版）：模型路径与服务名在脚本体里
roles:
  - name: prefill
    image: example/vllm-ascend:dev
    replicas: 1
    podsPerInstance: 4
    http:
      ports:
        - port: 8100
          servicePort: 80
    script: /uc-stack/prefill.sh
    files:
      /uc-stack/prefill.sh: |
        #!/usr/bin/env bash
        set -eo pipefail
        MODEL_PATH="/mnt/model/GLM-5.3-w8a8c8"   # 权重挂载点
        export HCCL_BUFFSIZE=1024
        exec vllm serve "$MODEL_PATH" \
          --port "$PORT" \
          --served-model-name glm \
          --trust-remote-code
gang:
  - prefill
service:
  role: prefill
EOF
CASE="s9"; RN="$(relname t-s9 1)"
# --model 传 release 名：复现真实 Genet 的 callInfo.model 兜底形态（此时脚本服务名应获胜）
start_stub "${CASE}" --ready-after 0 --model "${RN}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${ROLES_PARAMS}" "t-s9" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S9: exit=0" "0" "${RC}"
E="${RUN_OUT_DIR}/exports.env"
check_eq "S9: AG_MODEL_PATH（脚本体 MODEL_PATH=）" "/mnt/model/GLM-5.3-w8a8c8" "$(sed -n 's/^AG_MODEL_PATH=//p' "${E}" 2>/dev/null)"
check_eq "S9: AG_SERVED_MODEL_NAME（--served-model-name 优先于 release 兜底）" "glm" "$(sed -n 's/^AG_SERVED_MODEL_NAME=//p' "${E}" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S9b roles 模板启发式：vllm serve 首参是字面路径 ==============
echo "-- S9b roles 模板：vllm serve 首参为字面路径（M2 回退）"
LIT_PARAMS="${WORK}/params-roles-literal.yaml"
cat > "${LIT_PARAMS}" <<'EOF'
roles:
  - name: prefill
    image: example/vllm-ascend:dev
    http:
      ports:
        - port: 8100
          servicePort: 80
    script: /uc-stack/prefill.sh
    files:
      /uc-stack/prefill.sh: |
        #!/usr/bin/env bash
        exec vllm serve /models/Literal-7B --port "$PORT"
service:
  role: prefill
EOF
CASE="s9b"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${LIT_PARAMS}" "t-s9b" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S9b: exit=0" "0" "${RC}"
E="${RUN_OUT_DIR}/exports.env"
check_eq "S9b: AG_MODEL_PATH（serve 首参字面路径）" "/models/Literal-7B" "$(sed -n 's/^AG_MODEL_PATH=//p' "${E}" 2>/dev/null)"
assert_state "${CASE}" "ready" "none"
stop_stub

# ============== S30 用户日志精简：内部术语/编号只在诊断日志（#360）==============
echo "-- S30 用户日志面向提交者：无内部术语/编号，成功日志给地址/模型/模型路径"
CASE="s30"; RN="$(relname t-s30 1)"
start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s30" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S30: exit=0" "0" "${RC}"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S30: 统一 runner 名 genet-deploy" "genet-deploy" "${ULOG}"
check_contains "S30: 成功日志带服务地址" "服务地址 http://" "${ULOG}"
check_contains "S30: 成功日志带模型名" "模型 Qwen3-32B" "${ULOG}"
check_contains "S30: 成功日志带模型路径" "模型路径 /models/Qwen3-32B" "${ULOG}"
LEAK=0
for badword in "service-deploy" "package_type" "digest=" "noWait" "D-45" "R3" "issue #" "callInfo" "releaseName" "ns=" "POST /api" "GET /api" "accept 锚点" "phase=" "endpoint.status"; do
  case "${ULOG}" in *"${badword}"*) LEAK=1; echo "    leak: ${badword}" ;; esac
done
check_eq "S30: 用户日志不含内部术语/设计编号/接口细节" "0" "${LEAK}"
DLOG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S30: 诊断日志保留 releaseName" "releaseName=${RN}" "${DLOG}"
check_contains "S30: 诊断日志保留内部接口路径" "POST /api/open/helm/uc-packages" "${DLOG}"
check_contains "S30: 诊断日志保留设计编号" "D-45" "${DLOG}"
stop_stub

# ============== S31 轮询进度与心跳（#360）==============
echo "-- S31 轮询期间有可读进度与固定间隔心跳（已等待时长/Pod 状态）"
CASE="s31"; start_stub "${CASE}" --ready-after 4
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s31" "AG_DEPLOY_TIMEOUT=60" "AG_DEPLOY_PROGRESS_INTERVAL=1" \
  "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
check_eq "S31: exit=0" "0" "${RC}"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S31: 有已提交部署申请的进度" "部署申请已提交" "${ULOG}"
check_contains "S31: 有 Pod 进度" "Pod 已就绪" "${ULOG}"
check_contains "S31: 有已等待时长" "已等待" "${ULOG}"
check_contains "S31: 长时间等待有心跳" "仍在等待" "${ULOG}"
check_contains "S31: 最终成功日志" "部署成功" "${ULOG}"
stop_stub

# ============== S32 失败结论结构化：reason_code/message/next_action（#360）==============
echo "-- S32 失败终态带可读 message/reason_code/next_action，旧 reason 保留"
CASE="s32"; start_stub "${CASE}" --fail-after 1
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s32" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S32: exit=1" "1" "${RC}"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S32: failure.code 兼容 DEPLOY_BLOCKED" "DEPLOY_BLOCKED" "$(jf "$F" 'd["failure"]["code"]')"
check_eq "S32: failure.reason 兼容 blocked" "blocked" "$(jf "$F" 'd["failure"]["reason"]')"
check_eq "S32: failure.reason_code=release_failed" "release_failed" "$(jf "$F" 'd["failure"]["reason_code"]')"
check_contains "S32: failure.message 中文可读" "部署未完成" "$(jf "$F" 'd["failure"]["message"]')"
check_contains "S32: failure.next_action 可执行建议" "请检查部署配置" "$(jf "$F" 'd["failure"]["next_action"]')"
check_contains "S32: 顶层 reason 中文可读" "部署未完成" "$(jf "$F" 'd["reason"]')"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
stop_stub

# ============== S33 SIGTERM 原子写终态（#361，native）==============
echo "-- S33 SIGTERM：先原子写终态（blocked/终止原因/最后阶段/已等待）再 exit 143"
if [ "${MODE}" = "native" ]; then
  CASE="s33"; start_stub "${CASE}" --ready-after 30
  BASE_URL="http://127.0.0.1:${STUB_PORT}"
  OUT_DIR="${WORK}/${CASE}/out"; mkdir -p "${OUT_DIR}"
  env AG_TASK_ID="t-s33" AG_ATTEMPT=1 AG_RUNNER_SEQ=1 AG_OUTPUT_DIR="${OUT_DIR}" \
      AG_GENET_BASE_URL="${BASE_URL}" GENET_API_KEY="${TOKEN}" \
      AG_DEPLOY_POLL_FAST_INTERVAL=1 AG_DEPLOY_POLL_FAST_WINDOW=60 AG_DEPLOY_PROGRESS_INTERVAL=1 \
      AG_DEPLOY_TIMEOUT=60 AG_PARAMS_FILE="${PARAMS}" \
      bash "${DEPLOY_DIR}/run.sh" > "${OUT_DIR}/stdout.txt" 2> "${OUT_DIR}/stderr.txt" &
  RUN_PID=$!
  F="${OUT_DIR}/deploy-state.json"
  i=0
  while [ "${i}" -lt 80 ]; do
    if [ -s "${F}" ] && grep -q '"phase":"\(accepted\|deploying\|queued\)"' "${F}" 2>/dev/null; then break; fi
    sleep 0.2; i=$((i + 1))
  done
  sleep 1   # 确保处于轮询等待中
  kill -TERM "${RUN_PID}" 2>/dev/null
  RC=0; wait "${RUN_PID}" || RC=$?
  check_eq "S33: 退出码 143" "143" "${RC}"
  RUN_OUT_DIR="${OUT_DIR}"
  assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
  check_eq "S33: 终态不再显示 deploying" "blocked" "$(jf "$F" 'd["phase"]')"
  check_eq "S33: failure.reason_code=terminated（未到窗口，不冒称超时）" "terminated" "$(jf "$F" 'd["failure"]["reason_code"]')"
  check_contains "S33: failure.message 说明终止原因" "终止信号" "$(jf "$F" 'd["failure"]["message"]')"
  check_contains "S33: 终态含最后阶段" "最后阶段" "$(jf "$F" 'd["reason"]')"
  check_contains "S33: 终态含下一步建议" "重新提交" "$(jf "$F" 'd["failure"]["next_action"]')"
  WAITED="$(jf "$F" 'd["waited_seconds"]')"
  if [ "${WAITED:-0}" -ge 1 ]; then ok "S33: waited_seconds 为实际已等待时长（${WAITED}s）"; else bad "S33: waited_seconds 应 >=1，得到 ${WAITED}"; fi
  ULOG="$(cat "${OUT_DIR}/logs/deploy.log" 2>/dev/null)"
  check_contains "S33: 用户日志说明终止与最后阶段" "部署已终止" "${ULOG}"
  check_contains "S33: 用户日志带已等待时长" "已等待" "${ULOG}"
  stop_stub
else
  echo "    (docker 模式跳过：需向容器内 runner PID 发 SIGTERM)"
fi

# ============== S34 未解析 model_path：导出文件只能是 KV/注释（#360/#361 回归）==============
echo "-- S34 未解析出模型路径：exports.env 仍是纯 KV 文件，提示只进用户日志"
NO_MODEL_PARAMS="${WORK}/params-no-model-path.yaml"
cat > "${NO_MODEL_PARAMS}" <<'EOF'
package_type: stack
model: mock-llm
service:
  role: engine
  type: ClusterIP
  port: 80
roles:
  - name: engine
    image: example/vllm-ascend:dev
    http:
      ports:
        - port: 80
EOF
CASE="s34"; start_stub "${CASE}" --ready-after 0
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${NO_MODEL_PARAMS}" "t-s34" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S34: exit=0（部署成功不因缺少 model_path 失败）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
E="${RUN_OUT_DIR}/exports.env"
if "${PY}" -c '
import re, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
bad = [line for line in lines if line and not line.startswith("#") and not re.fullmatch(r"[A-Z_][A-Z0-9_]*=.*", line)]
sys.exit(1 if bad else 0)
' "${E}" 2>/dev/null; then
  ok "S34: exports.env 每行都是合法 KEY=VALUE 或注释（没有提示混入）"
else
  bad "S34: exports.env 混入非 KV 行"
fi
if grep -q '^AG_MODEL_PATH=' "${E}" 2>/dev/null; then bad "S34: 未解析路径时不应导出 AG_MODEL_PATH"; else ok "S34: 未解析路径时不导出空 AG_MODEL_PATH"; fi
check_contains "S34: exports 仍含服务地址与模型名" "AG_SERVED_URL=http://" "$(cat "${E}" 2>/dev/null)"
check_contains "S34: exports 仍含模型名导出" "AG_SERVED_MODEL_NAME=" "$(cat "${E}" 2>/dev/null)"
check_contains "S34: 用户日志保留缺少 model_path 的提示" "未能解析出模型路径" "$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
stop_stub

# ============== S35 任务级队列（queued）：位次/状态/阻塞原因/条件 + 简洁日志 ==============
echo "-- S35 任务级队列 queued：真实位次、状态、阻塞原因、水位进入 deploy-state.queue"
CASE="s35"; RN="$(relname t-s35 1)"
start_stub "${CASE}" --ready-after 2 --queue-force-queued
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s35" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S35: exit=0（队列接口不阻断部署）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S35: queue.position=3（真实位次）" "3" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S35: queue.status=queued" "queued" "$(jf "$F" 'd["queue"]["status"]')"
check_eq "S35: queue.phase 取任务项 phase=Inqueue" "Inqueue" "$(jf "$F" 'd["queue"]["phase"]')"
check_eq "S35: queue.name=genet-exclusive" "genet-exclusive" "$(jf "$F" 'd["queue"]["name"]')"
check_eq "S35: queue.pool_type=exclusive" "exclusive" "$(jf "$F" 'd["queue"]["pool_type"]')"
check_eq "S35: queue.waiting_seconds=42" "42" "$(jf "$F" 'd["queue"]["waiting_seconds"]')"
check_eq "S35: queue.total_queued=5" "5" "$(jf "$F" 'd["queue"]["total_queued"]')"
check_contains "S35: queue.block_reason 保留原文" "insufficient resources" "$(jf "$F" 'd["queue"].get("block_reason","")')"
check_contains "S35: queue.pod_group_name" "-engine-pg-0" "$(jf "$F" 'd["queue"].get("pod_group_name","")')"
check_eq "S35: conditions 保留 type/status/reason/message" "Unschedulable|True|InsufficientResources|stub: not enough accelerators" \
  "$(jf "$F" 'd["queue"]["conditions"][0]["type"]+"|"+d["queue"]["conditions"][0]["status"]+"|"+d["queue"]["conditions"][0]["reason"]+"|"+d["queue"]["conditions"][0]["message"]')"
check_eq "S35: queue.source=genet:/api/open/queue+services" "genet:/api/open/queue+services" "$(jf "$F" 'd["queue"].get("source","")')"
OBS="$(jf "$F" 'd["queue"].get("observed_at","")')"
case "${OBS}" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ok "S35: observed_at 是 RFC3339 UTC（${OBS}）" ;;
  *) bad "S35: observed_at 不是 RFC3339 UTC（${OBS}）" ;;
esac
check_eq "S35: 全局水位计数保留 3|1|2" "3|1|2" \
  "$(jf "$F" 'str(d["queue"]["pending"])+"|"+str(d["queue"]["inqueue"])+"|"+str(d["queue"]["running"])')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S35: 用户日志有简洁队列摘要（队列名+状态+位次+等待）" "队列 genet-exclusive：排队中（第 3 位，已等 42 秒）" "${ULOG}"
check_contains "S35: 用户日志有任务队列水位" "队列水位：待入队 3 / 排队中 1 / 运行中 2" "${ULOG}"
check_contains "S35: 用户日志有阻塞原因" "阻塞原因：insufficient resources (stub)" "${ULOG}"
if grep -qE '"queueStatus"|podGroupConditions|"queuePosition"|"podGroupName"' "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null; then
  bad "S35: 用户日志不应出现原始队列 JSON 字段"
else
  ok "S35: 用户日志不出现原始队列 JSON 字段"
fi
DLOG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S35: 诊断日志有队列观测记录" "queue update:" "${DLOG}"
RAWQ="$(cat "${RUN_OUT_DIR}/raw/queue-services.json" 2>/dev/null)"
check_contains "S35: 任务级响应原文只留 raw（queuePosition）" '"queuePosition": 3' "${RAWQ}"
GOT="$(counter get_queue_services)"; if [ "${GOT:-0}" -ge 1 ]; then ok "S35: /api/open/queue/services 已调用（${GOT} 次）"; else bad "S35: /api/open/queue/services 未调用"; fi
stop_stub

# ============== S36 队列状态更新：queued → running，摘要只在变化时打一条 ==============
echo "-- S36 任务项 queued→running：deploy-state.queue 状态更新，摘要不随心跳刷屏"
CASE="s36"
start_stub "${CASE}" --ready-after 6.5 --queue-running-after 3
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s36" "AG_DEPLOY_TIMEOUT=60" \
  "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60" "AG_DEPLOY_PROGRESS_INTERVAL=1"; RC=$?
check_eq "S36: exit=0" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S36: 终态 queue.status=running（任务项状态已更新）" "running" "$(jf "$F" 'd["queue"]["status"]')"
check_eq "S36: 终态 queue.phase=Running（取任务项 phase）" "Running" "$(jf "$F" 'd["queue"]["phase"]')"
check_eq "S36: running 项未给位次 → position=null" "null" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S36: running 项无 block_reason" "null" "$(jf "$F" 'd["queue"].get("block_reason")')"
check_eq "S36: running 项未给 waitingSeconds → 省略不编造" "null" "$(jf "$F" 'd["queue"].get("waiting_seconds")')"
check_eq "S36: queue.name=genet-exclusive" "genet-exclusive" "$(jf "$F" 'd["queue"]["name"]')"
check_eq "S36: queue.pool_type=exclusive" "exclusive" "$(jf "$F" 'd["queue"]["pool_type"]')"
check_eq "S36: conditions[0].type=Ready" "Ready" "$(jf "$F" 'd["queue"]["conditions"][0]["type"]')"
check_eq "S36: source 仍为任务级来源" "genet:/api/open/queue+services" "$(jf "$F" 'd["queue"].get("source","")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S36: 首次摘要为排队中（第 3 位）" "队列 genet-exclusive：排队中（第 3 位，已等 42 秒）" "${ULOG}"
check_contains "S36: 变化后摘要为运行中" "队列 genet-exclusive：运行中" "${ULOG}"
QCOUNT="$(printf '%s\n' "${ULOG}" | grep -c "队列 genet-exclusive：" || true)"
check_eq "S36: 队列摘要在变化时才打（queued+running 共 2 条，不随心跳重复）" "2" "${QCOUNT}"
stop_stub

# ============== S37 services 404 + 旧 /queue 形状：降级为旧水位、position null ==============
echo "-- S37 services 404（旧 Genet）+ 旧队列水位：部署成功，queue 只有旧水位/position null"
CASE="s37"
start_stub "${CASE}" --ready-after 2 --queue-services 404 --legacy-queue
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s37" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S37: exit=0（旧 Genet 不判部署失败）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S37: queue.position=null" "null" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S37: 旧水位 3|1|2 保留" "3|1|2" \
  "$(jf "$F" 'str(d["queue"]["pending"])+"|"+str(d["queue"]["inqueue"])+"|"+str(d["queue"]["running"])')"
check_eq "S37: phase 回落旧 queue.state=Pending" "Pending" "$(jf "$F" 'd["queue"]["phase"]')"
check_eq "S37: 不编造 status" "null" "$(jf "$F" 'd["queue"].get("status")')"
check_eq "S37: 旧 /queue 无 queueName 时不编造 name" "null" "$(jf "$F" 'd["queue"].get("name")')"
check_eq "S37: 旧 /queue 无 poolType 时不编造 pool_type" "null" "$(jf "$F" 'd["queue"].get("pool_type")')"
check_eq "S37: 降级来源标识为全局水位" "genet:/api/open/queue" "$(jf "$F" 'd["queue"].get("source","")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S37: 无 item 时保持旧 queue_hint 文案" "队列水位：等待 3 / 排队 1 / 运行 2" "${ULOG}"
if grep -q "第 3 位" "${ULOG}" 2>/dev/null; then bad "S37: 降级时不应出现位次"; else ok "S37: 降级日志不出现位次"; fi
stop_stub

# ============== S38 services 500：保留新全局水位/name/pool_type，不判失败 ==============
echo "-- S38 services 500：任务级不可用，保留全局水位与 queueName/poolType，部署成功"
CASE="s38"
start_stub "${CASE}" --ready-after 2 --queue-services 500
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s38" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S38: exit=0（services 500 不判部署失败）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S38: queue.position=null" "null" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S38: 全局水位 3|1|2 保留" "3|1|2" \
  "$(jf "$F" 'str(d["queue"]["pending"])+"|"+str(d["queue"]["inqueue"])+"|"+str(d["queue"]["running"])')"
check_eq "S38: 全局 queueName 写入 name" "genet-exclusive" "$(jf "$F" 'd["queue"].get("name","")')"
check_eq "S38: 全局 poolType 写入 pool_type" "exclusive" "$(jf "$F" 'd["queue"].get("pool_type","")')"
check_eq "S38: 不编造 status" "null" "$(jf "$F" 'd["queue"].get("status")')"
check_eq "S38: 降级来源=全局水位" "genet:/api/open/queue" "$(jf "$F" 'd["queue"].get("source","")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S38: 降级摘要仍给水位" "队列水位：等待 3 / 排队 1 / 运行 2" "${ULOG}"
if grep -q "阻塞原因" "${ULOG}" 2>/dev/null; then bad "S38: 降级时不应编造阻塞原因"; else ok "S38: 降级日志不出现阻塞原因"; fi
stop_stub

# ============== S39 services 200 但无本任务 item：不复用别人的位次，position null ==============
echo "-- S39 services 200 无本任务 item：不跨 release，position null，只留全局水位/name/pool_type"
CASE="s39"
start_stub "${CASE}" --ready-after 2 --queue-services missing
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s39" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S39: exit=0" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S39: 未命中 item → position=null" "null" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S39: 未命中 item → status 省略" "null" "$(jf "$F" 'd["queue"].get("status")')"
check_eq "S39: 未命中 item → phase 回落全局 queue.state=Pending" "Pending" "$(jf "$F" 'd["queue"]["phase"]')"
check_eq "S39: name 取全局 queueName" "genet-exclusive" "$(jf "$F" 'd["queue"].get("name","")')"
check_eq "S39: pool_type 取全局 poolType" "exclusive" "$(jf "$F" 'd["queue"].get("pool_type","")')"
check_eq "S39: 不计入未命中的条件" "null" "$(jf "$F" 'd["queue"].get("conditions")')"
stop_stub

# ============== S40 旧 /queue 形状 + 新 services：任务级字段仍可合并 ==============
echo "-- S40 旧 /queue 形状 + 新 services：任务级位次/状态可合并，水位计数仍取全局"
CASE="s40"
start_stub "${CASE}" --ready-after 2 --legacy-queue --queue-force-queued
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s40" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S40: exit=0" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S40: 位次取自任务项=3" "3" "$(jf "$F" 'd["queue"]["position"]')"
check_eq "S40: status=queued" "queued" "$(jf "$F" 'd["queue"]["status"]')"
check_eq "S40: phase 取任务项=Inqueue" "Inqueue" "$(jf "$F" 'd["queue"]["phase"]')"
check_eq "S40: name/pool_type 回落到任务项" "genet-exclusive|exclusive" \
  "$(jf "$F" 'd["queue"].get("name","")+"|"+d["queue"].get("pool_type","")')"
check_eq "S40: 旧 /queue 的计数仍为 3|1|2" "3|1|2" \
  "$(jf "$F" 'str(d["queue"]["pending"])+"|"+str(d["queue"]["inqueue"])+"|"+str(d["queue"]["running"])')"
check_eq "S40: source=+services" "genet:/api/open/queue+services" "$(jf "$F" 'd["queue"].get("source","")')"
stop_stub

# ============== S41 就绪瞬间队列状态切 running：收尾必须刷新，不能留下 queued ==============
echo "-- S41 ready 与 running 同时发生：收尾补取队列，成功快照不停在 queued"
CASE="s41"
start_stub "${CASE}" --ready-after 4.5 --queue-running-after 4.5
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s41" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S41: exit=0" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S41: 成功快照 queue.status=running（不是就绪前最后的 queued）" "running" "$(jf "$F" 'd["queue"].get("status")')"
check_eq "S41: 成功快照 queue.phase=Running" "Running" "$(jf "$F" 'd["queue"].get("phase")')"
check_eq "S41: 成功快照 position=null（running 项省略位次）" "null" "$(jf "$F" 'd["queue"].get("position")')"
check_eq "S41: 成功快照 source 仍为任务级" "genet:/api/open/queue+services" "$(jf "$F" 'd["queue"].get("source","")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S41: 用户日志记录运行中队列摘要" "队列 genet-exclusive：运行中" "${ULOG}"
check_contains "S41: 用户日志也保留了就绪前的排队状态" "队列 genet-exclusive：排队中" "${ULOG}"
stop_stub

# ============== S42 POST 403 非鉴权（策略/资源）：不得归 genet_auth_failed ==============
echo "-- S42 POST 403 fullPool policy：业务拒绝 DEPLOY_FAILED/genet_rejected，下一步查队列/节点/策略"
CASE="s42"
start_stub "${CASE}" --post-403 policy
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s42" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S42: exit=1（策略拒绝是部署失败，不是凭据/输入错误）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_FAILED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S42: failure.reason=genet_rejected" "genet_rejected" "$(jf "$F" 'd["failure"].get("reason")')"
check_eq "S42: failure.reason_code=genet_rejected" "genet_rejected" "$(jf "$F" 'd["failure"].get("reason_code")')"
check_contains "S42: message 保留 Genet 原文" "fullPool policy has no effective nodes in pool exclusive" "$(jf "$F" 'd["failure"].get("message","")')"
NEXT="$(jf "$F" 'd["failure"].get("next_action","")')"
check_contains "S42: next_action 指向队列" "队列" "${NEXT}"
check_contains "S42: next_action 指向节点" "节点" "${NEXT}"
check_contains "S42: next_action 指向资源池策略" "策略" "${NEXT}"
case "${NEXT}" in *"API Key"*|*"认证"*) bad "S42: 非鉴权 403 的 next_action 不得让用户检查 API Key/认证";; *) ok "S42: next_action 不提 API Key/认证";; esac
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S42: 用户日志带出 Genet 可读原因" "fullPool policy has no effective nodes in pool exclusive" "${ULOG}"
case "${ULOG}" in *"API Key"*|*"认证失败"*) bad "S42: 用户日志不得说认证失败/检查 API Key";; *) ok "S42: 用户日志不误导到 API Key";; esac
DIAG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S42: 诊断日志标记 non-auth rejection" "non-auth rejection" "${DIAG}"
check_eq "S42: POST 恰好 1 次（403 不重试）" "1" "$(counter post_install)"
stop_stub

# ============== S43 POST 403 真鉴权失败：仍归 genet_auth_failed ==============
echo "-- S43 POST 403 invalid API key：认证失败 genet_auth_failed，退出 2"
CASE="s43"
start_stub "${CASE}" --post-403 auth
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s43" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S43: exit=2（认证失败）" "2" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_FAILED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S43: failure.reason=genet_auth_failed" "genet_auth_failed" "$(jf "$F" 'd["failure"].get("reason")')"
check_eq "S43: failure.reason_code=genet_auth_failed" "genet_auth_failed" "$(jf "$F" 'd["failure"].get("reason_code")')"
check_contains "S43: next_action 检查 API Key" "API Key" "$(jf "$F" 'd["failure"].get("next_action","")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S43: 用户日志说明认证失败" "Genet 认证失败" "${ULOG}"
stop_stub

# ============== S44 GET 403 非鉴权（策略/资源）：预检查询同样不误报认证 ==============
echo "-- S44 GET 403 fullPool policy：业务拒绝 genet_rejected，退出 1，不发 POST"
CASE="s44"
start_stub "${CASE}" --get-403 policy
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s44" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S44: exit=1（非鉴权 403）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_FAILED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S44: failure.reason=genet_rejected" "genet_rejected" "$(jf "$F" 'd["failure"].get("reason")')"
check_contains "S44: message 保留 Genet 原文" "fullPool policy has no effective nodes in pool exclusive" "$(jf "$F" 'd["failure"].get("message","")')"
NEXT="$(jf "$F" 'd["failure"].get("next_action","")')"
case "${NEXT}" in *"API Key"*|*"认证"*) bad "S44: 非鉴权 GET 403 不得让用户检查 API Key/认证";; *) ok "S44: next_action 不提 API Key/认证";; esac
check_eq "S44: 未发 POST（GET 被策略拒绝即终止）" "0" "$(counter post_install)"
stop_stub

# ============== S45 GET 403 真鉴权失败：仍归 genet_auth_failed ==============
echo "-- S45 GET 403 invalid API key：认证失败 genet_auth_failed，退出 2"
CASE="s45"
start_stub "${CASE}" --get-403 auth
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s45" "AG_DEPLOY_TIMEOUT=60"; RC=$?
check_eq "S45: exit=2（认证失败）" "2" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_FAILED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S45: failure.reason=genet_auth_failed" "genet_auth_failed" "$(jf "$F" 'd["failure"].get("reason")')"
check_eq "S45: 未发 POST" "0" "$(counter post_install)"
stop_stub

# ============== S46 GET 401：401 仍一律按认证失败处理 ==============
echo "-- S46 GET 401 wrong API key：401 恒为认证失败，仍归 genet_auth_failed"
CASE="s46"
start_stub "${CASE}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s46" "AG_DEPLOY_TIMEOUT=60" "GENET_API_KEY=wrong-token"; RC=$?
check_eq "S46: exit=2（401 认证失败）" "2" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_FAILED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S46: failure.reason=genet_auth_failed" "genet_auth_failed" "$(jf "$F" 'd["failure"].get("reason")')"
check_contains "S46: next_action 检查 API Key" "API Key" "$(jf "$F" 'd["failure"].get("next_action","")')"
stop_stub

# ============== S47 一直 queued 超过阈值：不启动 post-queue 计时（#394）==============
echo "-- S47 一直 queued：超过 post-queue 阈值也不得触发，只由服务就绪/总窗口决定"
CASE="s47"
start_stub "${CASE}" --ready-after 5 --queue-force-queued
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s47" "AG_DEPLOY_TIMEOUT=60" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=2" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
check_eq "S47: exit=0（未排完队不启动 1 小时上限）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S47: 始终 queued 不写 queue_done_at" "null" "$(jf "$F" 'd.get("queue_done_at")')"
check_eq "S47: queue.status 仍为 queued" "queued" "$(jf "$F" 'd["queue"].get("status")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
if grep -q "post_queue_not_ready" "${ULOG}" 2>/dev/null; then bad "S47: queued 不应触发 post_queue_not_ready"; else ok "S47: queued 未触发 post_queue_not_ready"; fi
stop_stub

# ============== S48 queued→running 后仍未 ready 超过阈值：post_queue_not_ready =============
echo "-- S48 queued→running 后超过 post-queue 阈值仍未 ready：DEPLOY_BLOCKED/post_queue_not_ready，早于总窗口"
CASE="s48"
start_stub "${CASE}" --ready-after 60 --queue-running-after 1 --pod-restarts 3
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s48" "AG_DEPLOY_TIMEOUT=120" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=4" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60" \
  "AG_DEPLOY_PROGRESS_INTERVAL=10"; RC=$?
check_eq "S48: exit=1（提前收口部署阶段）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S48: failure.reason_code=post_queue_not_ready" "post_queue_not_ready" "$(jf "$F" 'd["failure"].get("reason_code","")')"
check_eq "S48: failure.reason=blocked（复用旧归类 token）" "blocked" "$(jf "$F" 'd["failure"].get("reason","")')"
check_contains "S48: message 明确是排队完成后的就绪等待超时" "排队已完成后的就绪等待超时" "$(jf "$F" 'd["failure"].get("message","")')"
check_contains "S48: message 保留 Pod 进度与重启次数" "重启 3 次" "$(jf "$F" 'd["failure"].get("message","")')"
check_contains "S48: message 保留发布/端点状态" "服务端点" "$(jf "$F" 'd["failure"].get("message","")')"
check_contains "S48: next_action 给出下一步" "重试" "$(jf "$F" 'd["failure"].get("next_action","")')"
QDA="$(jf "$F" 'd.get("queue_done_at","")')"
case "${QDA}" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ok "S48: queue_done_at 是 RFC3339 UTC（${QDA}）" ;;
  *) bad "S48: queue_done_at 不是 RFC3339 UTC（${QDA}）" ;;
esac
check_eq "S48: 在总窗口 120s 之前就收口（waited<30s）" "True" "$(jf "$F" 'd.get("waited_seconds",0) < 30')"
check_eq "S48: queue.status=running（已排完队）" "running" "$(jf "$F" 'd["queue"].get("status")')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
check_contains "S48: 用户日志含最终就绪等待超时结论" "排队已完成后的就绪等待超时" "${ULOG}"
check_contains "S48: 用户日志有渐进告警" "提示：排队已完成，等待服务就绪已" "${ULOG}"
check_contains "S48: 告警带 Pod 重启次数" "重启 3 次" "${ULOG}"
DIAG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S48: 诊断日志标记 post_queue_not_ready" "reason_code=post_queue_not_ready" "${DIAG}"
stop_stub

# ============== S49 running 后 /queue/services 500：锚点保留，不重置不延后 =============
echo "-- S49 观测 running 后 /queue/services 临时 500：计时锚点保留并按期收口"
CASE="s49"
start_stub "${CASE}" --ready-after 60 --queue-running-after 4 --queue-services-fail-after 8
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s49" "AG_DEPLOY_TIMEOUT=120" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=8" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60" \
  "AG_DEPLOY_PROGRESS_INTERVAL=10"; RC=$?
check_eq "S49: exit=1（接口 500 不把计时重置/延后到总窗口）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S49: reason_code=post_queue_not_ready" "post_queue_not_ready" "$(jf "$F" 'd["failure"].get("reason_code","")')"
check_eq "S49: queue_done_at 仍保留（单调）" "True" "$(jf "$F" 'bool(d.get("queue_done_at"))')"
check_eq "S49: 收口早于总窗口（waited<40s）" "True" "$(jf "$F" 'd.get("waited_seconds",0) < 40')"
DIAG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S49: 诊断日志记录 services 500" "GET /api/open/queue/services -> 500" "${DIAG}"
stop_stub

# ============== S50 running 后 item 消失：锚点保留 =============
echo "-- S50 观测 running 后任务项消失：计时锚点保留并按期收口"
CASE="s50"
start_stub "${CASE}" --ready-after 60 --queue-running-after 4 --queue-services-empty-after 8
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s50" "AG_DEPLOY_TIMEOUT=120" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=8" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60" \
  "AG_DEPLOY_PROGRESS_INTERVAL=10"; RC=$?
check_eq "S50: exit=1（item 消失不重置锚点）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S50: reason_code=post_queue_not_ready" "post_queue_not_ready" "$(jf "$F" 'd["failure"].get("reason_code","")')"
check_eq "S50: queue_done_at 仍保留" "True" "$(jf "$F" 'bool(d.get("queue_done_at"))')"
check_eq "S50: 收口早于总窗口（waited<40s）" "True" "$(jf "$F" 'd.get("waited_seconds",0) < 40')"
stop_stub

# ============== S51 旧 Genet 无 services / item 缺失：不启动计时 =============
echo "-- S51 旧 Genet 无 /queue/services 或 item 缺失：不启动 post-queue 计时，不误杀"
for QMODE in 404 missing; do
  CASE="s51_${QMODE}"
  start_stub "${CASE}" --ready-after 3.5 --queue-services "${QMODE}"
  if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
  run_deploy "${CASE}" "${PARAMS}" "t-s51-${QMODE}" "AG_DEPLOY_TIMEOUT=60" \
    "AG_DEPLOY_POST_QUEUE_TIMEOUT=1" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
  check_eq "S51[${QMODE}]: exit=0（无任务级队列不启动上限）" "0" "${RC}"
  assert_state "${CASE}" "ready" "none"
  F="${RUN_OUT_DIR}/deploy-state.json"
  check_eq "S51[${QMODE}]: 不写 queue_done_at" "null" "$(jf "$F" 'd.get("queue_done_at")')"
  ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
  if grep -q "post_queue_not_ready" "${ULOG}" 2>/dev/null; then bad "S51[${QMODE}]: 不应误杀"; else ok "S51[${QMODE}]: 未误杀"; fi
  stop_stub
done

# ============== S52 阈值内 ready：正常成功 =============
echo "-- S52 阈值内 ready：正常成功，不误报"
CASE="s52"
start_stub "${CASE}" --ready-after 6 --queue-running-after 0.1
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s52" "AG_DEPLOY_TIMEOUT=60" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=10" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
check_eq "S52: exit=0（阈值内 ready）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S52: 已记录 queue_done_at" "True" "$(jf "$F" 'bool(d.get("queue_done_at"))')"
ULOG="$(cat "${RUN_OUT_DIR}/logs/deploy.log" 2>/dev/null)"
if grep -q "post_queue_not_ready" "${ULOG}" 2>/dev/null; then bad "S52: 不应误报"; else ok "S52: 未误报"; fi
stop_stub

# ============== S53 AG_DEPLOY_POST_QUEUE_TIMEOUT=0/off 关闭 =============
echo "-- S53 AG_DEPLOY_POST_QUEUE_TIMEOUT=0/off：关闭上限，保持旧行为"
for PVAL in 0 off; do
  CASE="s53_${PVAL}"
  start_stub "${CASE}" --ready-after 3 --queue-running-after 0.1
  if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
  run_deploy "${CASE}" "${PARAMS}" "t-s53-${PVAL}" "AG_DEPLOY_TIMEOUT=60" \
    "AG_DEPLOY_POST_QUEUE_TIMEOUT=${PVAL}" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
  check_eq "S53[${PVAL}]: exit=0（关闭后不按 post-queue 收口）" "0" "${RC}"
  assert_state "${CASE}" "ready" "none"
  F="${RUN_OUT_DIR}/deploy-state.json"
  check_eq "S53[${PVAL}]: 关闭时不写 queue_done_at" "null" "$(jf "$F" 'd.get("queue_done_at")')"
  stop_stub
done

# ============== S54 总窗口先耗尽：仍按 deploy_timeout 收口 =============
echo "-- S54 总窗口先耗尽：仍按 deploy_timeout，不被 post-queue 覆盖"
CASE="s54"
start_stub "${CASE}" --ready-after 60 --queue-running-after 0.1
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
run_deploy "${CASE}" "${PARAMS}" "t-s54" "AG_DEPLOY_TIMEOUT=4" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=30" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
check_eq "S54: exit=1（总窗口耗尽）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S54: reason_code=deploy_timeout（总窗口优先）" "deploy_timeout" "$(jf "$F" 'd["failure"].get("reason_code","")')"
check_eq "S54: failure.reason=timeout" "timeout" "$(jf "$F" 'd["failure"].get("reason","")')"
stop_stub

# ============== S55 重启恢复 queue_done_at：锚点正确解析且单调保留 =============
echo "-- S55 重启恢复 queue_done_at：jq fromdateiso8601 解析旧锚点，不被新观测覆盖"
CASE="s55"
start_stub "${CASE}" --ready-after 3 --queue-running-after 0.1
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:${STUB_PORT}"; else BASE_URL="http://127.0.0.1:${STUB_PORT}"; fi
TASK="t-s55"; RN="$(relname "${TASK}" 1)"
OUT="${WORK}/${CASE}/out"; mkdir -p "${OUT}"
OLD_QDA="$("${PY}" -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(seconds=20)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"
"${PY}" -c 'import json,sys; json.dump({"release_name":sys.argv[2],"phase":"deploying","queue_done_at":sys.argv[3]}, open(sys.argv[1],"w",encoding="utf-8"), ensure_ascii=False)' \
  "${OUT}/deploy-state.json" "${RN}" "${OLD_QDA}"
run_deploy "${CASE}" "${PARAMS}" "${TASK}" "AG_DEPLOY_TIMEOUT=60" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=30" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
check_eq "S55: exit=0（恢复旧锚点且阈值内 ready）" "0" "${RC}"
assert_state "${CASE}" "ready" "none"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S55: queue_done_at 保持恢复的旧锚点（不被新时间覆盖）" "${OLD_QDA}" "$(jf "$F" 'd.get("queue_done_at","")')"
DIAG="$(cat "${RUN_OUT_DIR}/raw/diagnostics.log" 2>/dev/null)"
check_contains "S55: 诊断日志记录恢复锚点" "restored queue_done_at=${OLD_QDA}" "${DIAG}"
stop_stub

# ============== S56 重启恢复后 GET 持续失败：仍检查 post-queue 截止时间 =============
echo "-- S56 重启恢复后 release GET 持续失败：按恢复锚点收口，不拖到总窗口"
CASE="s56"; TASK="t-s56"; RN="$(relname "${TASK}" 1)"
OUT="${WORK}/${CASE}/out"; mkdir -p "${OUT}"
OLD_QDA="$("${PY}" -c 'import datetime; print((datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(seconds=10)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"
"${PY}" -c 'import json,sys; json.dump({"release_name":sys.argv[2],"phase":"deploying","queue_done_at":sys.argv[3]}, open(sys.argv[1],"w",encoding="utf-8"), ensure_ascii=False)' \
  "${OUT}/deploy-state.json" "${RN}" "${OLD_QDA}"
if [ "${MODE}" = "docker" ]; then BASE_URL="http://host.docker.internal:1"; else BASE_URL="http://127.0.0.1:1"; fi
SECONDS=0
run_deploy "${CASE}" "${PARAMS}" "${TASK}" "AG_DEPLOY_TIMEOUT=20" \
  "AG_DEPLOY_POST_QUEUE_TIMEOUT=4" "AG_DEPLOY_POLL_FAST_INTERVAL=1" "AG_DEPLOY_POLL_FAST_WINDOW=60"; RC=$?
DUR=$SECONDS
check_eq "S56: exit=1（GET 持续失败仍按 post-queue 截止收口）" "1" "${RC}"
assert_state "${CASE}" "blocked" "DEPLOY_BLOCKED"
F="${RUN_OUT_DIR}/deploy-state.json"
check_eq "S56: reason_code=post_queue_not_ready" "post_queue_not_ready" "$(jf "$F" 'd["failure"].get("reason_code","")')"
check_eq "S56: queue_done_at 保留恢复的旧锚点" "${OLD_QDA}" "$(jf "$F" 'd.get("queue_done_at","")')"
check_eq "S56: 早于总窗口 20s 收口（实际耗时 <15s）" "True" "$([ "${DUR}" -lt 15 ] && echo True || echo False)"

echo "== 结果：PASS=${PASS} FAIL=${FAIL} =="
[ "${FAIL}" -eq 0 ]

#!/bin/bash
# =============================================================================
# endpoint-probe 离线冒烟（宿主直跑，不需要 Docker / 集群 / 真实模型服务）
#
# 依赖：bash、jq、curl，以及测试用 python3（仅用于起本地 mock OpenAI 服务；
#       Runner 运行期仍只依赖 bash/jq/curl，镜像不装 Python）。
# 用法：bash runners/endpoint-probe/tests/smoke.sh
#
# 覆盖：
#   1. 单组兼容：metrics 仍三项，labels.group=1；workload 保持原有键。
#   2. 多行不同参数：第一组显式自定义、第二组空对象走各自缺省；两组都执行；
#      /models 只推断一次并全组共用；metrics 有两组 labels.group；整体全部成功才 succeeded。
#   3. 第二行非法（范围 + 类型）：exit 2、VALIDATION_ERROR 带行号/组号；任何请求（含 /models）都不发。
#   4. 第二组窗口用尽失败（可重试）：整体 failed/retryable=true，继续跑完第三组并保留成功组结果。
#   5. 第二组认证失败（不可重试）：整体 failed/retryable=false，第三组标 skipped 且不发请求。
# =============================================================================
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_SH="${HERE}/../run.sh"
MOCK="${HERE}/mock_openai.py"

for tool in bash jq curl python3; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "缺少测试依赖：${tool}" >&2; exit 1; }
done

TMP="$(mktemp -d)"
MOCK_PID=""
PORT_FILE=""
REQ_FILE=""
PORT=""
URL=""

cleanup() {
  if [ -n "${MOCK_PID}" ]; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP}"
}
trap cleanup EXIT

PASS=0
FAIL=0
ok()  { PASS=$(( PASS + 1 )); printf '  PASS  %s\n' "$1"; }
bad() { FAIL=$(( FAIL + 1 )); printf '  FAIL  %s\n' "$1"; }

check_json() {   # $1=用例名  $2=result.json 路径  $3=jq 断言表达式
  local name="$1" file="$2" expr="$3"
  if jq -e "${expr}" "${file}" >/dev/null 2>&1; then ok "${name}"
  else bad "${name}：断言未通过 ${expr}（文件见 ${file}）"; fi
}

check_jsonl() {  # $1=用例名  $2=请求日志 JSONL  $3=对 slurp 后数组的 jq 断言表达式
  local name="$1" file="$2" expr="$3"
  if jq -e -s "${expr}" "${file}" >/dev/null 2>&1; then ok "${name}"
  else bad "${name}：断言未通过 ${expr}（文件见 ${file}）"; fi
}

start_mock() {   # $1=用例名  其余参数透传给 mock（如 --fail-mt 2 --fail-status 401）
  local name="$1"; shift
  local dir="${TMP}/mock-${name}"
  mkdir -p "${dir}"
  PORT_FILE="${dir}/port"
  REQ_FILE="${dir}/requests.jsonl"
  : > "${REQ_FILE}"
  rm -f "${PORT_FILE}"
  python3 "${MOCK}" --port-file "${PORT_FILE}" --requests "${REQ_FILE}" "$@" \
    >"${dir}/server.out" 2>"${dir}/server.err" &
  MOCK_PID=$!
  local i
  for i in $(seq 1 100); do
    [ -s "${PORT_FILE}" ] && break
    kill -0 "${MOCK_PID}" 2>/dev/null || break
    sleep 0.05
  done
  if [ ! -s "${PORT_FILE}" ]; then
    echo "mock server 启动失败：${name}" >&2
    cat "${dir}/server.err" >&2 || true
    exit 1
  fi
  PORT="$(cat "${PORT_FILE}")"
  URL="http://127.0.0.1:${PORT}"
}

stop_mock() {
  if [ -n "${MOCK_PID}" ]; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
    MOCK_PID=""
  fi
}

run_probe() {    # $1=输出目录  其余参数透传给 run.sh；公共 env 一律清空，避免宿主环境泄漏
  local out="$1"; shift
  env -u AG_PARAMS_FILE -u AG_SERVED_URL -u AG_SERVED_MODEL_NAME -u ENDPOINT_API_KEY \
    AG_OUTPUT_DIR="${out}" bash "${RUN_SH}" "$@" >"${out}.stdout" 2>"${out}.stderr"
}

echo "== 1. 单组兼容：labels.group=1，workload 保持原有键 =="
start_mock single
printf '{"wait_timeout_seconds":5}\n' > "${TMP}/single.jsonl"
OUT1="${TMP}/out1"
run_probe "${OUT1}" --params-file "${TMP}/single.jsonl" --url "${URL}" --model_name mock-model
rc=$?
if [ "${rc}" = 0 ]; then ok "单组 exit=0"; else bad "单组：期望 exit=0，得到 ${rc}"; fi
check_json "单组 succeeded / schema 2.0 / 三项指标" "${OUT1}/result.json" \
  '.schema_version=="2.0" and .status=="succeeded" and .error==null and .runner.name=="endpoint-probe" and (.metrics|length)==3'
check_json "单组 metrics 的 labels.group 为数字 1，且 (name,statistic,labels) 唯一" "${OUT1}/result.json" \
  '([.metrics[].labels.group] | unique) == [1]
   and ([.metrics[].labels.group | type] | unique) == ["number"]
   and (([.metrics[] | (.name + "|" + .statistic + "|" + (.labels|tojson))] | length)
        == ([.metrics[] | (.name + "|" + .statistic + "|" + (.labels|tojson))] | unique | length))
   and ([.metrics[] | select(.name=="precheck_attempts")][0].value == 1)
   and ([.metrics[] | select(.name=="precheck_last_http_status")][0].value == 200)'
check_json "单组 workload 保持原有键（无 groups / group_count）" "${OUT1}/result.json" \
  '.workload.model_name=="mock-model" and .workload.max_tokens==1 and .workload.stream==true
   and (.workload|has("groups")|not) and (.workload|has("group_count")|not)'
check_jsonl "单组只发一次 chat 请求、不访问 /models" "${REQ_FILE}" \
  '([.[] | select(.method=="POST" and .path=="/v1/chat/completions")] | length) == 1
   and ([.[] | select(.method=="GET" and .path=="/v1/models")] | length) == 0'
grep -Fq '[组 1/1]' "${OUT1}/logs/probe.log" && ok "日志带组号 [组 1/1]" || bad "日志缺少组号 [组 1/1]"
stop_mock

echo "== 2. 多行独立参数：第二行空对象回落到自己的缺省；两组都执行；模型名只推断一次 =="
start_mock multi
cat > "${TMP}/multi.jsonl" <<'EOF'
{"wait_timeout_seconds":5,"retry_interval_seconds":1,"max_tokens":2,"stream":false}

# 第二组全部走缺省：wait=600 / interval=15 / max_tokens=1 / stream=true
{}
EOF
OUT2="${TMP}/out2"
run_probe "${OUT2}" --params-file "${TMP}/multi.jsonl" --url "${URL}"
rc=$?
if [ "${rc}" = 0 ]; then ok "多行全部就绪 exit=0"; else bad "多行全部就绪：期望 exit=0，得到 ${rc}"; fi
check_json "整体 succeeded / error=null / notes 说明两组就绪" "${OUT2}/result.json" \
  '.status=="succeeded" and .error==null and (.notes | contains("全部 2 组探活就绪"))'
check_json "workload 两组参数各自独立（第一组自定义，第二组缺省 600/15/1/true）" "${OUT2}/result.json" \
  '.workload.group_count==2 and (.workload.groups|length)==2
   and .workload.groups[0].group==1
   and .workload.groups[0].wait_timeout_seconds==5 and .workload.groups[0].retry_interval_seconds==1
   and .workload.groups[0].max_tokens==2 and .workload.groups[0].stream==false
   and .workload.groups[0].status=="succeeded"
   and .workload.groups[1].group==2
   and .workload.groups[1].wait_timeout_seconds==600 and .workload.groups[1].retry_interval_seconds==15
   and .workload.groups[1].max_tokens==1 and .workload.groups[1].stream==true
   and .workload.groups[1].status=="succeeded"
   and .workload.max_tokens==2 and .workload.stream==false'
check_json "metrics 有 6 条、三指标各两组，labels.group 为数字 1/2，键唯一" "${OUT2}/result.json" \
  '(.metrics|length)==6
   and ([.metrics[] | select(.name=="precheck_attempts") | .labels.group] == [1,2])
   and ([.metrics[] | select(.name=="precheck_wait_seconds") | .labels.group] == [1,2])
   and ([.metrics[] | select(.name=="precheck_last_http_status") | .labels.group] == [1,2])
   and ([.metrics[].labels.group | type] | unique) == ["number"]
   and (([.metrics[] | (.name + "|" + .statistic + "|" + (.labels|tojson))] | length)
        == ([.metrics[] | (.name + "|" + .statistic + "|" + (.labels|tojson))] | unique | length))
   and ([.metrics[] | select(.name=="precheck_attempts") | .value] == [1,1])
   and ([.metrics[] | select(.name=="precheck_last_http_status") | .value] == [200,200])'
check_jsonl "/models 只推断一次；两次 chat 各自携带本组 max_tokens/stream 与同一模型名" "${REQ_FILE}" \
  '([.[] | select(.method=="GET" and .path=="/v1/models")] | length) == 1
   and ([.[] | select(.method=="POST" and .path=="/v1/chat/completions")] | length) == 2
   and ([.[] | select(.method=="POST")][0].body.model == "mock-model")
   and ([.[] | select(.method=="POST")][0].body.max_tokens == 2)
   and (([.[] | select(.method=="POST")][0].body.stream // false) == false)
   and ([.[] | select(.method=="POST")][1].body.model == "mock-model")
   and ([.[] | select(.method=="POST")][1].body.max_tokens == 1)
   and ([.[] | select(.method=="POST")][1].body.stream == true)'
if [ -s "${OUT2}/raw/group-1/last-response.txt" ] && [ -s "${OUT2}/raw/group-2/last-response.txt" ]; then
  ok "raw/group-1、raw/group-2 各自保留原始响应"
else
  bad "raw 分组响应文件缺失"
fi
if grep -Fq '[组 1/2]' "${OUT2}/logs/probe.log" && grep -Fq '[组 2/2]' "${OUT2}/logs/probe.log"; then
  ok "日志逐组带 [组 i/2] 前缀"
else
  bad "日志缺少逐组前缀"
fi
stop_mock

echo "== 3. 第二行非法（范围 + 类型）：exit 2，所有记录先校验，不发起任何请求 =="
start_mock invalid
cat > "${TMP}/invalid.jsonl" <<'EOF'
{"wait_timeout_seconds":5,"retry_interval_seconds":1,"max_tokens":1,"stream":true}
{"wait_timeout_seconds":5,"retry_interval_seconds":0,"max_tokens":1,"stream":"true"}
EOF
OUT3="${TMP}/out3"
t0=$(date +%s)
run_probe "${OUT3}" --params-file "${TMP}/invalid.jsonl" --url "${URL}"
rc=$?
t1=$(date +%s)
if [ "${rc}" = 2 ] && [ $(( t1 - t0 )) -lt 5 ]; then ok "第二行非法 exit=2 且未等待/探测（$(( t1 - t0 ))s）"
else bad "第二行非法：期望 exit=2 且耗时 <5s，得到 exit=${rc}，耗时 $(( t1 - t0 ))s"; fi
check_json "result failed + VALIDATION_ERROR，说明带第 2 行/第 2 组与字段原因" "${OUT3}/result.json" \
  '.status=="failed" and .error.code=="VALIDATION_ERROR"
   and (.error.message | test("第 2 行") and test("第 2 组")
        and test("retry_interval_seconds") and test("stream"))'
if [ "$(jq -s 'length' "${REQ_FILE}")" = "0" ]; then
  ok "零请求：未发 chat，也未因缺模型名而请求 /models"
else
  bad "非法输入仍发起请求：$(cat "${REQ_FILE}")"
fi
stop_mock

echo "== 4. 第二组窗口用尽失败（可重试）：整体 failed，但继续跑完第三组并保留成功组结果 =="
start_mock retryable --fail-mt 2 --fail-status 500
cat > "${TMP}/retryable.jsonl" <<'EOF'
{"wait_timeout_seconds":5,"retry_interval_seconds":1,"max_tokens":1,"stream":true}
{"wait_timeout_seconds":0,"retry_interval_seconds":1,"max_tokens":2,"stream":true}
{"wait_timeout_seconds":5,"retry_interval_seconds":1,"max_tokens":3,"stream":true}
EOF
OUT4="${TMP}/out4"
run_probe "${OUT4}" --params-file "${TMP}/retryable.jsonl" --url "${URL}" --model_name mock-model
rc=$?
if [ "${rc}" = 1 ]; then ok "有组未就绪 exit=1"; else bad "期望 exit=1，得到 ${rc}"; fi
check_json "整体 failed / PRECHECK_FAILED / retryable=true，error 指明失败组 2" "${OUT4}/result.json" \
  '.status=="failed" and .error.code=="PRECHECK_FAILED" and .error.retryable==true
   and (.error.message | test("第 2 组") and test("输入第 2 行"))
   and .error.detail.group==2 and .error.detail.line==2 and .error.detail.last_http_status==500
   and .error.detail.failed_groups==[2]'
check_json "workload 保留三组：成功/失败/成功，失败说明写在组内" "${OUT4}/result.json" \
  '.workload.group_count==3
   and [.workload.groups[].status] == ["succeeded","failed","succeeded"]
   and .workload.groups[1].precheck_attempts==1
   and .workload.groups[1].precheck_last_http_status==500
   and .workload.groups[1].error.code=="PRECHECK_FAILED"
   and .workload.groups[1].error.retryable==true'
check_json "失败组/成功组仍各有三项 metrics，labels.group 覆盖 1/2/3" "${OUT4}/result.json" \
  '(.metrics|length)==9
   and ([.metrics[] | select(.name=="precheck_attempts") | .labels.group] == [1,2,3])
   and ([.metrics[] | select(.name=="precheck_attempts") | .value] == [1,1,1])
   and ([.metrics[] | select(.name=="precheck_last_http_status") | .value] == [200,500,200])'
check_json "notes 标注成功组与失败组" "${OUT4}/result.json" \
  '.notes | contains("成功组：[1,3]") and contains("失败组：[2]")'
check_jsonl "可重试失败后仍访问第三组：chat 共 3 次" "${REQ_FILE}" \
  '([.[] | select(.method=="POST" and .path=="/v1/chat/completions")] | length) == 3
   and ([.[] | select(.method=="POST") | .body.max_tokens] == [1,2,3])'
stop_mock

echo "== 5. 第二组认证失败（不可重试）：整体 failed/retryable=false，第三组 skipped 且不发请求 =="
start_mock auth --fail-mt 2 --fail-status 401
OUT5="${TMP}/out5"
run_probe "${OUT5}" --params-file "${TMP}/retryable.jsonl" --url "${URL}" --model_name mock-model
rc=$?
if [ "${rc}" = 1 ]; then ok "认证失败 exit=1"; else bad "期望 exit=1，得到 ${rc}"; fi
check_json "整体 failed / PRECHECK_FAILED / retryable=false，error 指明失败组 2" "${OUT5}/result.json" \
  '.status=="failed" and .error.code=="PRECHECK_FAILED" and .error.retryable==false
   and (.error.message | test("第 2 组") and test("输入第 2 行") and test("认证失败"))
   and .error.detail.group==2 and .error.detail.last_http_status==401
   and .error.detail.failed_groups==[2]'
check_json "workload 第三组标 skipped（未执行）；已有成功组结果保留" "${OUT5}/result.json" \
  '.workload.group_count==3
   and [.workload.groups[].status] == ["succeeded","failed","skipped"]
   and .workload.groups[1].precheck_attempts==1
   and .workload.groups[1].precheck_last_http_status==401
   and .workload.groups[1].error.retryable==false
   and .workload.groups[2].precheck_attempts==0
   and .workload.groups[2].precheck_wait_seconds==0
   and .workload.groups[2].precheck_last_http_status==0
   and .workload.groups[2].error==null'
check_json "metrics 仍覆盖三组（skipped 组为 0），labels.group 唯一" "${OUT5}/result.json" \
  '(.metrics|length)==9
   and ([.metrics[] | select(.name=="precheck_attempts") | .labels.group] == [1,2,3])
   and ([.metrics[] | select(.name=="precheck_attempts") | .value] == [1,1,0])
   and ([.metrics[] | select(.name=="precheck_last_http_status") | .value] == [200,401,0])'
check_json "notes 标注成功组、失败组与跳过组" "${OUT5}/result.json" \
  '.notes | contains("成功组：[1]") and contains("失败组：[2]") and contains("跳过组：[3]")'
check_jsonl "不可重试失败后第三组不再发请求：chat 仅 2 次，且没有 max_tokens=3" "${REQ_FILE}" \
  '([.[] | select(.method=="POST" and .path=="/v1/chat/completions")] | length) == 2
   and ([.[] | select(.method=="POST" and .body.max_tokens==3)] | length) == 0'
stop_mock

echo
echo "结果：PASS=${PASS} FAIL=${FAIL}"
[ "${FAIL}" = 0 ]

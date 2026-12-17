#!/bin/bash
# =============================================================================
# sleep Runner 离线冒烟（宿主直跑，不需要 Docker / 集群 / 被测服务）
#
# 覆盖：
#   1. --params-file 通道 + 正常睡满（2s）→ exit 0，result.json 合规（D-74/schema 2.0）
#   2. 空输入合法（全走缺省 duration_seconds=0，立即成功）
#   3. $AG_PARAMS_FILE 环境变量通道
#   4. 负数 / 浮点 / 未声明字段 → exit 2（§5.8 参数错误）
#   5. 多行 JSONL：注释/空白行跳过，各条独立套缺省值并按顺序累计（含 result.json.groups）
#   6. 多行中后一行非法 → 先全量校验，exit 2 且不会先睡前面已合法的组；错误带原行号/组号
#
# 依赖：bash、jq。用法：bash runners/sleep/tests/smoke.sh
# =============================================================================
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_SH="${HERE}/../run.sh"

command -v jq >/dev/null 2>&1 || { echo "缺少 jq" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0
ok()   { PASS=$(( PASS + 1 )); printf '  PASS  %s\n' "$1"; }
bad()  { FAIL=$(( FAIL + 1 )); printf '  FAIL  %s\n' "$1"; }

expect_exit() {  # $1=期望退出码  $2=用例名  之后：要执行的命令
  local want="$1" name="$2"; shift 2
  local got=0
  "$@" >/dev/null 2>&1 || got=$?
  if [ "$got" = "$want" ]; then ok "${name}（exit=${got}）"; else bad "${name}：期望 exit=${want}，得到 ${got}"; fi
}

check_json() {   # $1=用例名  $2=result.json 路径  $3=jq 断言表达式
  local name="$1" file="$2" expr="$3"
  if jq -e "${expr}" "${file}" >/dev/null 2>&1; then ok "${name}"
  else bad "${name}：断言未通过 ${expr}（内容见 ${file}）"; fi
}

echo "== 1. --params-file 通道 + 正常睡满 =="
printf '{"duration_seconds":2}\n' > "${TMP}/p1.jsonl"
OUT1="${TMP}/out1"
t0=$(date +%s)
AG_OUTPUT_DIR="$OUT1" bash "$RUN_SH" --params-file "${TMP}/p1.jsonl" >/dev/null 2>&1
rc=$?; t1=$(date +%s)
if [ "$rc" = 0 ] && [ $(( t1 - t0 )) -ge 2 ]; then ok "exit=0 且真实耗时 >= 2s（$(( t1 - t0 ))s）"
else bad "exit=${rc}，耗时 $(( t1 - t0 ))s（应 >= 2s）"; fi
check_json "result.json schema 2.0 / succeeded / 空 metrics / 身份三元组" "$OUT1/result.json" \
  '.schema_version=="2.0" and .status=="succeeded" and (.metrics==[]) and .task_id=="local" and .attempt_no==1 and .runner_seq==1 and .runner.name=="sleep" and (.error==null)'
check_json "workload.duration_seconds 记录入参" "$OUT1/result.json" '.workload.duration_seconds==2'
[ -s "$OUT1/logs/sleep.log" ] && ok "logs/sleep.log 落盘" || bad "logs/sleep.log 缺失"

echo "== 2. 空输入合法（缺省 0，立即成功） =="
OUT2="${TMP}/out2"
AG_OUTPUT_DIR="$OUT2" bash "$RUN_SH" >/dev/null 2>&1; rc=$?
if [ "$rc" = 0 ]; then ok "空输入 exit=0"; else bad "空输入：期望 exit=0，得到 ${rc}"; fi
check_json "空输入 result.json：duration_seconds=0" "$OUT2/result.json" '.status=="succeeded" and .workload.duration_seconds==0'

echo "== 3. AG_PARAMS_FILE 环境变量通道 =="
printf '{"duration_seconds":1}\n' > "${TMP}/p3.jsonl"
OUT3="${TMP}/out3"
t0=$(date +%s)
AG_OUTPUT_DIR="$OUT3" AG_PARAMS_FILE="${TMP}/p3.jsonl" bash "$RUN_SH" >/dev/null 2>&1
rc=$?; t1=$(date +%s)
if [ "$rc" = 0 ] && [ $(( t1 - t0 )) -ge 1 ]; then ok "env 通道 exit=0 且耗时 >= 1s"; else bad "env 通道：exit=${rc}，耗时 $(( t1 - t0 ))s"; fi

echo "== 3b. 多行 JSONL：注释/空白跳过，各条独立默认并累计 =="
cat > "${TMP}/pmulti.jsonl" <<'EOF'
# 第一组等待 1 秒
{"duration_seconds":1}

{}
{"duration_seconds":0}
EOF
OUTM="${TMP}/outm"
t0=$(date +%s)
AG_OUTPUT_DIR="$OUTM" bash "$RUN_SH" --params-file "${TMP}/pmulti.jsonl" >/dev/null 2>&1
rc=$?; t1=$(date +%s)
if [ "$rc" = 0 ] && [ $(( t1 - t0 )) -ge 1 ]; then ok "多行 exit=0 且总耗时 >= 1s（$(( t1 - t0 ))s）"
else bad "多行：exit=${rc}，耗时 $(( t1 - t0 ))s（应 exit=0 且 >=1s）"; fi
check_json "三组都生效：总时长=1，groups 依次为 1/0/0（缺省与显式 0 都保留）" "$OUTM/result.json" \
  '.status=="succeeded" and .workload.duration_seconds==1 and .workload.group_count==3 and .workload.groups==[{"group":1,"duration_seconds":1},{"group":2,"duration_seconds":0},{"group":3,"duration_seconds":0}]'
check_json "notes 说明多组累计" "$OUTM/result.json" \
  '.notes | contains("共 3 组") and contains("累计等待 1s")'
if grep -q '共 3 组，总时长 1s' "$OUTM/logs/sleep.log" && grep -q '第 3/3 组：duration_seconds=0' "$OUTM/logs/sleep.log"; then
  ok "日志写明组数、总时长与每组时长"
else
  bad "日志缺少组数/总时长/每组时长"
fi

echo "== 3c. 多行中后一行非法：全量校验后才执行（不得先睡第一组） =="
cat > "${TMP}/pbadsecond.jsonl" <<'EOF'
# 第一组若被先执行会睡 10 秒；正确实现应在解析阶段就退出
{"duration_seconds":10}

{"duration_seconds":-1}
EOF
OUTB="${TMP}/outbadsecond"
t0=$(date +%s)
AG_OUTPUT_DIR="$OUTB" bash "$RUN_SH" --params-file "${TMP}/pbadsecond.jsonl" >/dev/null 2>&1
rc=$?; t1=$(date +%s)
elapsed=$(( t1 - t0 ))
if [ "$rc" = 2 ] && [ "$elapsed" -lt 5 ]; then ok "后续记录非法 exit=2 且未等待第一组（${elapsed}s）"
else bad "后续记录非法：期望 exit=2 且耗时 <5s，得到 exit=${rc}，耗时 ${elapsed}s"; fi
check_json "错误说明带原文件行号（第 4 行）与组号（第 2 组）" "$OUTB/result.json" \
  '.status=="failed" and .error.code=="VALIDATION_ERROR" and (.error.message | test("第 4 行") and test("第 2 组") and test("duration_seconds"))'

echo "== 4. 参数错误 → exit 2 =="
printf '{"duration_seconds":-1}\n' > "${TMP}/pneg.jsonl"
OUT4="${TMP}/out4"
expect_exit 2 "负数拒绝" env AG_OUTPUT_DIR="$OUT4" bash "$RUN_SH" --params-file "${TMP}/pneg.jsonl"
check_json "失败路径也写 result.json（status=failed + error.code）" "$OUT4/result.json" \
  '.status=="failed" and .error.code=="VALIDATION_ERROR"'

printf '{"duration_seconds":1.5}\n' > "${TMP}/pfloat.jsonl"
expect_exit 2 "浮点拒绝" env AG_OUTPUT_DIR="${TMP}/out5" bash "$RUN_SH" --params-file "${TMP}/pfloat.jsonl"

printf '{"foo":1}\n' > "${TMP}/punknown.jsonl"
expect_exit 2 "未声明字段从严拒绝" env AG_OUTPUT_DIR="${TMP}/out6" bash "$RUN_SH" --params-file "${TMP}/punknown.jsonl"

echo
echo "结果：PASS=${PASS} FAIL=${FAIL}"
[ "$FAIL" = 0 ]

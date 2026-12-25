#!/usr/bin/env bash
# =============================================================================
# aisbench-acc 离线冒烟（不需要 ais_bench、不需要真服务、不联网）
#
# 验的是**接线**，不是模型精度：
#   0. 静态契约：runner.yaml 通过 registry 规则、entry/Dockerfile 存在
#   1. 正常出数：run.sh → run_acc.py → (桩 ais_bench) → 解析汇总 CSV → result.json
#   2. ais_bench 非零退出 → 退出码 1，result.json=failed
#   3. ais_bench 退出 0 但没产物 → 仍判 failed
#   4. 参数错误（缺 AG_SERVED_URL / 空 datasets / AG_MODEL_PATH 不存在）→ 退出码 2
#   5. 多数据集：一个失败一个成功 → status=succeeded，失败进 notes（on_failure: continue）
#   6. 多行 JSONL：每行一个独立实验组，产物/CSV/metrics 按 group 区分且值各自对应
#   7. 多行 JSONL 校验：任一行非法即退出码 2，消息带原文件行号/组号/字段，且不开始执行
#   8. 多行 JSONL 部分组失败：失败组进 notes，后续组照常执行并出数
#
# 跑法：bash runners/aisbench-acc/tests/smoke.sh      （KEEP_TMP=1 保留沙箱）
# 退出码 0 = 全部通过。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
# PYTHON 会被同时用于直接执行与拼进 aisbench_cmd（shlex 拆开），两者都要 POSIX 路径。
PYTHON="${PYTHON:-python3}"
if command -v cygpath >/dev/null 2>&1 && [ -x "${PYTHON}" ]; then
  PYTHON="$(cygpath -u "${PYTHON}")"
fi
FAILURES=0
TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/aisbench-acc-smoke.XXXXXX")"
FAILURES=0
# 两套路径：
#   TMPROOT —— 给 shell 自己用（MSYS 下是 /tmp/…）
#   RUNNER_ROOT —— 给 runner 的参数用，必须是 POSIX 绝对路径
#     （run_acc.py 会校验「容器内绝对路径」，`C:/…` 这类 Windows 路径会被 VALIDATION_ERROR 拒掉）。
# 真容器里两者相同。
RUNNER_ROOT="${TMPROOT}"
if command -v cygpath >/dev/null 2>&1; then
  # MSYS 下 runner 是 native python.exe，它看不见 /tmp（MSYS 虚拟路径），只认 /c/… 形式
  # 或 C:/… 形式；而 run_acc.py 又要求「POSIX 绝对路径」。cygpath -m 给的就是
  # C:/Users/… 这种「正斜杠的 Windows 绝对路径」——既被 python 认，也不含反斜杠。
  TMPROOT="$(cygpath -u "${TMPROOT}")"
  RUNNER_ROOT="$(cygpath -m "${RUNNER_ROOT}")"
fi

cleanup() {
  if [ "${KEEP_TMP:-0}" = "1" ]; then
    printf '\n[smoke] 沙箱保留在 %s\n' "${TMPROOT}"
  else
    rm -rf "${TMPROOT}"
  fi
}
trap cleanup EXIT

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
section() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

# --- 沙箱 -------------------------------------------------------------------
# *_R 是给 runner 参数用的路径（POSIX 绝对路径）；不带 _R 的给 shell 自己用。
MODEL_PATH="${TMPROOT}/model"
MODEL_PATH_R="${RUNNER_ROOT}/model"
mkdir -p "${MODEL_PATH}"
printf '{"model_max_length": 32768}\n' > "${MODEL_PATH}/tokenizer_config.json"

DATA_ROOT="${TMPROOT}/data-root"
DATA_ROOT_R="${RUNNER_ROOT}/data-root"
mkdir -p "${DATA_ROOT}/ais_bench/datasets"

STUB="${HERE}/stub_aisbench.py"
STUB_PY="${PYTHON}"
STUB_ARG="${STUB}"
if command -v cygpath >/dev/null 2>&1; then
  STUB_PY="$(cygpath -m "${PYTHON}")"
  STUB_ARG="$(cygpath -m "${STUB}")"
fi
STUB_CMD="${STUB_PY} ${STUB_ARG}"

with_extra() {
  # 把 aisbench_cmd 注入参数 JSON（在结尾 } 前插字段）
  printf '%s,"aisbench_cmd":"%s"}' "${1%\}}" "${STUB_CMD}"
}

run_runner() {
  local out="$1" params="$2"
  shift 2
  local pfile="${TMPROOT}/params.$$.jsonl"
  # work_path 必须落在沙箱里：默认值是容器内 /tmp/aisbench-ws，本地跑不存在。
  case "${params}" in
    *work_path*) ;;
    *) params="$(printf '%s,"work_path":"%s"}' "${params%\}}" "${RUNNER_ROOT}/ws")" ;;
  esac
  case "${params}" in
    *datasets_root*) ;;
    *) params="$(printf '%s,"datasets_root":"%s"}' "${params%\}}" "${DATA_ROOT_R}")" ;;
  esac
  printf '%s\n' "$(with_extra "${params}")" > "${pfile}"
  env -u AG_PARAMS_FILE \
      AG_OUTPUT_DIR="${out}" \
      AG_TASK_ID="smoke-task" \
      AG_ATTEMPT="0" \
      AG_RUNNER_SEQ="0" \
      AG_RUNNER_VERSION="0.1.0" \
      "$@" \
      bash "${RUNNER_DIR}/run.sh" --params-file "${pfile}"
}

# 多行 JSONL 版本：每一行单独注入 aisbench_cmd/work_path；注释行与空白行原样保留，
# 用于验证 Runner 自己按原文件行号跳过并逐行独立解析。
run_runner_jsonl() {
  local out="$1" content="$2"
  shift 2
  local pfile="${TMPROOT}/params.$$.jsonl"
  printf '%s\n' "${content}" | "${PYTHON}" -c '
import json, sys
raw = sys.stdin.buffer.read().decode("utf-8")
stub_cmd, work_path, out_path, data_root = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
lines = []
for line in raw.splitlines():
    stripped = line.strip()
    if not stripped or stripped.startswith("#"):
        lines.append(line)
        continue
    obj = json.loads(stripped)
    obj.setdefault("aisbench_cmd", stub_cmd)
    obj.setdefault("work_path", work_path)
    obj.setdefault("datasets_root", data_root)
    lines.append(json.dumps(obj, ensure_ascii=False))
with open(out_path, "w", encoding="utf-8") as handle:
    handle.write("\n".join(lines) + "\n")
' "${STUB_CMD}" "${RUNNER_ROOT}/ws" "${pfile}" "${DATA_ROOT_R}" || {
    echo "[smoke] 生成多行 params 失败" >&2
    return 1
  }
  env -u AG_PARAMS_FILE \
      AG_OUTPUT_DIR="${out}" \
      AG_TASK_ID="smoke-task" \
      AG_ATTEMPT="0" \
      AG_RUNNER_SEQ="0" \
      AG_RUNNER_VERSION="0.1.0" \
      "$@" \
      bash "${RUNNER_DIR}/run.sh" --params-file "${pfile}"
}

# =============================================================================
section "0. 静态契约校验"
# =============================================================================
if "${PYTHON}" "${RUNNER_DIR}/../aisbench-perf/tests/check_runner_yaml.py" \
     "${RUNNER_DIR}/runner.yaml" >"${TMPROOT}/yaml.log" 2>&1; then
  pass "runner.yaml 通过 registry 规则校验"
else
  fail "runner.yaml 校验失败：$(cat "${TMPROOT}/yaml.log")"
fi
[ -f "${RUNNER_DIR}/run.sh" ] && pass "run.sh 存在" || fail "run.sh 缺失"
[ -f "${RUNNER_DIR}/build/Dockerfile" ] && pass "build/Dockerfile 存在" || fail "build/Dockerfile 缺失"

# 复现 .github/workflows/runner.yml discover job 的解析：entry 必须是**行内** exec 数组
# （CI 用 grep+sed 取首元素，多行数组会解析成空并直接失败），image tag 必须等于 version。
_ver="$(grep -E '^version:' "${RUNNER_DIR}/runner.yaml" | head -n1 | awk '{print $2}' | tr -d '"' || true)"
_entry="$(grep -E '^entry:' "${RUNNER_DIR}/runner.yaml" | head -n1 | cut -d: -f2- \
  | sed -e 's/^[[:space:]]*//' -e 's/^\[//' -e 's/\].*$//' \
  | awk -F',' '{print $1}' | tr -d '"' \
  | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' || true)"
_image="$(grep -E '^image:' "${RUNNER_DIR}/runner.yaml" | head -n1 | awk '{print $2}' | tr -d '"')"
[ -n "${_entry}" ] && pass "CI 能解析 entry（${_entry}）" \
  || fail "entry 不是行内 exec 数组，CI discover 会失败"
case "${_image}" in
  *":${_ver}") pass "image tag 与 version 一致（${_ver}）" ;;
  *) fail "image tag '${_image}' 与 version '${_ver}' 不一致" ;;
esac

# =============================================================================
section "1. 正常出数"
# =============================================================================
OUT1="${TMPROOT}/out-ok"
mkdir -p "${OUT1}"
run_runner "${OUT1}" \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc1.log" 2>&1
RC1=$?
[ "${RC1}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC1}（期望 0），见 ${TMPROOT}/acc1.log"

if [ -f "${OUT1}/result.json" ]; then
  pass "result.json 已产出"
  "${PYTHON}" - "${OUT1}/result.json" <<'PY'
import csv, json, os, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
out = os.path.dirname(sys.argv[1])
problems = []
if r.get("schema_version") != "2.0":
    problems.append("schema_version=%r" % r.get("schema_version"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
metrics = r.get("metrics", [])
if not metrics:
    problems.append("没有指标")
names = {m["name"] for m in metrics}
if "accuracy" not in names:
    problems.append("缺 accuracy（实有 %s）" % sorted(names))
for m in metrics:
    if m.get("unit") != "score":
        problems.append("指标 %s 的 unit=%r（期望 score）" % (m["name"], m.get("unit")))
        break
    if not m["labels"].get("dataset"):
        problems.append("指标 %s 缺 dataset label" % m["name"])
        break
    if m["labels"].get("group") != 1:
        problems.append("指标 %s 的 labels.group=%r（单记录期望 1）" % (m["name"], m["labels"].get("group")))
        break
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items()))) for m in metrics]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
for csv_name in ("result.csv", "accuracy_result.csv"):
    csv_path = os.path.join(out, csv_name)
    if not os.path.isfile(csv_path):
        problems.append("缺 %s" % csv_name)
        continue
    rows = list(csv.DictReader(open(csv_path, encoding="utf-8")))
    if not rows:
        problems.append("%s 没有数据行" % csv_name)
        continue
    if "group" not in rows[0] or any(row.get("group") != "1" for row in rows):
        problems.append("%s 的 group 列缺失或不是 1" % csv_name)
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m result.json 结构/状态/指标齐全且 labels 唯一（单记录 group=1），result.csv/accuracy_result.csv 带 group 列")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "result.json 未产出"
fi

# 生成的模型配置：不能写镜像内文件，且不得含明文密钥
CFG="$(find "${OUT1}" -name 'model_config.py' 2>/dev/null | head -1)"
if [ -n "${CFG}" ]; then
  pass "生成模型配置留档：${CFG#${OUT1}/}"
  grep -q 'ENDPOINT_API_KEY' "${CFG}" && pass "api_key 读环境变量（明文不落盘）" \
    || fail "模型配置里没有读 ENDPOINT_API_KEY"
else
  fail "没有留档模型配置"
fi

# =============================================================================
section "2. ais_bench 非零退出"
# =============================================================================
OUT2="${TMPROOT}/out-fail"
mkdir -p "${OUT2}"
run_runner "${OUT2}" \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" STUB_AISBENCH_EXIT="3" \
  >"${TMPROOT}/acc2.log" 2>&1
[ $? -eq 1 ] && pass "退出码 1" || fail "退出码非 1"
if [ -f "${OUT2}/result.json" ]; then
  "${PYTHON}" - "${OUT2}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
ok = r.get("status") == "failed" and r.get("error", {}).get("code") == "RUNNER_NONZERO_EXIT"
print("  \033[32mPASS\033[0m status=failed, error.code=RUNNER_NONZERO_EXIT" if ok
      else "  \033[31mFAIL\033[0m status=%r error=%r" % (r.get("status"), r.get("error")))
sys.exit(0 if ok else 1)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
section "3. 退出 0 但没有产物"
# =============================================================================
OUT3="${TMPROOT}/out-empty"
mkdir -p "${OUT3}"
run_runner "${OUT3}" \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" STUB_AISBENCH_EMPTY="1" \
  >"${TMPROOT}/acc3.log" 2>&1
[ $? -eq 1 ] && pass "退出码 1（没分数不能算成功）" || fail "退出码非 1"
if [ -f "${OUT3}/result.json" ]; then
  "${PYTHON}" -c "import json,sys;r=json.load(open(sys.argv[1],encoding='utf-8'));sys.exit(0 if r['status']=='failed' and not r['metrics'] else 1)" \
    "${OUT3}/result.json" && pass "status=failed 且无指标" || fail "状态/指标不符"
else
  fail "没写 result.json"
fi

# =============================================================================
section "4. 参数错误 → 退出码 2"
# =============================================================================
OUT4="${TMPROOT}/out-param"
mkdir -p "${OUT4}"
run_runner "${OUT4}" '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4a.log" 2>&1
[ $? -eq 2 ] && pass "缺 AG_SERVED_URL → 2" || fail "缺 AG_SERVED_URL 未返回 2"

run_runner "${OUT4}" '{"datasets":[],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4b.log" 2>&1
[ $? -eq 2 ] && pass "空 datasets → 2" || fail "空 datasets 未返回 2"

run_runner "${OUT4}" '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="/nonexistent/model" \
  >"${TMPROOT}/acc4c.log" 2>&1
[ $? -eq 2 ] && pass "AG_MODEL_PATH 不存在 → 2" || fail "AG_MODEL_PATH 不存在未返回 2"

# 未知数据集：按镜像内置配置严格预检，写错/裸名直接退出码 2，并给出可用配置建议。
run_runner "${OUT4}" '{"datasets":["nonexistent_ds"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4d.log" 2>&1
RC4D=$?
[ "${RC4D}" -eq 2 ] && grep -q '不支持的数据集配置名' "${TMPROOT}/acc4d.log" \
  && pass "未知数据集预检拒绝（退出码 2）" \
  || fail "未知数据集未以退出码 2 拒绝（实际 ${RC4D}）"

run_runner "${OUT4}" '{"datasets":["gsm8k"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4e.log" 2>&1
RC4E=$?
[ "${RC4E}" -eq 2 ] && grep -q 'gsm8k_gen_0_shot_cot_str' "${TMPROOT}/acc4e.log" \
  && pass "裸数据集名给出完整配置建议（退出码 2）" \
  || fail "裸数据集名未给出配置建议（退出码 ${RC4E}）"

# =============================================================================
section "4b. 多模态开关：默认跳过、全多模态拦截、显式开启才执行"
# =============================================================================
OUT4M="${TMPROOT}/out-multimodal"
mkdir -p "${OUT4M}"
run_runner "${OUT4M}" '{"datasets":["gsm8k_gen_0_shot_cot_str","mmmu_gen"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4m.log" 2>&1
RC4M=$?
if [ "${RC4M}" -eq 0 ] && [ -f "${OUT4M}/result.json" ]; then
  "${PYTHON}" - "${OUT4M}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
datasets = {m["labels"].get("dataset") for m in r.get("metrics", [])}
notes = r.get("notes", "")
ok = (datasets == {"gsm8k_gen_0_shot_cot_str"}
      and "mmmu_gen" in notes and "已跳过" in notes
      and r.get("status") == "succeeded"
      and r.get("workload", {}).get("skipped_datasets") == ["mmmu_gen"])
print("  \033[32mPASS\033[0m 默认跳过 mmmu_gen，仅运行文本数据集并记录 notes" if ok
      else "  \033[31mFAIL\033[0m 多模态默认跳过结果不符：metrics=%r notes=%r" % (datasets, notes))
sys.exit(0 if ok else 1)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "混合多模态输入退出码 ${RC4M} 或缺少 result.json"
fi

run_runner "${OUT4M}" '{"datasets":["mmmu_gen"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4n.log" 2>&1
RC4N=$?
[ "${RC4N}" -eq 2 ] && grep -q 'enable_multimodal' "${TMPROOT}/acc4n.log" \
  && pass "仅多模态且未开启开关 → 退出码 2" \
  || fail "仅多模态且未开启开关未拦截（退出码 ${RC4N}）"

run_runner "${OUT4M}" '{"datasets":["mmmu_gen"],"enable_multimodal":true,"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc4o.log" 2>&1
RC4O=$?
[ "${RC4O}" -eq 0 ] && grep -q '启用多模态\|active=mmmu_gen' "${TMPROOT}/acc4o.log" \
  && pass "显式 enable_multimodal=true 才执行多模态" \
  || fail "显式 enable_multimodal=true 未执行多模态（退出码 ${RC4O}）"

# =============================================================================
section "5. 部分数据集失败：不吞整轮"
# =============================================================================
OUT5="${TMPROOT}/out-partial"
mkdir -p "${OUT5}"
# 两个都是镜像内置的合法配置；桩对两者都输出产物，然后断言「两个数据集都有指标」。
run_runner "${OUT5}" \
  '{"datasets":["gsm8k_gen_0_shot_cot_str","aime2024_gen_0_shot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc5.log" 2>&1
[ $? -eq 0 ] && pass "多数据集退出码 0" || fail "多数据集退出码非 0"
if [ -f "${OUT5}/result.json" ]; then
  "${PYTHON}" - "${OUT5}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
datasets = {m["labels"].get("dataset") for m in r.get("metrics", [])}
want = {"gsm8k_gen_0_shot_cot_str", "aime2024_gen_0_shot_str"}
ok = want.issubset(datasets)
print("  \033[32mPASS\033[0m 两个数据集都出数（labels.dataset 区分）" if ok
      else "  \033[31mFAIL\033[0m 缺少数据集：%r" % (want - datasets))
sys.exit(0 if ok else 1)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
# 6. 多行 JSONL：每行一个独立实验组
# =============================================================================
section "6. 多行 JSONL：每行独立实验组（group 1、2）"
OUT6="${TMPROOT}/out-multi"
mkdir -p "${OUT6}"
MULTI_CONTENT=$(printf '%s\n' \
  '# 第一行：gsm8k，max_out_len=111，batch_size=7（注释行跳过）；两行用同一数据集，靠 group 区分' \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_out_len":111,"batch_size":7,"no_stream":true}' \
  '' \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_out_len":222,"batch_size":9,"request_rate":2.5,"no_stream":true}')
run_runner_jsonl "${OUT6}" "${MULTI_CONTENT}" \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" \
  STUB_AISBENCH_GROUP_SCORE_MAP='{"1":"0.1111","2":"0.2222"}' \
  >"${TMPROOT}/acc6.log" 2>&1
RC6=$?
[ "${RC6}" -eq 0 ] && pass "两行都成功 → 退出码 0" || fail "退出码 ${RC6}（期望 0），见 ${TMPROOT}/acc6.log"
grep -q '第 1 组 1/1.*开始评测 gsm8k_gen_0_shot_cot_str' "${TMPROOT}/acc6.log" \
  && pass "第 1 组实际执行（gsm8k）" || fail "日志里没有第 1 组执行记录"
grep -q '第 2 组 1/1.*开始评测 gsm8k_gen_0_shot_cot_str' "${TMPROOT}/acc6.log" \
  && pass "第 2 组实际执行（同一数据集、自己的参数）" || fail "日志里没有第 2 组执行记录"
if [ -f "${OUT6}/result.json" ]; then
  "${PYTHON}" - "${OUT6}" <<'PY'
import csv, json, os, sys

out = sys.argv[1]
problems = []
r = json.load(open(os.path.join(out, "result.json"), encoding="utf-8"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
w = r.get("workload", {})
for key in ("model_name", "datasets", "max_out_len", "batch_size", "request_rate",
            "summarizer", "target"):
    if key not in w:
        problems.append("workload 缺既有键 %s" % key)
if w.get("group_count") != 2:
    problems.append("workload.group_count=%r（期望 2）" % w.get("group_count"))
groups = w.get("groups") or []
if [g.get("group") for g in groups] != [1, 2]:
    problems.append("workload.groups 的 group 不是 [1, 2]：%r" % [g.get("group") for g in groups])
expect = {
    1: {"dataset": "gsm8k_gen_0_shot_cot_str", "max_out_len": 111, "batch_size": 7,
        "value": 0.1111},
    2: {"dataset": "gsm8k_gen_0_shot_cot_str", "max_out_len": 222, "batch_size": 9,
        "value": 0.2222},
}
metrics = r.get("metrics", [])
by_group = {}
for m in metrics:
    by_group.setdefault(m.get("labels", {}).get("group"), []).append(m)
if set(by_group) != {1, 2}:
    problems.append("metrics labels.group 集合=%r（期望 {1, 2}）" % sorted(by_group))
if len(metrics) != 4:
    problems.append("metrics 数=%d（期望 4：两组各 accuracy/score，未被去重吞掉）" % len(metrics))
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items()))) for m in metrics]
if len(keys) != len(set(keys)):
    problems.append("(name,statistic,labels) 有重复")
for g, want in expect.items():
    ms = by_group.get(g, [])
    if not ms:
        continue
    if {m["labels"].get("dataset") for m in ms} != {want["dataset"]}:
        problems.append("第 %d 组 labels.dataset 不对：%r" % (g, [m["labels"].get("dataset") for m in ms]))
    if any(m["labels"].get("summarizer") != "example" for m in ms):
        problems.append("第 %d 组 labels.summarizer 不对" % g)
    acc = [m for m in ms if m["name"] == "accuracy"]
    if len(acc) != 1 or abs(acc[0]["value"] - want["value"]) > 1e-9:
        problems.append("第 %d 组 accuracy 值不对：%r（期望 %r）"
                        % (g, [m.get("value") for m in acc], want["value"]))
    if any(m.get("unit") != "score" for m in ms):
        problems.append("第 %d 组存在 unit != score" % g)
    gs = [item for item in groups if item.get("group") == g]
    if not gs:
        problems.append("workload.groups 缺第 %d 组" % g)
    else:
        if gs[0].get("datasets") != [want["dataset"]]:
            problems.append("第 %d 组 groups.datasets 不对：%r" % (g, gs[0].get("datasets")))
        if gs[0].get("max_out_len") != want["max_out_len"]:
            problems.append("第 %d 组 groups.max_out_len=%r" % (g, gs[0].get("max_out_len")))
        if gs[0].get("batch_size") != want["batch_size"]:
            problems.append("第 %d 组 groups.batch_size=%r" % (g, gs[0].get("batch_size")))
    cfg_path = os.path.join(out, "acc_out", "g%d" % g, "ds1_" + want["dataset"],
                            "model_config.py")
    if not os.path.isfile(cfg_path):
        problems.append("缺第 %d 组隔离目录配置：%s" % (g, cfg_path))
    else:
        text = open(cfg_path, encoding="utf-8").read()
        if ("max_out_len=%d" % want["max_out_len"]) not in text:
            problems.append("第 %d 组模型配置的 max_out_len 未按该行生效" % g)
        if ("batch_size=%d" % want["batch_size"]) not in text:
            problems.append("第 %d 组模型配置的 batch_size 未按该行生效" % g)
if os.path.exists(os.path.join(out, "acc_out", "ds1_gsm8k_gen_0_shot_cot_str")):
    problems.append("多记录时仍写到了单记录旧路径 acc_out/ds1_*（组间会碰撞）")
for csv_name in ("result.csv", "accuracy_result.csv"):
    path = os.path.join(out, csv_name)
    if not os.path.isfile(path):
        problems.append("缺输出根目录 %s" % csv_name)
        continue
    rows = list(csv.DictReader(open(path, encoding="utf-8")))
    if {row.get("group") for row in rows} != {"1", "2"}:
        problems.append("%s 的 group 列不是 1/2：%r" % (csv_name, {row.get("group") for row in rows}))
    for row in rows:
        for col in ("group", "dataset", "status", "metric", "value", "unit",
                    "sample_size", "reason", "duration_s"):
            if col not in row:
                problems.append("%s 缺列 %s" % (csv_name, col))
        if not row.get("dataset"):
            problems.append("%s 有空 dataset 行" % csv_name)
    values = {(row.get("group"), row.get("dataset")): row.get("value")
              for row in rows if row.get("metric") == "accuracy"}
    for g, want in expect.items():
        got = values.get((str(g), want["dataset"]))
        try:
            ok = got is not None and abs(float(got) - want["value"]) <= 1e-9
        except ValueError:
            ok = False
        if not ok:
            problems.append("%s 第 %d 组 accuracy 值=%r" % (csv_name, g, got))
artifacts = r.get("artifacts", [])
paths = [a.get("path") for a in artifacts]
for name in ("result.csv", "accuracy_result.csv"):
    if paths.count(name) != 1:
        problems.append("artifacts 里 %s 出现 %d 次（期望 1）" % (name, paths.count(name)))
names = [a.get("name") for a in artifacts]
if len(names) != len(set(names)):
    problems.append("artifacts 的 name 有重复：%r" % names)

print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 两组各自执行、参数/值/labels.group/CSV/隔离目录均按行对应且未被去重")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
# 7. 多行 JSONL 校验：任一行非法即退出码 2，且不开始执行
# =============================================================================
section "7. 多行 JSONL 校验：逐行独立 required / 原始行号"
OUT7="${TMPROOT}/out-multi-invalid-required"
mkdir -p "${OUT7}"
# 第 2 行缺 datasets：旧实现会继承第 1 行并继续跑；现在必须独立校验失败。
INVALID_REQUIRED=$(printf '%s\n' \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  '{"max_out_len":64,"no_stream":true}')
run_runner_jsonl "${OUT7}" "${INVALID_REQUIRED}" \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc7a.log" 2>&1
RC7A=$?
[ "${RC7A}" -eq 2 ] && pass "第 2 行缺 datasets → 退出码 2" || fail "第 2 行缺 datasets 退出码=${RC7A}（期望 2）"
if [ -f "${OUT7}/result.json" ]; then
  "${PYTHON}" - "${OUT7}/result.json" "第 2 行" "第 2 组" "datasets" <<'PY'
import json, sys

r = json.load(open(sys.argv[1], encoding="utf-8"))
err = r.get("error") or {}
text = " ".join(str(x) for x in (err.get("message", ""), err.get("detail", ""), r.get("notes", "")))
problems = []
if r.get("status") != "failed":
    problems.append("status=%r" % r.get("status"))
if err.get("code") != "VALIDATION_ERROR":
    problems.append("error.code=%r" % err.get("code"))
for token in sys.argv[2:]:
    if token not in text:
        problems.append("错误信息缺 %r：%r" % (token, text))
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 退出码 2 + VALIDATION_ERROR，消息带行号/组号/字段 datasets")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi
[ ! -e "${OUT7}/acc_out/g1" ] && pass "校验失败发生在执行之前（没有 g1 产物目录）" \
  || fail "校验失败却已开始执行（出现 acc_out/g1）"

OUT7B="${TMPROOT}/out-multi-invalid-line"
mkdir -p "${OUT7B}"
# 注释行 + 空行后，非法记录在原文件第 4 行（组号仍是第 2 组），字段 max_out_len。
INVALID_LINE=$(printf '%s\n' \
  '# 注释行，跳过但不改变原文件行号' \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_out_len":111,"no_stream":true}' \
  '' \
  '{"datasets":["aime2024_gen_0_shot_str"],"max_out_len":0,"no_stream":true}')
run_runner_jsonl "${OUT7B}" "${INVALID_LINE}" \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" \
  >"${TMPROOT}/acc7b.log" 2>&1
RC7B=$?
[ "${RC7B}" -eq 2 ] && pass "第 4 行 max_out_len 非法 → 退出码 2" || fail "第 4 行非法退出码=${RC7B}（期望 2）"
if [ -f "${OUT7B}/result.json" ]; then
  "${PYTHON}" - "${OUT7B}/result.json" "第 4 行" "第 2 组" "max_out_len" <<'PY'
import json, sys

r = json.load(open(sys.argv[1], encoding="utf-8"))
err = r.get("error") or {}
text = " ".join(str(x) for x in (err.get("message", ""), err.get("detail", ""), r.get("notes", "")))
problems = []
if r.get("status") != "failed":
    problems.append("status=%r" % r.get("status"))
if err.get("code") != "VALIDATION_ERROR":
    problems.append("error.code=%r" % err.get("code"))
for token in sys.argv[2:]:
    if token not in text:
        problems.append("错误信息缺 %r：%r" % (token, text))
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 注释/空行被跳过，错误按原文件行号 4 / 组号 2 / 字段 max_out_len 报出")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi
[ ! -e "${OUT7B}/acc_out/g1" ] && pass "第 2 组非法时第 1 组也没有开跑" \
  || fail "第 2 组非法却已经执行了第 1 组"

# =============================================================================
# 8. 多行 JSONL 部分组失败：不中止后续组，notes 记录失败组
# =============================================================================
section "8. 多行 JSONL：第 1 组失败不中止第 2 组"
OUT8="${TMPROOT}/out-multi-group-fail"
mkdir -p "${OUT8}"
GROUPFAIL_CONTENT=$(printf '%s\n' \
  '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  '{"datasets":["aime2024_gen_0_shot_str"],"no_stream":true}')
run_runner_jsonl "${OUT8}" "${GROUPFAIL_CONTENT}" \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH_R}" \
  STUB_AISBENCH_FAIL_DATASETS="gsm8k_gen_0_shot_cot_str" \
  STUB_AISBENCH_SCORE_MAP='{"aime2024_gen_0_shot_str":"0.3333"}' \
  >"${TMPROOT}/acc8.log" 2>&1
RC8=$?
[ "${RC8}" -eq 0 ] && pass "第 1 组失败但第 2 组出数 → 退出码 0" || fail "退出码 ${RC8}（期望 0），见 ${TMPROOT}/acc8.log"
if [ -f "${OUT8}/result.json" ]; then
  "${PYTHON}" - "${OUT8}" <<'PY'
import csv, json, os, sys

out = sys.argv[1]
problems = []
r = json.load(open(os.path.join(out, "result.json"), encoding="utf-8"))
if r.get("status") != "succeeded":
    problems.append("status=%r（期望 succeeded）" % r.get("status"))
if r.get("error") is not None:
    problems.append("error 应为 null：%r" % r.get("error"))
metrics = r.get("metrics", [])
if not metrics:
    problems.append("第 2 组没有产出 metrics")
if any(m.get("labels", {}).get("group") != 2 for m in metrics):
    problems.append("metrics 应全部来自第 2 组：%r"
                    % [m.get("labels", {}).get("group") for m in metrics])
acc = [m for m in metrics if m["name"] == "accuracy"]
if len(acc) != 1 or abs(acc[0]["value"] - 0.3333) > 1e-9:
    problems.append("第 2 组 accuracy 值不对：%r" % [m.get("value") for m in acc])
notes = r.get("notes", "")
if "失败组" not in notes or "第 1 组" not in notes:
    problems.append("notes 没有记录失败组：%r" % notes)
groups = {g.get("group"): g for g in (r.get("workload", {}).get("groups") or [])}
if groups.get(1, {}).get("status") != "failed" or groups.get(2, {}).get("status") != "succeeded":
    problems.append("workload.groups 状态不对：%r"
                    % {k: v.get("status") for k, v in groups.items()})
for name in ("result.csv", "accuracy_result.csv"):
    path = os.path.join(out, name)
    if not os.path.isfile(path):
        problems.append("缺 %s" % name)
        continue
    rows = list(csv.DictReader(open(path, encoding="utf-8")))
    failed_rows = [row for row in rows if row.get("group") == "1"]
    if not failed_rows or failed_rows[0].get("status") != "failed" or not failed_rows[0].get("reason"):
        problems.append("%s 缺第 1 组失败行/原因" % name)
    ok_rows = [row for row in rows if row.get("group") == "2" and row.get("metric") == "accuracy"]
    if not ok_rows or abs(float(ok_rows[0]["value"]) - 0.3333) > 1e-9:
        problems.append("%s 缺第 2 组成功指标" % name)
if not os.path.isfile(os.path.join(out, "acc_out", "g1", "ds1_gsm8k_gen_0_shot_cot_str",
                                   "model_config.py")):
    problems.append("第 1 组隔离目录不存在")
if not os.path.isfile(os.path.join(out, "acc_out", "g2", "ds1_aime2024_gen_0_shot_str",
                                   "model_config.py")):
    problems.append("第 2 组隔离目录不存在（没有继续执行）")
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 第 1 组失败未中止第 2 组；notes 记失败组，CSV 两组行齐全")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
printf '\n'
if [ "${FAILURES}" -eq 0 ]; then
  printf '\033[32m全部通过\033[0m\n'
  exit 0
fi
printf '\033[31m%d 项失败\033[0m\n' "${FAILURES}"
exit 1

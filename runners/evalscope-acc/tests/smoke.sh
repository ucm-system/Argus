#!/usr/bin/env bash
# =============================================================================
# evalscope-acc 离线冒烟（不调用真实 evalscope / 不联网 / 不需要被测服务）
#
# 覆盖：
#   1. 单元回归（参数/多记录/报告解析/结果构造/离线环境）
#   2. stub 端到端：run.sh → run_evalscope.py → stub evalscope → result.json/csv/html
#   3. 多行 JSONL：每组独立 workdir、labels.group、组间失败不互斥
#   4. 凭据：ENDPOINT_API_KEY 只进 EVALSCOPE_API_KEY 环境变量，不进 argv/日志/产物
#   5. 预检失败：不支持的数据集/缺数据集目录 → exit 2 + VALIDATION_ERROR
#
# 跑法：bash runners/evalscope-acc/tests/smoke.sh      （KEEP_TMP=1 保留沙箱）
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
PYTHON="${PYTHON:-python3}"
STUB="${HERE}/stub_evalscope.py"
TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/evalscope-acc-smoke.XXXXXX")"
FAILURES=0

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

section "1. 单元回归"
"${PYTHON}" "${HERE}/test_runner.py" >"${TMPROOT}/unit.log" 2>&1
if [ $? -eq 0 ]; then
  pass "test_runner.py"
else
  tail -30 "${TMPROOT}/unit.log"
  fail "test_runner.py"
fi

section "2. stub 端到端"
DATA="${TMPROOT}/evalscope-data"
for ds in aime24 aime25 aime26; do
  mkdir -p "${DATA}/${ds}"
  echo '{}' > "${DATA}/${ds}/dummy.jsonl"
done
mkdir -p "${DATA}/arc/ARC-Easy" "${DATA}/arc/ARC-Challenge"
mkdir -p "${DATA}/arc_agi_2/data"
mkdir -p "${DATA}/ceval/accountant"
mkdir -p "${DATA}/cmath"; echo '{}' > "${DATA}/cmath/cmath_test.jsonl"
mkdir -p "${DATA}/cmmlu/data"
mkdir -p "${DATA}/gpqa_diamond"; echo '{}' > "${DATA}/gpqa_diamond/train.jsonl"
mkdir -p "${DATA}/gsm8k/main"
mkdir -p "${DATA}/longbench_v2"; echo '[]' > "${DATA}/longbench_v2/data.json"
mkdir -p "${DATA}/mmlu/abstract_algebra"
mkdir -p "${DATA}/general_fc"
echo '{}' > "${DATA}/general_fc/test.jsonl"
mkdir -p "${DATA}/cmmmu/data"
mkdir -p "${DATA}/mmmu_pro/standard (4 options)"
mkdir -p "${DATA}/gsm8k_v"; echo 'dummy' > "${DATA}/gsm8k_v/dummy.tsv"
mkdir -p "${DATA}/omni_bench/data"
mkdir -p "${DATA}/seed_bench_2_plus/data"
mkdir -p "${DATA}/docvqa/DocVQA"

PARAMS="${TMPROOT}/single.jsonl"
printf '{"datasets":["gsm8k","arc-agi-2"],"dataset_base_path":"%s","batch_size":2,"limit":1,"extra_info":"smoke-single","evalscope_cmd":"%s %s"}\n' \
  "${DATA}" "${PYTHON}" "${STUB}" > "${PARAMS}"

OUT1="${TMPROOT}/out1"
AG_OUTPUT_DIR="${OUT1}" AG_TASK_ID="task-smoke" AG_ATTEMPT="2" AG_RUNNER_SEQ="7" \
ENDPOINT_API_KEY="supersecret-evalscope-value" \
AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS}" >"${TMPROOT}/run1.log" 2>&1
rc=$?
[ "${rc}" -eq 0 ] && pass "退出码 0" || { fail "退出码 ${rc}"; tail -30 "${TMPROOT}/run1.log"; }

"${PYTHON}" - "${OUT1}" <<'PY'
import csv, json, sys
from pathlib import Path
out = Path(sys.argv[1])
res = json.loads((out / "result.json").read_text(encoding="utf-8"))
ok = True
def check(name, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + name)
    if not cond:
        ok = False
check("status=succeeded", res.get("status") == "succeeded")
check("schema_version=2.0", res.get("schema_version") == "2.0")
check("task_id/attempt/seq 透传", (res.get("task_id"), res.get("attempt_no"), res.get("runner_seq")) == ("task-smoke", 2, 7))
check("meta tool/version", res.get("metadata", {}).get("tool") == "evalscope")
check("workload 记录 extra_info", res.get("workload", {}).get("extra_info") == "smoke-single")
check("alias arc-agi-2 归一为 arc_agi_2", "arc_agi_2" in {m["labels"]["dataset"] for m in res["metrics"]})
check("所有指标带 labels.group=1", all(m.get("labels", {}).get("group") == 1 for m in res["metrics"]))
check("指标带 unit/statistic/sample_size", all(m.get("unit") and m.get("statistic") and "sample_size" in m for m in res["metrics"]))
check("result.csv 存在", (out / "result.csv").is_file())
check("result.html 存在", (out / "result.html").is_file())
check("evaluation_summary.csv 存在", (out / "evaluation_summary.csv").is_file())
check("原生报告在 evalscope_out/reports 下", any((out / "evalscope_out" / "reports").rglob("*.json")))
debug = json.loads((out / "evalscope_out" / "stub-debug.json").read_text(encoding="utf-8"))
check("API key 不进 argv", debug.get("api_key_in_argv") is False)
check("API key 走 EVALSCOPE_API_KEY", debug.get("evalscope_api_key_present") is True)
check("stub 收到 eval-batch-size=2", debug.get("batch_size") == 2)
check("stub 收到 --limit 1", debug.get("limit") == 1)
check("stub 收到 --ignore-errors", debug.get("ignore_errors") is True)
check("stub 收到 eval-type openai_api", debug.get("eval_type") == "openai_api")
for path in [out / "result.json", out / "result.csv", out / "result.html",
             out / "evaluation_summary.csv", out / "logs" / "evalscope.log",
             out / "logs" / "runner.log"]:
    if path.is_file() and "supersecret-evalscope-value" in path.read_text(encoding="utf-8", errors="replace"):
        check(f"凭据未写入 {path.name}", False)
rows = list(csv.reader((out / "result.csv").open(encoding="utf-8")))
check("result.csv header 带 group", rows and rows[0][0] == "group")
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "单记录 result/产物断言" || fail "单记录 result/产物断言"

section "2b. 多模态开关 / 数据集子项 / 更多可配参数"
PARAMS_MM_SKIP="${TMPROOT}/mm-skip.jsonl"
printf '{"datasets":["gsm8k","cmmmu"],"dataset_base_path":"%s","batch_size":2,"limit":1,"evalscope_cmd":"%s %s"}\n' \
  "${DATA}" "${PYTHON}" "${STUB}" > "${PARAMS_MM_SKIP}"
OUT_MM_SKIP="${TMPROOT}/out-mm-skip"
AG_OUTPUT_DIR="${OUT_MM_SKIP}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS_MM_SKIP}" >"${TMPROOT}/run-mm-skip.log" 2>&1
rc=$?
[ "${rc}" -eq 0 ] && pass "默认关闭多模态：混合选择退出码 0" || { fail "多模态关闭退出码 ${rc}"; tail -30 "${TMPROOT}/run-mm-skip.log"; }
"${PYTHON}" - "${OUT_MM_SKIP}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1]); res = json.loads((out / "result.json").read_text(encoding="utf-8"))
debug = json.loads((out / "evalscope_out" / "stub-debug.json").read_text(encoding="utf-8"))
ok = True
def check(name, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + name)
    if not cond: ok = False
check("status=succeeded", res.get("status") == "succeeded")
check("evalscope 只收到文本数据集", debug.get("datasets") == ["gsm8k"])
check("多模态项记为 skipped 且不产指标", res["workload"].get("skipped_datasets") == ["cmmmu"]
      and {m["labels"]["dataset"] for m in res["metrics"]} == {"gsm8k"})
check("notes 说明跳过原因", "已跳过" in res.get("notes", "") and "enable_multimodal=false" in res.get("notes", ""))
check("未生成多模态原生报告", not (out / "evalscope_out" / "reports" / "mock-model" / "cmmmu.json").exists())
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "多模态关闭跳过断言" || fail "多模态关闭跳过断言"

PARAMS_MM_ONLY="${TMPROOT}/mm-only.jsonl"
printf '{"datasets":["cmmmu"],"dataset_base_path":"%s","evalscope_cmd":"%s %s"}\n' \
  "${DATA}" "${PYTHON}" "${STUB}" > "${PARAMS_MM_ONLY}"
OUT_MM_ONLY="${TMPROOT}/out-mm-only"
AG_OUTPUT_DIR="${OUT_MM_ONLY}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS_MM_ONLY}" >"${TMPROOT}/run-mm-only.log" 2>&1
rc=$?
[ "${rc}" -eq 2 ] && pass "仅多模态且未开启开关 → exit 2" || fail "仅多模态未开启退出码 ${rc}"
"${PYTHON}" - "${OUT_MM_ONLY}" <<'PY'
import json, sys
from pathlib import Path
res = json.loads((Path(sys.argv[1]) / "result.json").read_text(encoding="utf-8"))
ok = (res.get("status") == "failed" and res.get("error", {}).get("code") == "VALIDATION_ERROR"
      and "enable_multimodal" in res.get("error", {}).get("message", ""))
if not ok: print("  FAIL 未得到 enable_multimodal VALIDATION_ERROR", res.get("error"))
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "仅多模态未开启预检断言" || fail "仅多模态未开启预检断言"

PARAMS_MM_ON="${TMPROOT}/mm-on.jsonl"
printf '{"datasets":["cmmmu"],"dataset_base_path":"%s","batch_size":3,"limit":2,"enable_multimodal":true,"dataset_subsets":{"cmmmu":["法律","医学"]},"dataset_extra_params":{"cmmmu":{"demo":true}},"seed":7,"repeats":2,"temperature":0.5,"top_p":0.8,"max_tokens":256,"request_timeout":12.5,"retries":2,"stream":true,"collect_perf":false,"evalscope_cmd":"%s %s"}\n' \
  "${DATA}" "${PYTHON}" "${STUB}" > "${PARAMS_MM_ON}"
OUT_MM_ON="${TMPROOT}/out-mm-on"
AG_OUTPUT_DIR="${OUT_MM_ON}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS_MM_ON}" >"${TMPROOT}/run-mm-on.log" 2>&1
rc=$?
[ "${rc}" -eq 0 ] && pass "显式开启多模态 + 可配参数退出码 0" || { fail "多模态开启退出码 ${rc}"; tail -30 "${TMPROOT}/run-mm-on.log"; }
"${PYTHON}" - "${OUT_MM_ON}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1]); res = json.loads((out / "result.json").read_text(encoding="utf-8"))
debug = json.loads((out / "evalscope_out" / "stub-debug.json").read_text(encoding="utf-8"))
ok = True
def check(name, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + name)
    if not cond: ok = False
check("evalscope 收到多模态数据集", debug.get("datasets") == ["cmmmu"])
args = debug.get("dataset_args", {}).get("cmmmu", {})
check("dataset_subsets 变成 subset_list", args.get("subset_list") == ["法律", "医学"])
check("dataset_extra_params 变成 extra_params", args.get("extra_params") == {"demo": True})
gc = debug.get("generation_config", {})
check("generation_config 写入", gc == {"temperature": 0.5, "top_p": 0.8, "retries": 2,
                                         "stream": True, "max_tokens": 256, "timeout": 12.5})
check("seed/repeats/collect_perf 写入", debug.get("seed") == 7 and debug.get("repeats") == 2
      and debug.get("collect_perf") is False)
check("workload 记录新参数", res["workload"].get("enable_multimodal") is True
      and res["workload"].get("dataset_subsets") == {"cmmmu": ["法律", "医学"]}
      and res["workload"].get("seed") == 7 and res["workload"].get("repeats") == 2)
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "多模态开启与参数断言" || fail "多模态开启与参数断言"

section "3. 多行 JSONL 多组 + 隔离 + 失败继续"
PARAMS2="${TMPROOT}/multi.jsonl"
cat > "${PARAMS2}" <<EOF
{"datasets":["gsm8k","mmlu"],"dataset_base_path":"${DATA}","batch_size":2,"limit":3,"extra_info":"g1","evalscope_cmd":"${PYTHON} ${STUB}"}
{"datasets":["ai2_arc"],"dataset_base_path":"${DATA}","batch_size":4,"limit":0,"extra_info":"g2","evalscope_cmd":"${PYTHON} ${STUB}"}
EOF
OUT2="${TMPROOT}/out2"
AG_OUTPUT_DIR="${OUT2}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS2}" >"${TMPROOT}/run2.log" 2>&1
rc=$?
[ "${rc}" -eq 0 ] && pass "多组退出码 0" || { fail "多组退出码 ${rc}"; tail -30 "${TMPROOT}/run2.log"; }
"${PYTHON}" - "${OUT2}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1]); res = json.loads((out / "result.json").read_text(encoding="utf-8"))
ok = True
def check(name, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + name)
    if not cond: ok = False
wl = res.get("workload", {})
check("多组 workload.group_count=2", wl.get("group_count") == 2 and len(wl.get("groups", [])) == 2)
check("两组状态均 succeeded", all(g.get("status") == "succeeded" for g in wl.get("groups", [])))
check("两组配置互不覆盖",
      [g.get("batch_size") for g in wl["groups"]] == [2, 4]
      and [g.get("limit") for g in wl["groups"]] == [3, 0]
      and [g.get("extra_info") for g in wl["groups"]] == ["g1", "g2"])
check("每组有独立 workdir", (out / "evalscope_out" / "g1").is_dir() and (out / "evalscope_out" / "g2").is_dir())
check("每组有独立日志", (out / "logs" / "evalscope-g1.log").is_file() and (out / "logs" / "evalscope-g2.log").is_file())
groups = {m["labels"]["group"] for m in res["metrics"]}
check("指标覆盖 group 1/2", groups == {1, 2})
check("mmlu 子集指标展开", any(m["labels"].get("subset") == "abstract_algebra" for m in res["metrics"]))
check("ai2_arc 别名归一为 arc", any(m["labels"]["dataset"] == "arc" and m["labels"]["group"] == 2 for m in res["metrics"]))
check("(name,statistic,labels) 无重复", len({
    (m["name"], m["statistic"], json.dumps(m["labels"], sort_keys=True)) for m in res["metrics"]}) == len(res["metrics"]))
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "多组 result/隔离断言" || fail "多组 result/隔离断言"

# 第 2 组 stub 整体失败：第 1 组仍出数，整体 succeeded，notes 记录失败组
OUT3="${TMPROOT}/out3"
STUB_FAIL_WORKDIR_CONTAINS="evalscope_out/g2" \
AG_OUTPUT_DIR="${OUT3}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS2}" >"${TMPROOT}/run3.log" 2>&1
rc=$?
[ "${rc}" -eq 0 ] && pass "组 2 失败时整体仍退出 0（至少一组出数）" || fail "部分失败退出码 ${rc}"
"${PYTHON}" - "${OUT3}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1]); res = json.loads((out / "result.json").read_text(encoding="utf-8"))
ok = True
def check(name, cond):
    global ok
    print(("  ok   " if cond else "  FAIL ") + name)
    if not cond: ok = False
check("部分失败整体 succeeded", res.get("status") == "succeeded")
check("第 2 组 status=failed", res["workload"]["groups"][1]["status"] == "failed")
check("notes 记录失败组", "第 2 组数据集 arc 未出数" in res.get("notes", ""))
check("只有第 1 组指标", {m["labels"]["group"] for m in res["metrics"]} == {1})
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "部分失败断言" || fail "部分失败断言"

section "4. 预检失败"
PARAMS_BAD="${TMPROOT}/bad.jsonl"
printf '{"datasets":["Chinese-SimpleQA"],"dataset_base_path":"%s","evalscope_cmd":"%s %s"}\n' \
  "${DATA}" "${PYTHON}" "${STUB}" > "${PARAMS_BAD}"
OUT4="${TMPROOT}/out4"
AG_OUTPUT_DIR="${OUT4}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS_BAD}" >"${TMPROOT}/run4.log" 2>&1
rc=$?
[ "${rc}" -eq 2 ] && pass "不支持的数据集 → exit 2" || fail "不支持的数据集退出码 ${rc}"
"${PYTHON}" - "${OUT4}" <<'PY'
import json, sys
from pathlib import Path
res = json.loads((Path(sys.argv[1]) / "result.json").read_text(encoding="utf-8"))
ok = res.get("status") == "failed" and res.get("error", {}).get("code") == "VALIDATION_ERROR"
if not ok:
    print("  FAIL VALIDATION_ERROR result", res.get("error"))
sys.exit(0 if ok else 1)
PY
[ $? -eq 0 ] && pass "预检失败写 VALIDATION_ERROR result.json" || fail "预检失败 result.json"

PARAMS_MISSING="${TMPROOT}/missing.jsonl"
printf '{"datasets":["gsm8k"],"dataset_base_path":"%s","evalscope_cmd":"%s %s"}\n' \
  "${TMPROOT}/empty-base" "${PYTHON}" "${STUB}" > "${PARAMS_MISSING}"
OUT5="${TMPROOT}/out5"
AG_OUTPUT_DIR="${OUT5}" AG_SERVED_URL="http://127.0.0.1:18080/v1" AG_SERVED_MODEL_NAME="mock-model" \
  bash "${RUNNER_DIR}/run.sh" --params-file "${PARAMS_MISSING}" >"${TMPROOT}/run5.log" 2>&1
rc=$?
[ "${rc}" -eq 2 ] && pass "缺数据集目录 → exit 2" || fail "缺数据集目录退出码 ${rc}"

echo
if [ "${FAILURES}" -ne 0 ]; then
  echo "SMOKE: FAIL（${FAILURES} 项）" >&2
  exit 1
fi
echo "SMOKE: PASS"

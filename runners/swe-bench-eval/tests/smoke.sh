#!/usr/bin/env bash
# swe-bench-eval 离线冒烟（宿主直跑，不需要 Docker / 集群 / 真实 SWE 镜像）
# 用法：bash runners/swe-bench-eval/tests/smoke.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
PYTHON="${PYTHON:-python3}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/swe-bench-eval-smoke.XXXXXX")"
STUB_PID=""
cleanup() {
  [ -n "${STUB_PID}" ] && kill "${STUB_PID}" 2>/dev/null || true
  rm -rf "${TMP}"
}
trap cleanup EXIT

failures=0
pass() { printf '  PASS  %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; failures=$((failures + 1)); }

echo "== 1. Python 单元/集成测试 =="
"${PYTHON}" "${HERE}/test_runner.py" || failures=$((failures + 1))

echo
echo "== 2. run.sh + stub 端到端 =="
PORT_FILE="${TMP}/port"
"${PYTHON}" "${HERE}/stub_service.py" --port 0 --port-file "${PORT_FILE}" --token smoke-token --steps 1 >"${TMP}/stub.log" 2>&1 &
STUB_PID=$!
for _ in $(seq 1 100); do
  [ -s "${PORT_FILE}" ] && break
  sleep 0.05
done
[ -s "${PORT_FILE}" ] || { cat "${TMP}/stub.log"; fail "stub 未启动"; exit 1; }
PORT="$(cat "${PORT_FILE}")"
cat >"${TMP}/preds.jsonl" <<'EOF'
{"instance_id":"demo__repo-1","model_name_or_path":"smoke","model_patch":"diff --git a/x b/x\n+1\n"}
{"instance_id":"demo__repo-2","model_name_or_path":"smoke","model_patch":""}
EOF
printf '{"predictions_path":"%s","poll_interval_seconds":1,"max_parallel":2}\n' "${TMP}/preds.jsonl" >"${TMP}/params.jsonl"
OUT="${TMP}/out"
(
  cd "${TMP}"
  env AG_OUTPUT_DIR="${OUT}" AG_TASK_ID="t-smoke-1" AG_ATTEMPT=1 AG_RUNNER_SEQ=1 \
    AG_SWE_BENCH_SERVICE_URL="http://127.0.0.1:${PORT}" SWE_BENCH_SERVICE_TOKEN="smoke-token" \
    bash "${RUNNER_DIR}/run.sh" --params-file "${TMP}/params.jsonl" >"${TMP}/run.log" 2>&1
)
rc=$?
if [ "${rc}" = 0 ]; then pass "run.sh exit 0"; else fail "run.sh exit ${rc}"; tail -30 "${TMP}/run.log"; fi
"${PYTHON}" - "${OUT}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1])
checks = []
def check(name, cond):
    checks.append((name, bool(cond)))
    print(("  ok   " if cond else "  FAIL ") + name)
try:
    res = json.loads((out / "result.json").read_text(encoding="utf-8"))
    check("schema 2.0 + succeeded", res.get("schema_version") == "2.0" and res.get("status") == "succeeded")
    check("runner identity", res.get("runner", {}).get("name") == "swe-bench-eval")
    names = {m["name"] for m in res.get("metrics", [])}
    check("metrics resolved/completed/instance_duration", {"resolved_rate", "completed_rate", "instance_duration"} <= names)
    check("raw results/instances/logs exist", (out / "raw" / "results.json").is_file() and (out / "raw" / "instances.jsonl").is_file() and (out / "raw" / "logs").is_dir())
    check("raw logs written", len(list((out / "raw" / "logs").glob("*.log"))) == 2)
except Exception as exc:
    print("  FAIL", exc); checks.append(("exception", False))
sys.exit(0 if all(c[1] for c in checks) else 1)
PY
[ $? -eq 0 ] || failures=$((failures + 1))

echo
echo "== 3. 参数错误必须 exit 2 且写 result.json =="
OUT_BAD="${TMP}/out-bad"
(
  cd "${TMP}"
  env AG_OUTPUT_DIR="${OUT_BAD}" AG_SWE_BENCH_SERVICE_URL="http://127.0.0.1:${PORT}" SWE_BENCH_SERVICE_TOKEN="smoke-token" \
    bash "${RUNNER_DIR}/run.sh" --params-file "${TMP}/no-such-params.jsonl" >/dev/null 2>&1
)
rc=$?
if [ "${rc}" = 2 ]; then pass "参数错误 exit 2"; else fail "参数错误 exit ${rc}"; fi
if "${PYTHON}" -c 'import json,sys; d=json.load(open(sys.argv[1],encoding="utf-8")); sys.exit(0 if d["status"]=="failed" and d["error"]["code"]=="VALIDATION_ERROR" else 1)' "${OUT_BAD}/result.json" 2>/dev/null; then
  pass "参数错误 result.json 为 failed/VALIDATION_ERROR"
else
  fail "参数错误 result.json 不符合契约"
fi

echo
if [ "${failures}" -eq 0 ]; then echo "ALL PASS"; else echo "FAILURES=${failures}"; fi
exit "${failures}"

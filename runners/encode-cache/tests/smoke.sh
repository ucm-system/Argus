#!/usr/bin/env bash
# =============================================================================
# encode-cache 离线冒烟（不联网、不需要真实推理服务）
#
# 覆盖：
#   1. 单元回归（参数/统计/消息构造/冷对照图片/数据集/指标）
#   2. latency 模式端到端：mock 服务模拟 KV cache + encode cache；
#      断言 TTFT 下降、加速比、raw 记录、result.csv/html、凭据零泄漏；
#      断言 mock 日志里所有请求 kv_hit=false（新 nonce 生效）、warm encode_hit=true / cold false。
#   3. throughput 模式端到端：warm QPS > cold QPS，吞吐提升为正。
#   4. 多组 JSONL：labels.group 1/2 隔离、结果文件包含两组。
#   5. 预检失败：缺数据集目录 / 未声明字段 / latency 并发非 1 / 输入文件不存在 → exit 2 + VALIDATION_ERROR。
#   6. 服务不可达：exit 1 + ENDPOINT_UNREACHABLE。
#
# 跑法：bash runners/encode-cache/tests/smoke.sh（KEEP_TMP=1 保留沙箱）
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
PYTHON="${PYTHON:-python3}"
TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/encode-cache-smoke.XXXXXX")"
SECRET="encode-cache-smoke-secret-9f3a"
FAILURES=0
MOCK_PID=""

cleanup() {
  if [ -n "${MOCK_PID}" ]; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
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
if "${PYTHON}" "${HERE}/test_runner.py" >"${TMPROOT}/unit.log" 2>&1; then
  pass "test_runner.py"
else
  tail -40 "${TMPROOT}/unit.log"
  fail "test_runner.py"
fi

section "2. 生成 fixture + 启动 mock 服务"
DATASET_BASE="${TMPROOT}/evalscope"
"${PYTHON}" "${HERE}/make_fixture.py" --out "${DATASET_BASE}" --rows 24 >"${TMPROOT}/fixture.log" 2>&1
[ -f "${DATASET_BASE}/CMMMU/cmmmu-val.parquet" ] && pass "fixture 数据集生成" || { fail "fixture 数据集生成"; cat "${TMPROOT}/fixture.log"; }

PORT_FILE="${TMPROOT}/mock.port"
MOCK_LOG="${TMPROOT}/mock-requests.jsonl"
"${PYTHON}" -u "${HERE}/mock_endpoint.py" \
  --port 0 --port-file "${PORT_FILE}" --model mock-vl \
  --encode-delay 0.06 --prefill-delay 0.01 --log "${MOCK_LOG}" --api-key "${SECRET}" \
  >"${TMPROOT}/mock.log" 2>&1 &
MOCK_PID=$!
PORT=""
for _ in $(seq 1 100); do
  if [ -s "${PORT_FILE}" ]; then
    PORT="$(cat "${PORT_FILE}")"
    break
  fi
  sleep 0.05
done
if [ -n "${PORT}" ]; then
  pass "mock 服务就绪（端口 ${PORT}）"
else
  fail "mock 服务没起来"
  cat "${TMPROOT}/mock.log" 2>/dev/null || true
  exit 1
fi

CASE_RC=0
CASE_OUT=""
run_runner() {  # <case> <params-file> [extra env ...]
  local name="$1" params="$2"; shift 2
  local out="${TMPROOT}/out-${name}"
  mkdir -p "${out}"
  ( cd "${out}" && env PYTHON="${PYTHON}" \
      AG_OUTPUT_DIR="${out}" \
      AG_TASK_ID="task-${name}" AG_ATTEMPT="2" AG_RUNNER_SEQ="5" \
      AG_SERVED_URL="${URL_OVERRIDE:-http://127.0.0.1:${PORT}/v1}" \
      AG_SERVED_MODEL_NAME="${MODEL_OVERRIDE:-mock-vl}" \
      ENDPOINT_API_KEY="${SECRET}" \
      "$@" bash "${RUNNER_DIR}/run.sh" --params-file "${params}" ) \
      >"${out}/stdout.log" 2>&1
  CASE_RC=$?
  CASE_OUT="${out}"
}

write_params() {  # <file> <python-dict-or-list-json-string>
  local file="$1" body="$2"
  "${PYTHON}" - "$file" "$body" "${DATASET_BASE}" <<'PY'
import json, sys
path, body, dataset = sys.argv[1], sys.argv[2], sys.argv[3]
obj = json.loads(body)
items = obj if isinstance(obj, list) else [obj]
lines = []
for item in items:
    if "dataset_base_path" not in item:
        item["dataset_base_path"] = dataset
    lines.append(json.dumps(item, ensure_ascii=False))
open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
PY
}

section "3. latency 模式端到端"
PARAMS_LAT="${TMPROOT}/latency.jsonl"
write_params "${PARAMS_LAT}" '{"mode":"latency","concurrency":[1],"samples":4,"rounds":2,"seed":7}'
run_runner latency "${PARAMS_LAT}"
if [ "${CASE_RC}" -eq 0 ]; then pass "latency 退出码 0"; else fail "latency 退出码 ${CASE_RC}"; tail -30 "${CASE_OUT}/stdout.log"; fi
"${PYTHON}" - "${CASE_OUT}" "${SECRET}" "${MOCK_LOG}" <<'PY'
import json, sys
from pathlib import Path

out = Path(sys.argv[1]); secret = sys.argv[2]; mock_log = Path(sys.argv[3])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
    if not cond: fails.append(name)

res = json.loads((out / "result.json").read_text(encoding="utf-8"))
check("status=succeeded", res.get("status") == "succeeded", str(res.get("error")))
check("schema_version=2.0", res.get("schema_version") == "2.0")
check("task_id/attempt/seq", (res.get("task_id"), res.get("attempt_no"), res.get("runner_seq")) == ("task-latency", 2, 5))
check("runner.name=encode-cache", res.get("runner", {}).get("name") == "encode-cache")
metrics = res.get("metrics") or []
check("metrics 非空", len(metrics) > 0)
by = {(m["name"], m["statistic"], str((m.get("labels") or {}).get("cache"))): m for m in metrics}
warm = by.get(("ttft", "p50", "warm")); cold = by.get(("ttft", "p50", "cold"))
check("有 warm/cold TTFT P50", warm is not None and cold is not None)
if warm and cold:
    check("warm TTFT < cold TTFT", warm["value"] < cold["value"], f"{warm['value']} vs {cold['value']}")
    check("warm 约 10ms（无 encode 延迟）", 2 <= warm["value"] <= 45, str(warm["value"]))
    check("cold 约 70ms（含 encode 延迟）", cold["value"] >= 45, str(cold["value"]))
speedup = next((m["value"] for m in metrics if m["name"] == "ttft_speedup"), None)
check("ttft_speedup > 1.5", speedup is not None and speedup > 1.5, str(speedup))
evalscope_metrics = [m for m in metrics if m["name"].startswith("evalscope_")]
check("产出 EvalScope MetricsAccumulator 汇总指标（evalscope_*）", len(evalscope_metrics) > 0)
ev_ttft = {(m.get("labels") or {}).get("cache"): m["value"] for m in evalscope_metrics
           if m["name"] == "evalscope_ttft_avg"}
check("EvalScope Avg TTFT 同时有 warm/cold 且 warm < cold",
      "warm" in ev_ttft and "cold" in ev_ttft and ev_ttft["warm"] < ev_ttft["cold"],
      str(ev_ttft))
ev_file = out / "raw" / "evalscope_metrics.json"
check("raw/evalscope_metrics.json 存在且包含 g1/c1/warm/cold",
      ev_file.is_file()
      and isinstance((json.loads(ev_file.read_text(encoding="utf-8")).get("g1") or {}).get("c1", {}).get("warm"), dict)
      and isinstance((json.loads(ev_file.read_text(encoding="utf-8")).get("g1") or {}).get("c1", {}).get("cold"), dict))
keys = [(m["name"], m["statistic"], json.dumps(m.get("labels") or {}, sort_keys=True)) for m in metrics]
check("指标 name+statistic+labels 唯一", len(keys) == len(set(keys)))
check("所有指标带 labels.group=1", all((m.get("labels") or {}).get("group") == 1 for m in metrics))

raw_path = out / "raw" / "requests.jsonl"
check("raw/requests.jsonl 存在", raw_path.is_file())
raw = [json.loads(line) for line in raw_path.read_text(encoding="utf-8").splitlines() if line.strip()]
warm_recs = [r for r in raw if r["kind"] == "warm"]
cold_recs = [r for r in raw if r["kind"] == "cold"]
check("warm 记录数 = samples * rounds = 8", len(warm_recs) == 8, str(len(warm_recs)))
check("cold 记录数 = samples * rounds = 8", len(cold_recs) == 8, str(len(cold_recs)))
warm_hashes = {tuple(r["media_sha256"]) for r in warm_recs}
cold_hashes = {tuple(r["media_sha256"]) for r in cold_recs}
check("warm 媒体 hash 是目标图片集合（4 个）", len(warm_hashes) == 4, str(len(warm_hashes)))
check("cold 媒体 hash 每次唯一且不与 warm 相同（8 个）",
      len(cold_hashes) == 8 and warm_hashes.isdisjoint(cold_hashes))
# 同一目标图片在多轮 warm 中 hash 相同
by_sample = {}
for rec in warm_recs:
    by_sample.setdefault(rec["sample_id"], set()).add(tuple(rec["media_sha256"]))
check("同一目标图片跨轮媒体 hash 一致", all(len(v) == 1 for v in by_sample.values()))

mock = [json.loads(line) for line in mock_log.read_text(encoding="utf-8").splitlines() if line.strip()]
nonces = [entry.get("nonce") for entry in mock]
check("mock 收到的每个请求都有 nonce", all(nonces))
check("mock 收到的 nonce 全部唯一（KV 必然 miss）", len(nonces) == len(set(nonces)), str(len(nonces)))
check("mock 侧 kv_hit 全部为 false", all(not entry.get("kv_hit") for entry in mock))
enc_hits = [entry for entry in mock if entry.get("encode_hit")]
enc_misses = [entry for entry in mock if not entry.get("encode_hit")]
check("mock 侧至少 8 个 encode_hit（warm）", len(enc_hits) >= 8, str(len(enc_hits)))
check("mock 侧至少 8 个 encode_miss（cold + 首轮 prime）", len(enc_misses) >= 8, str(len(enc_misses)))

check("result.csv 存在且首列是 group",
      (out / "result.csv").is_file() and (out / "result.csv").read_text(encoding="utf-8").splitlines()[0].startswith("group,"))
check("result.html 存在", (out / "result.html").is_file())
for path in list(out.rglob("*")):
    if path.is_file() and secret in path.read_text(encoding="utf-8", errors="ignore"):
        check(f"凭据未泄漏到 {path.relative_to(out)}", False)
sys.exit(1 if fails else 0)
PY
[ $? -eq 0 ] && pass "latency 结果断言" || fail "latency 结果断言"

section "3b. MMMU-Pro 模式端到端（多图样本）"
PARAMS_MMMU="${TMPROOT}/mmmu-pro.jsonl"
write_params "${PARAMS_MMMU}" '{"dataset":"mmmu_pro","dataset_format":"standard (4 options)","mode":"latency","concurrency":[1],"samples":2,"rounds":1,"image_count":2,"seed":9}'
run_runner mmmu "${PARAMS_MMMU}"
if [ "${CASE_RC}" -eq 0 ]; then pass "MMMU-Pro 退出码 0"; else fail "MMMU-Pro 退出码 ${CASE_RC}"; tail -30 "${CASE_OUT}/stdout.log"; fi
"${PYTHON}" - "${CASE_OUT}" "${MOCK_LOG}" <<'PY'
import csv, json, sys
from pathlib import Path

out = Path(sys.argv[1]); mock_log = Path(sys.argv[2])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
    if not cond: fails.append(name)

res = json.loads((out / "result.json").read_text(encoding="utf-8"))
check("status=succeeded", res.get("status") == "succeeded", str(res.get("error")))
workload = res.get("workload") or {}
check("workload.dataset=mmmu_pro", workload.get("dataset") == "mmmu_pro", str(workload.get("dataset")))
check("workload.dataset_formats 记录 mmmu_pro 格式",
      "mmmu_pro:standard (4 options)" in (workload.get("dataset_formats") or []),
      str(workload.get("dataset_formats")))
groups = workload.get("groups") or []
check("workload.groups[0].dataset_format",
      groups and groups[0].get("dataset_format") == "standard (4 options)")
check("metadata.datasets 包含 mmmu_pro",
      res.get("metadata", {}).get("datasets") == ["mmmu_pro"])
metrics = res.get("metrics") or []
by = {(m["name"], m["statistic"], str((m.get("labels") or {}).get("cache"))): m for m in metrics}
warm = by.get(("ttft", "p50", "warm")); cold = by.get(("ttft", "p50", "cold"))
check("MMMU-Pro warm TTFT < cold TTFT",
      warm is not None and cold is not None and warm["value"] < cold["value"])
raw = [json.loads(line) for line in (out / "raw" / "requests.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
warm_recs = [r for r in raw if r["kind"] == "warm"]
cold_recs = [r for r in raw if r["kind"] == "cold"]
check("MMMU-Pro warm/cold 各 2 条", len(warm_recs) == 2 and len(cold_recs) == 2)
check("每个 MMMU-Pro 请求带 2 张图片的 hash",
      all(len(r["media_sha256"]) == 2 for r in warm_recs + cold_recs))
check("warm 记录对应 2 个不同的双图目标样本",
      len({tuple(r["media_sha256"]) for r in warm_recs}) == 2
      and len({r["sample_id"] for r in warm_recs}) == 2)
check("cold 双图 hash 不与 warm 相同",
      all(set(c) != set(w) for c in (r["media_sha256"] for r in cold_recs)
          for w in (r["media_sha256"] for r in warm_recs)))
rows = list(csv.DictReader((out / "result.csv").open(encoding="utf-8")))
check("result.csv 带 dataset/dataset_format 列",
      rows and rows[0].get("dataset") == "mmmu_pro"
      and rows[0].get("dataset_format") == "standard (4 options)")

mock = [json.loads(line) for line in mock_log.read_text(encoding="utf-8").splitlines() if line.strip()]
check("MMMU-Pro mock 侧无 kv_hit", all(not entry.get("kv_hit") for entry in mock))
check("MMMU-Pro mock 侧有 encode_hit",
      any(entry.get("encode_hit") for entry in mock if entry.get("num_images", 0) == 2))
sys.exit(1 if fails else 0)
PY
[ $? -eq 0 ] && pass "MMMU-Pro 结果断言" || fail "MMMU-Pro 结果断言"

section "3c. 文档图片 / 音频 / 视频端到端"
PARAMS_DOC="${TMPROOT}/docvqa.jsonl"
write_params "${PARAMS_DOC}" '{"dataset":"docvqa","mode":"latency","samples":2,"rounds":1,"seed":3}'
run_runner docvqa "${PARAMS_DOC}"
if [ "${CASE_RC}" -eq 0 ]; then pass "DocVQA 退出码 0"; else fail "DocVQA 退出码 ${CASE_RC}"; tail -20 "${CASE_OUT}/stdout.log"; fi

PARAMS_AUDIO="${TMPROOT}/omni-audio.jsonl"
write_params "${PARAMS_AUDIO}" '{"dataset":"omni_bench","modalities":["audio"],"mode":"latency","samples":2,"rounds":1,"seed":4}'
run_runner omni-audio "${PARAMS_AUDIO}"
if [ "${CASE_RC}" -eq 0 ]; then pass "OmniBench 音频退出码 0"; else fail "OmniBench 音频退出码 ${CASE_RC}"; tail -20 "${CASE_OUT}/stdout.log"; fi

PARAMS_VIDEO="${TMPROOT}/video.jsonl"
write_params "${PARAMS_VIDEO}" '{"dataset":"video","mode":"latency","samples":2,"rounds":1,"video_frames":3,"video_width":64,"video_height":48,"video_fps":2,"seed":5}'
run_runner video "${PARAMS_VIDEO}"
if [ "${CASE_RC}" -eq 0 ]; then pass "合成视频退出码 0"; else fail "合成视频退出码 ${CASE_RC}"; tail -20 "${CASE_OUT}/stdout.log"; fi

"${PYTHON}" - "${TMPROOT}" "${MOCK_LOG}" <<'PY'
import json, sys
from pathlib import Path
root = Path(sys.argv[1]); mock_log = Path(sys.argv[2])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
    if not cond: fails.append(name)

for case, dataset, kind in (("docvqa", "docvqa", "image"),
                             ("omni-audio", "omni_bench", "audio"),
                             ("video", "video", "video")):
    out = root / f"out-{case}"
    res = json.loads((out / "result.json").read_text(encoding="utf-8"))
    check(f"{case}: status=succeeded", res.get("status") == "succeeded", str(res.get("error")))
    check(f"{case}: workload.dataset={dataset}",
          res.get("workload", {}).get("dataset") == dataset)
    groups = res.get("workload", {}).get("groups") or []
    if case == "omni-audio":
        check(f"{case}: modalities=[audio]", groups and groups[0].get("modalities") == ["audio"])
    raw = [json.loads(line) for line in (out / "raw" / "requests.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    warm = [r for r in raw if r["kind"] == "warm"]
    cold = [r for r in raw if r["kind"] == "cold"]
    check(f"{case}: warm/cold 各 2 条", len(warm) == 2 and len(cold) == 2)
    check(f"{case}: raw media_kinds 全为 {kind}",
          all(r.get("media_kinds") == [kind] for r in warm + cold))
    check(f"{case}: media_sha256 非空且 warm/cold 不同",
          all(r.get("media_sha256") for r in warm + cold)
          and {tuple(r["media_sha256"]) for r in warm}.isdisjoint({tuple(r["media_sha256"]) for r in cold}))
    metrics = res.get("metrics") or []
    by = {(m["name"], m["statistic"], str((m.get("labels") or {}).get("cache"))): m for m in metrics}
    w = by.get(("ttft", "p50", "warm")); c = by.get(("ttft", "p50", "cold"))
    check(f"{case}: warm TTFT < cold TTFT", w is not None and c is not None and w["value"] < c["value"])

mock = [json.loads(line) for line in mock_log.read_text(encoding="utf-8").splitlines() if line.strip()]
nonces = [entry.get("nonce") for entry in mock]
check("全部请求 nonce 非空且唯一", all(nonces) and len(nonces) == len(set(nonces)))
check("mock 侧 kv_hit 全部为 false", all(not entry.get("kv_hit") for entry in mock))
for kind in ("image", "audio", "video"):
    hits = [entry for entry in mock
            if kind in (entry.get("media_kinds") or []) and entry.get("encode_hit")]
    check(f"mock 侧 {kind} 有 encode_hit", len(hits) > 0, str(len(hits)))
sys.exit(1 if fails else 0)
PY
[ $? -eq 0 ] && pass "文档/音频/视频结果断言" || fail "文档/音频/视频结果断言"

section "4. throughput 模式端到端"
PARAMS_TP="${TMPROOT}/throughput.jsonl"
write_params "${PARAMS_TP}" '{"mode":"throughput","concurrency":[2],"samples":4,"requests":8,"seed":11}'
run_runner throughput "${PARAMS_TP}"
if [ "${CASE_RC}" -eq 0 ]; then pass "throughput 退出码 0"; else fail "throughput 退出码 ${CASE_RC}"; tail -30 "${CASE_OUT}/stdout.log"; fi
"${PYTHON}" - "${CASE_OUT}" "${MOCK_LOG}" <<'PY'
import json, sys
from pathlib import Path

out = Path(sys.argv[1]); mock_log = Path(sys.argv[2])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
    if not cond: fails.append(name)

res = json.loads((out / "result.json").read_text(encoding="utf-8"))
check("status=succeeded", res.get("status") == "succeeded", str(res.get("error")))
metrics = res.get("metrics") or []
by = {}
for m in metrics:
    labels = m.get("labels") or {}
    by[(m["name"], m["statistic"], labels.get("cache"))] = m
warm_qps = by.get(("request_throughput", "mean", "warm"))
cold_qps = by.get(("request_throughput", "mean", "cold"))
check("有 warm/cold request_throughput", warm_qps is not None and cold_qps is not None)
if warm_qps and cold_qps:
    check("warm QPS > cold QPS", warm_qps["value"] > cold_qps["value"], f"{warm_qps['value']} vs {cold_qps['value']}")
gain = next((m["value"] for m in metrics if m["name"] == "throughput_gain_percent"), None)
check("throughput_gain_percent > 0", gain is not None and gain > 0, str(gain))
check("吞吐指标 labels.concurrency=2",
      all((m.get("labels") or {}).get("concurrency") == 2 for m in metrics if m["name"] in ("request_throughput", "throughput_gain_percent")))
raw = [json.loads(line) for line in (out / "raw" / "requests.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
check("raw warm/cold 各 8 条",
      sum(1 for r in raw if r["kind"] == "warm") == 8 and sum(1 for r in raw if r["kind"] == "cold") == 8)

mock = [json.loads(line) for line in mock_log.read_text(encoding="utf-8").splitlines() if line.strip()]
nonces = [entry.get("nonce") for entry in mock]
check("累计所有请求 nonce 仍全部唯一", all(nonces) and len(nonces) == len(set(nonces)))
check("累计所有请求 kv_hit 均为 false", all(not entry.get("kv_hit") for entry in mock))
sys.exit(1 if fails else 0)
PY
[ $? -eq 0 ] && pass "throughput 结果断言" || fail "throughput 结果断言"

section "5. 多组 JSONL"
PARAMS_MULTI="${TMPROOT}/multi.jsonl"
write_params "${PARAMS_MULTI}" '[{"mode":"latency","samples":2,"rounds":1,"seed":21},{"mode":"throughput","concurrency":[1],"samples":2,"requests":2,"seed":22}]'
run_runner multi "${PARAMS_MULTI}"
if [ "${CASE_RC}" -eq 0 ]; then pass "多组退出码 0"; else fail "多组退出码 ${CASE_RC}"; tail -30 "${CASE_OUT}/stdout.log"; fi
"${PYTHON}" - "${CASE_OUT}" <<'PY'
import csv, json, sys
from pathlib import Path
out = Path(sys.argv[1])
fails = []
def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" ({detail})" if detail and not cond else ""))
    if not cond: fails.append(name)
res = json.loads((out / "result.json").read_text(encoding="utf-8"))
check("status=succeeded", res.get("status") == "succeeded", str(res.get("error")))
metrics = res.get("metrics") or []
groups = {m.get("labels", {}).get("group") for m in metrics}
check("指标同时包含 group 1 与 group 2", groups == {1, 2}, str(groups))
keys = [(m["name"], m["statistic"], json.dumps(m.get("labels") or {}, sort_keys=True)) for m in metrics]
check("多组指标键唯一", len(keys) == len(set(keys)))
rows = list(csv.DictReader((out / "result.csv").open(encoding="utf-8")))
check("result.csv 有两组行", {row["group"] for row in rows} == {"1", "2"})
raw = [json.loads(line) for line in (out / "raw" / "requests.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
check("raw 记录同时包含 group 1 与 group 2", {r["group"] for r in raw} == {1, 2})
sys.exit(1 if fails else 0)
PY
[ $? -eq 0 ] && pass "多组结果断言" || fail "多组结果断言"

section "6. 预检失败（exit 2 + VALIDATION_ERROR）"
check_validation_failure() {  # <name> <params-json>
  local name="$1" body="$2"
  local params="${TMPROOT}/bad-${name}.jsonl"
  printf '%s\n' "${body}" > "${params}"
  run_runner "bad-${name}" "${params}"
  if [ "${CASE_RC}" -ne 2 ]; then
    fail "${name}：期望 exit 2，实际 ${CASE_RC}"
    tail -10 "${CASE_OUT}/stdout.log" 2>/dev/null || true
    return
  fi
  if "${PYTHON}" - "${CASE_OUT}" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1])
res = json.loads((out / "result.json").read_text(encoding="utf-8"))
assert res.get("status") == "failed"
assert ((res.get("error") or {}).get("code")) == "VALIDATION_ERROR"
assert res.get("metrics") == []
PY
  then
    pass "${name}：exit 2 + VALIDATION_ERROR"
  else
    fail "${name}：result.json 内容不对"
    cat "${CASE_OUT}/result.json" 2>/dev/null | head -30
  fi
}
check_validation_failure "missing-dataset" "{\"dataset_base_path\":\"${TMPROOT}/no-such-dataset\",\"samples\":1}"
check_validation_failure "unknown-field" '{"nope":1}'
check_validation_failure "latency-concurrency-2" '{"mode":"latency","concurrency":[2]}'
check_validation_failure "throughput-requests-too-small" '{"mode":"throughput","concurrency":[4],"requests":2}'
check_validation_failure "mmmu-pro-missing-format" "{\"dataset\":\"mmmu_pro\",\"dataset_format\":\"vision\",\"dataset_base_path\":\"${DATASET_BASE}\",\"samples\":1}"

# 输入文件不存在
OUT_BAD_FILE="${TMPROOT}/out-bad-file"
mkdir -p "${OUT_BAD_FILE}"
( cd "${OUT_BAD_FILE}" && env AG_OUTPUT_DIR="${OUT_BAD_FILE}" \
    AG_SERVED_URL="http://127.0.0.1:${PORT}/v1" AG_SERVED_MODEL_NAME="mock-vl" \
    ENDPOINT_API_KEY="${SECRET}" \
    bash "${RUNNER_DIR}/run.sh" --params-file "${TMPROOT}/does-not-exist.jsonl" ) \
    >"${OUT_BAD_FILE}/stdout.log" 2>&1
rc=$?
if [ "${rc}" -eq 2 ] && grep -q '"code": "VALIDATION_ERROR"' "${OUT_BAD_FILE}/result.json"; then
  pass "输入文件不存在：exit 2 + VALIDATION_ERROR"
else
  fail "输入文件不存在：exit ${rc}"
fi

section "7. 服务不可达（exit 1 + ENDPOINT_UNREACHABLE）"
PARAMS_UNREACH="${TMPROOT}/unreachable.jsonl"
write_params "${PARAMS_UNREACH}" '{"samples":1,"rounds":1,"request_timeout":5}'
URL_OVERRIDE="http://127.0.0.1:1/v1" run_runner unreachable "${PARAMS_UNREACH}"
if [ "${CASE_RC}" -eq 1 ] && "${PYTHON}" - "${CASE_OUT}" <<'PY'
import json, sys
from pathlib import Path
res = json.loads((Path(sys.argv[1]) / "result.json").read_text(encoding="utf-8"))
assert res.get("status") == "failed"
assert ((res.get("error") or {}).get("code")) == "ENDPOINT_UNREACHABLE"
PY
then
  pass "不可达服务：exit 1 + ENDPOINT_UNREACHABLE"
else
  fail "不可达服务：exit ${CASE_RC}"
  tail -15 "${CASE_OUT}/stdout.log" 2>/dev/null || true
fi

printf '\n'
if [ "${FAILURES}" -eq 0 ]; then
  printf '\033[32m全部冒烟断言通过\033[0m\n'
  exit 0
fi
printf '\033[31m冒烟失败：%s 项\033[0m\n' "${FAILURES}"
exit 1

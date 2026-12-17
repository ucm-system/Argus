#!/bin/bash
# =============================================================================
# Argus Runner: aisbench-sla —— 前缀缓存 SLA 搜索（最大并发 / 最高吞吐）
#
# 契约：design/ARCHITECTURE.md §5.2（entry）、§5.3（输入文件 + env + 输出）、§5.4.1（公共参数）、
#       §6.6（超时）、§6.7（独占）、附录 A（result.json schema 2.0）
#
# 调用形态（§5.3）：业务输入只走输入文件；平台执行 entry 时 argv 恒空。
#   输入文件读取优先级：--params-file <path> > $AG_PARAMS_FILE > /workspace/input/params.jsonl
#   JSONL 每行 = 一个独立实验组（空行与 # 注释行跳过，原文件行号/组号 1-based），
#   每行必须是一个完整 JSON 对象；各组独立重置、独立预检、独立跑一次 sla_search，
#   不跨行继承/累加参数。例如：
#     {"sla":["ttft.avg:1200","tpot.avg:30"],"input_len":2048,"output_len":32,
#      "data_num":160,"start":8,"max":256,"request_rate":0,"work_path":"/tmp/aisbench-ws"}
#   公共参数走环境变量（§5.4.1）：AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH。
#
# 独立运行（§5.10）：公共参数可用 CLI（优先于环境变量），业务参数可用输入文件：
#   /runner/run.sh --params-file /tmp/params.jsonl \
#                  --url=http://10.0.0.10:8000/v1 --model_name=Qwen3-32B \
#                  --model_path=/models/Qwen3-32B
#
# 运行元信息走环境变量：AG_TASK_ID / AG_ATTEMPT / AG_RUNNER_SEQ（缺省 local / 1 / 1，§5.10）
#
# 凭据策略（§12.4，评审 #62 硬问题 1）——key **只走环境变量**：
#   * `ENDPOINT_API_KEY` 由平台/Task secrets 注入，本脚本**不把它拼进 argv**，
#     因此容器里 `ps` 看不到它；
#   * 日志里只出现 `--api-key ***` 这样的打码形态（真的万一出现 argv 也不会泄漏），
#     且本脚本自己的日志行从不打印 key；
#   * vendored 工具把 ais_bench 模型配置写成读 `ENDPOINT_API_KEY` 的表达式，
#     **不写明文 key**，退出时再删掉该临时配置 —— 所以 key 不落日志、不留临时配置。
#
# 产物写到 /workspace/output（可用 AG_OUTPUT_DIR 覆盖）：
#   result.json（平台长表，metrics 带 labels.group）、result.html（多组对比报告）、
#   result.csv（开头 group 列，一行 = 组 × 探测点）、logs/sla.log、raw/、
#   sla_out/g<组>/（group.json + 工具原生产物：sla_summary.json、sla_points.csv、run.log、
#   aisbench_all.log、points/**）
#   产物契约三选一（D-74）本 Runner 三个都出：机器消费看 json，人先看 html，横比/二次处理用 csv。
#
# 指标口径（附录 A / openapi `ResultMetric`：名字只放指标，统计量与单位走字段）：
#   所有指标都带 labels.group（1-based 的组号；单组也是 1），其余维度保留：
#   sla_max_concurrency（count/count, labels.scope=search）
#   output_throughput（tokens_per_s/max, labels.concurrency）
#   ttft（ms/mean, labels.concurrency）  tpot（ms/p90, labels.concurrency）
#   hit_rate（percent/mean, labels.concurrency）  probes_total（count/count）
#   sla_max_concurrency **只取实测并发达标（>= 目标 80%）的 PASS 点**；不达标点标
#   degraded、不参与取值；全部降级时不输出该指标并在 notes 说明「结论不可用」。
#
# 退出码（与 result.json.status 一致）：
#   0  succeeded                        至少一组工具退出码 0 且摘要有效（失败组写 notes）
#   1  failed   SLA_PRECHECK_FAILED            工具退出码 2：预检（并发=1）不达标
#   1  failed   SLA_NO_FEASIBLE_CONCURRENCY    工具退出码 3：没有任何并发点达标
#   1  failed   RESULT_INVALID                 工具退出码 0 但摘要缺失/损坏/dry-run（结果不可用）
#   1  failed   RUNNER_NONZERO_EXIT            工具退出码 1 / 异常退出 / work_path 不可写
#   全部组失败时按优先级取码：RUNNER_NONZERO_EXIT > RESULT_INVALID >
#     SLA_PRECHECK_FAILED > SLA_NO_FEASIBLE_CONCURRENCY。
#   2  failed   VALIDATION_ERROR               参数/输入预检错误（任一行非法，带行号/组号）
#
# 错误码只能用平台码表里有的（server/internal/domain/codes.go + openapi `ErrorCode`）：
# 自造一个码不会报错，而是被平台**静默降级成 RUNNER_NONZERO_EXIT**、丢掉区分信息
# （评审 #62 就是这么发现 SLA_* 码缺失的）。
# =============================================================================
set -uo pipefail   # 不用 -e：任何一步失败也要把 result.json 写出来（§5.9）

VERSION="0.8.7"
OUT="${AG_OUTPUT_DIR:-/workspace/output}"
LOG_DIR="${OUT}/logs"
RAW_DIR="${OUT}/raw"
SLA_OUT="${OUT}/sla_out"
RESULT="${OUT}/result.json"
# 与 tool/sla_tool/search.py 的 MEASURED_CONCURRENCY_MIN_RATIO 同一口径：
# PASS 点的实测并发 / 目标并发 低于它 → 该点 degraded，不参与 sla_max_concurrency。
MEASURED_RATIO_MIN="0.8"
# vendored 工具根（镜像里固定在 /runner/tool；测试时可用 RUNNER_TOOL_DIR 覆盖）
TOOL_DIR="${RUNNER_TOOL_DIR:-/runner/tool}"
TOOL_SLA="${TOOL_DIR}/sla_search.py"
# 自身位置：镜像里是 /runner，仓库里直接跑就是 runners/aisbench-sla——两种情况同构。
SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
SELF_DIR="$(cd "$(dirname "${SELF}")" && pwd)"
REPORT_PY="${RUNNER_REPORT:-${SELF_DIR}/report.py}"
[ -f "${REPORT_PY}" ] || REPORT_PY="/runner/report.py"

mkdir -p "${LOG_DIR}" "${RAW_DIR}" 2>/dev/null || { echo "无法创建 ${LOG_DIR}" >&2; exit 2; }
LOG="${LOG_DIR}/sla.log"
log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${LOG}" >&2; }
# 早清理上次 sla_out：参数校验失败时 result.json 不能读到上一次的 group.json/sla_summary。
if [ -d "${SLA_OUT}" ]; then rm -rf "${SLA_OUT}" 2>/dev/null || true; fi

# 元信息（§5.3）：平台注入；独立运行缺省 local / 1 / 1
TASK_ID="${AG_TASK_ID:-local}"
ATTEMPT_NO="${AG_ATTEMPT:-1}"
RUNNER_SEQ="${AG_RUNNER_SEQ:-1}"
# 平台当前**不注入** AG_RUNNER_IMAGE（executor 渲染 Job 时没给设这个变量），
# 所以 result.json 的 runner.image_ref 恒为 "unknown" —— 这是预期行为，不是缺陷。
IMAGE_REF="${AG_RUNNER_IMAGE:-unknown}"

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
START_EPOCH="$(date +%s)"

is_uint() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
num_or() { if is_uint "$1"; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
# 「一行一个值」→ JSON 数组：metrics 端点里有 : / ? = &，用 JSON 交给工具比逗号拼接稳。
json_array() {
  python3 -c 'import json,sys; print(json.dumps([line.strip() for line in sys.stdin if line.strip()], ensure_ascii=False))'
}

usage() {
  cat >&2 <<'EOF'
用法: /runner/run.sh [--params-file <jsonl>] [--url=<base URL>] [--model_name=<name>] [--model_path=<路径>]

输入文件（JSONL，每行 = 一个独立实验组；空行与 # 注释行跳过；平台内由
AG_PARAMS_FILE / /workspace/input/params.jsonl 提供）:
  组号按数据行 1-based，原文件行号用于报错；每组必须给全自己的 sla / work_path 等参数，
  不跨行继承或累加。任一行非法会在开跑前整体拒绝（exit 2，带行号/组号）。
  公共参数不进文件（§5.4.1）：url / model_name / model_path 走 AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH

负载与搜索:
  {"sla":["ttft.avg:1200","tpot.avg:30"]}        必填，多条 AND（也可给单个字符串）
  {"input_len":2048,"output_len":32,"data_num":64}
  {"start":1,"max":256,"max_probes":20,"tolerance":1,"max_bisect":5}
  {"request_rate":3}                             0=不限速
  {"dataset_type":"prefix_cache"|"normal","prefix_num":1,"repeat_rate":"90%","seed":1,"dp":1}
  {"metrics_info":["http://10.3.4.1:8090/metrics","http://10.3.4.2:8091/metrics"]}
                                                 命中率采集端点（完整 URL；PD 分离时填各 P 节点，
                                                 逐端点 + 合计都进结果；缺省用被测服务 host:port）

数据与环境:
  {"dataset":"/path/a.jsonl","dataset_path":"/path/datasets"}
  {"work_path":"/tmp/aisbench-ws"}               必填且**可写**；平台上必须落在 /tmp 下；
                                                 工具实际使用 <work_path>/argus-g<组>（组间隔离）
  {"aisbench_cmd":"ais_bench","aisbench_extra_args":"","point_timeout":0,
   "prefix_warmup":"per-point","no_stream":false}

独立运行 CLI（§5.10，公共参数优先于环境变量）:
  --url=<OpenAI 兼容 base URL>   形如 http://host:8000/v1（末段 /v1 会去掉再交给工具）
  --model_name=<服务端模型名>
  --model_path=<容器内模型/权重路径>   原样透传给 ais_bench；由平台统一挂载提供（默认 /models）

示例（离线冒烟）:
  # stub 只在 **tests/Dockerfile.stub** 构建的测试镜像里（发布镜像不带 stub，
  # 真镜像用镜像自带的 ais_bench）。测试镜像里：
  echo '{"sla":["ttft.avg:100000"],"input_len":128,"output_len":8,"data_num":8,
         "dataset":"/runner/fixtures/smoke_dataset.jsonl",
         "aisbench_cmd":"/runner/tool/tests/stub_aisbench.py","work_path":"/tmp/aisbench-ws"}' > /tmp/p.jsonl
  /runner/run.sh --params-file /tmp/p.jsonl \
    --url=http://127.0.0.1:18080/v1 --model_name=mock-llm --model_path=/models/Qwen3-0.6B
  # 多组：/tmp/p.jsonl 写两行（各自不同 sla/max 等），结果在 sla_out/g1、g2/，
  # result.json 的 metrics 带 labels.group，result.csv 首列 group、result.html 按组展示。
EOF
}

# --- result.json 写入（本 Runner 选择产出 result.json；失败也写，D-74 三选一 + §5.9 归一化）---
# 用 python3 写：镜像里没有 jq（只有 requests 一个 pip 依赖），而 python3 一定在。
write_result() {
  AG_OUT="${OUT}" AG_VERSION="${VERSION}" \
  AG_TASK_ID="${TASK_ID}" \
  AG_ATTEMPT_NO="$(num_or "${ATTEMPT_NO}" 1)" \
  AG_RUNNER_SEQ="$(num_or "${RUNNER_SEQ}" 1)" \
  AG_IMAGE="${IMAGE_REF}" AG_STARTED="${STARTED}" AG_START_EPOCH="${START_EPOCH}" \
  AG_URL="${URL}" AG_MODEL_NAME="${MODEL_NAME}" AG_MODEL_PATH="${MODEL_PATH}" \
  AG_INPUT_LEN="${INPUT_LEN}" AG_OUTPUT_LEN="${OUTPUT_LEN}" AG_DATA_NUM="${DATA_NUM}" \
  AG_START="${START_C}" AG_MAX="${MAX_C}" AG_MAX_PROBES="${MAX_PROBES}" \
  AG_REQUEST_RATE="${REQUEST_RATE}" AG_DATASET_TYPE="${DATASET_TYPE}" \
  AG_DATASET="${DATASET}" AG_DATASET_PATH="${DATASET_PATH}" AG_WORK_PATH="${WORK_PATH}" \
  AG_AISBENCH_CMD="${AISBENCH_CMD}" AG_SLA_LIST="$(printf '%s\n' ${SLA_ITEMS[@]+"${SLA_ITEMS[@]}"})" \
  AG_METRICS_LIST="$(printf '%s\n' ${METRICS_INFO_ITEMS[@]+"${METRICS_INFO_ITEMS[@]}"})" \
  python3 - <<'PYRESULT'
import hashlib
import json
import os
import sys
import time

OUT = os.environ.get("AG_OUT", "/workspace/output")
SLA_OUT_ROOT = os.path.join(OUT, "sla_out")
RESULT = os.path.join(OUT, "result.json")
MAX_ARTIFACT_BYTES = 50 * 1024 * 1024


def env(name, default=""):
    value = os.environ.get(name)
    return default if value is None else value


def as_int(name, default=None):
    raw = env(name).strip()
    if raw == "":
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def as_number(name, cast=float):
    raw = env(name).strip()
    if raw == "":
        return None
    try:
        return cast(raw)
    except ValueError:
        return None


status = env("AG_STATUS", "failed").strip() or "failed"
code = env("AG_CODE").strip()
reason = env("AG_REASON").strip()
extra_note = env("AG_EXTRA_NOTE").strip()
retryable = env("AG_RETRYABLE", "false").strip() == "true"
tool_version = env("AG_TOOL_VERSION").strip()
version = env("AG_VERSION")
start_epoch = as_number("AG_START_EPOCH", int) or int(time.time())
finished = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
duration_ms = max(0, int((time.time() - start_epoch) * 1000))

# ---------------------------------------------------------------- 实验组元数据
# 每个实验组独立一个目录 sla_out/g<组>/，组内写 group.json（参数、rc、状态、原因、
# 摘要是否有效、耗时）与工具原生的 sla_summary.json。result.json 从这些组元数据聚合。
groups = []
try:
    names = sorted(os.listdir(SLA_OUT_ROOT))
except OSError:
    names = []
for name in names:
    if not (name.startswith("g") and name[1:].isdigit()):
        continue
    meta_path = os.path.join(SLA_OUT_ROOT, name, "group.json")
    if not os.path.isfile(meta_path):
        continue
    try:
        with open(meta_path, "r", encoding="utf-8") as handle:
            meta = json.load(handle)
    except (OSError, ValueError):
        continue
    if not isinstance(meta, dict):
        continue
    try:
        number = int(meta.get("group") or name[1:])
    except (TypeError, ValueError):
        continue
    meta["group"] = number
    meta["_dir"] = os.path.join(SLA_OUT_ROOT, name)
    groups.append(meta)
groups.sort(key=lambda item: item["group"])
group_count = len(groups)
multi = group_count > 1


def rel(path):
    return os.path.relpath(path, OUT).replace(os.sep, "/")


def read_summary(meta):
    path = os.path.join(OUT, str(meta.get("summary")
                                or "sla_out/g%d/sla_summary.json" % meta["group"]))
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return None, "没有产出 %s（工具没跑到写摘要那一步）" % rel(path)
    except (OSError, ValueError) as exc:
        return None, "%s 无法解析：%s" % (rel(path), exc)
    if not isinstance(data, dict):
        return None, "%s 不是 JSON 对象" % rel(path)
    return data, ""


# 「最大并发」必须是被测出来的（评审 #62 硬问题 2）：只认实测并发达到目标并发
# MEASURED_RATIO_MIN 的 PASS 点。低于门槛（或压根没测到）的点标 degraded，
# 不参与取值——它不是「服务能扛几并发」，而是「配置把在飞量卡在几」。
MEASURED_RATIO_MIN = float(env("AG_MEASURED_RATIO_MIN", "0.8") or 0.8)


def point_concurrency(point):
    try:
        return int(point.get("concurrency"))
    except (TypeError, ValueError):
        return None


def point_passed(point):
    verdict = str(point.get("verdict") or "").strip().upper()
    if verdict in ("PASS", "FAIL"):
        return verdict == "PASS"
    return bool(point.get("ok"))


def point_is_degraded(point):
    ratio = point.get("measured_concurrency_ratio")
    if isinstance(ratio, (int, float)) and not isinstance(ratio, bool):
        return bool(point.get("degraded")) or float(ratio) < MEASURED_RATIO_MIN
    measured = point.get("measured_concurrency")
    conc = point_concurrency(point)
    if not conc or not isinstance(measured, (int, float)) or isinstance(measured, bool) \
            or measured < 0:
        return True          # 测不到 = 不能证明并发真的达到了
    return bool(point.get("degraded")) or float(measured) / float(conc) < MEASURED_RATIO_MIN


def point_ratio(point):
    ratio = point.get("measured_concurrency_ratio")
    if isinstance(ratio, (int, float)) and not isinstance(ratio, bool):
        return float(ratio)
    measured = point.get("measured_concurrency")
    conc = point_concurrency(point)
    if conc and isinstance(measured, (int, float)) and not isinstance(measured, bool) \
            and measured >= 0:
        return float(measured) / float(conc)
    return None


def metrics_items(meta):
    params = meta.get("params") or {}
    value = params.get("metrics_info")
    if value is None and not multi:
        return [line.strip() for line in env("AG_METRICS_LIST").splitlines() if line.strip()]
    if value is None:
        return []
    items = value if isinstance(value, list) else [value]
    return [str(item).strip() for item in items if str(item).strip()]


def map_summary(summary, group, meta):
    """单组 summary → (metrics, notes, info)；metrics 的 labels 都带 1-based group。"""
    g = int(group)
    points = [p for p in (summary.get("points") or []) if isinstance(p, dict)]
    max_ok = summary.get("max_ok_concurrency")
    passing = [p for p in points if point_passed(p) and str(p.get("kind")) != "warmup"]
    degraded = [p for p in passing if point_is_degraded(p)]
    verified = [p for p in passing if not point_is_degraded(p)]
    effective_max = max((point_concurrency(p) for p in verified
                         if point_concurrency(p) is not None), default=None)
    selected = None
    if effective_max is not None:
        same = [p for p in verified if point_concurrency(p) == effective_max]
        probes = [p for p in same if str(p.get("kind")) != "preflight"]
        selected = (probes or same)[0] if (probes or same) else None

    metrics = []
    missing = []
    notes = []

    # 1) SLA 内最大并发（只取实测并发达标的点）
    if effective_max is not None:
        metrics.append({
            "name": "sla_max_concurrency",
            "value": int(effective_max),
            "unit": "count",
            "statistic": "count",
            "labels": {"scope": "search", "group": g},
        })
    elif isinstance(max_ok, (int, float)) and not isinstance(max_ok, bool):
        missing.append(
            "sla_max_concurrency（工具报 max_ok_concurrency=%s，但没有任何 PASS 点的实测并发达到"
            "目标的 %d%%，并发没被真正压满 —— 结论不可用，不输出该指标）"
            % (int(max_ok), int(MEASURED_RATIO_MIN * 100)))
    else:
        missing.append("sla_max_concurrency（sla_summary.json 里没有 max_ok_concurrency）")

    # 2) 最高输出吞吐（可能出现在不达标的点上——工具把「峰值」与「SLA 内最高」分开报）
    peak = {}
    throughput = summary.get("throughput") if isinstance(summary, dict) else None
    if isinstance(throughput, dict):
        peak = throughput.get("peak") or {}
    peak_value = peak.get("value") if isinstance(peak, dict) else None
    peak_degraded = False
    if isinstance(peak_value, (int, float)) and not isinstance(peak_value, bool) and peak_value >= 0:
        labels = {"group": g}
        if peak.get("concurrency") is not None:
            labels["concurrency"] = int(peak["concurrency"])
            peak_degraded = any(point_concurrency(p) == int(peak["concurrency"]) and point_is_degraded(p)
                                for p in passing)
        metrics.append({
            "name": "output_throughput",
            "value": round(float(peak_value), 3),
            "unit": "tokens_per_s",
            "statistic": "max",
            "labels": labels,
        })
    else:
        missing.append("output_throughput（没有任何点的输出吞吐可解析）")

    # 3) 选中点（实测并发达标的最大并发点）的 TTFT AVG / TPOT P90 / 缓存命中率
    if selected is None:
        if points:
            missing.append("ttft/tpot/hit_rate（没有实测并发达标、且在 sla_max_concurrency 上的探测点）")

    def point_metric(point, key, name, unit, statistic, labels, scale=1.0):
        raw = point.get(key) if isinstance(point, dict) else None
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw >= 0:
            metrics.append({
                "name": name,
                "value": round(float(raw) * scale, 3),
                "unit": unit,
                "statistic": statistic,
                "labels": labels,
            })
            return True
        return False

    hit_note = ""
    if selected is not None:
        label = {"concurrency": int(effective_max), "group": g}
        if not point_metric(selected, "ttft_avg_ms", "ttft", "ms", "mean", label):
            missing.append("ttft（该点 TTFT 无数据）")
        if not point_metric(selected, "tpot_p90_ms", "tpot", "ms", "p90", label):
            missing.append("tpot（该点 TPOT 无数据）")
        hit_raw = selected.get("hbm_hit_rate")
        if isinstance(hit_raw, (int, float)) and not isinstance(hit_raw, bool):
            metrics.append({
                "name": "hit_rate",
                "value": round(float(hit_raw) * 100, 2),
                "unit": "percent",
                "statistic": "mean",
                "labels": label,
            })
        else:
            hit_note = str(selected.get("hit_rate_note") or "").strip()
        # 逐端点命中率（metrics_info）：labels.endpoint = 端点标签（host:port），与聚合那条
        # （不带 endpoint）并存。PD 分离时用来确认每个 P 节点都吃到了流量。
        by_endpoint = selected.get("hit_rate_by_endpoint") or {}
        for endpoint, rates in sorted(by_endpoint.items()):
            if not isinstance(rates, dict):
                continue
            for scope, rate_key in (("hbm", "hbm_hit_rate"), ("external", "ext_hit_rate")):
                percent = rates.get(rate_key)
                if isinstance(percent, (int, float)) and not isinstance(percent, bool):
                    metrics.append({
                        "name": "hit_rate",
                        "value": round(float(percent) * 100, 2),
                        "unit": "percent",
                        "statistic": "mean",
                        "labels": dict(label, scope=scope, endpoint=str(endpoint)),
                    })

    # 4) 探测点数
    if isinstance(summary, dict):
        probes = [p for p in points if isinstance(p, dict) and str(p.get("kind")) != "warmup"]
        metrics.append({
            "name": "probes_total",
            "value": len(probes),
            "unit": "count",
            "statistic": "count",
            "labels": {"scope": "search", "group": g},
        })
    else:
        missing.append("probes_total（没有探测点记录）")

    # ---- 本组说明（调用方决定是否加 g=N 前缀）----
    if isinstance(summary, dict):
        slas = summary.get("sla_labels") or []
        if slas:
            notes.append("SLA 口径：" + "；".join(str(s) for s in slas))
        note = str(summary.get("note") or "").strip()
        if note:
            notes.append(note)
        error = str(summary.get("error") or "").strip()
        if error:
            notes.append("工具报错：" + error)
        for warning in (summary.get("warnings") or [])[:3]:
            notes.append("注意：" + str(warning))
    if degraded:
        notes.append(
            "并发点降级（实测并发 < 目标并发的 %d%%，不参与 sla_max_concurrency）：%s"
            % (int(MEASURED_RATIO_MIN * 100),
               "，".join(
                   "c=%s 实测 %s（%s）" % (
                       point_concurrency(p),
                       ("测不到" if p.get("measured_concurrency") is None
                        or not isinstance(p.get("measured_concurrency"), (int, float))
                        else "%.1f" % float(p.get("measured_concurrency"))),
                       ("%d%%" % int(point_ratio(p) * 100)) if point_ratio(p) is not None else "无实测值")
                   for p in degraded)))
    if effective_max is None and passing:
        notes.append(
            "并发未被真正测出：所有 PASS 点的实测并发都低于目标并发 —— 不输出 "
            "sla_max_concurrency，本次结论不可用（建议 request_rate=0 且 data_num >= 4×max 后重跑）")
    if peak_degraded:
        notes.append("output_throughput 取自降级点（该点实测并发低于目标并发，吞吐对应的是更低的实际并发）")
    if hit_note:
        notes.append("hit_rate 未提供：" + hit_note)
    endpoint_items = metrics_items(meta)
    if len(endpoint_items) > 1:
        notes.append("metrics 端点（metrics_info）：" + "；".join(endpoint_items)
                     + "——逐端点命中率在 metrics 的 labels.endpoint 上，聚合值不带 endpoint")
    if missing:
        notes.append("未写入的指标：" + "；".join(missing))
    info = {
        "effective_max": effective_max,
        "max_ok": max_ok,
        "degraded": degraded,
        "passing": passing,
        "points": points,
    }
    return metrics, notes, info


# ---------------------------------------------------------------- 逐组聚合
all_metrics = []
notes = []
if reason:
    notes.append(reason)
if extra_note:
    notes.append(extra_note)
infos = {}
group_summaries = {}
for meta in groups:
    g = int(meta["group"])
    summary, summary_error = read_summary(meta)
    group_summaries[g] = summary
    prefix = ("g=%d：" % g) if multi else ""
    if not tool_version:
        tool_version = str(meta.get("tool_version") or "").strip()
    if multi and str(meta.get("status") or "") != "succeeded":
        rc_text = meta.get("rc")
        notes.append(prefix + "失败（exit=%s，code=%s）：%s"
                     % ("—" if rc_text is None else rc_text,
                        str(meta.get("code") or "RUNNER_NONZERO_EXIT"),
                        str(meta.get("reason") or "没有错误说明")))
    if summary is None:
        problem = str(meta.get("summary_problem") or "").strip() or summary_error
        if problem:
            notes.append(prefix + problem)
        continue
    metrics_local, notes_local, info = map_summary(summary, g, meta)
    infos[g] = info
    notes.extend(prefix + item for item in notes_local)
    problem = str(meta.get("summary_problem") or "").strip()
    if problem:
        notes.append(prefix + problem)
    if str(meta.get("status") or "") == "succeeded" and bool(meta.get("summary_valid", True)):
        all_metrics.extend(metrics_local)

# ---------------------------------------------------------------- 产物
def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def tail_truncate(path, limit):
    size = os.path.getsize(path)
    with open(path, "rb") as handle:
        handle.seek(size - limit)
        data = handle.read()
    tmp = path + ".truncated"
    with open(tmp, "wb") as handle:
        handle.write(data)
    os.replace(tmp, path)
    return size


candidates = ["result.html", "result.csv"]
for meta in groups:
    directory = meta["_dir"]
    rel_dir = rel(directory)
    for name in ("group.json", "sla_summary.json", "sla_points.csv", "run.log", "aisbench_all.log"):
        candidates.append(rel_dir + "/" + name)
    points_dir = os.path.join(directory, "points")
    for root, _dirs, files in os.walk(points_dir):
        for name in sorted(files):
            candidates.append(os.path.relpath(os.path.join(root, name), OUT).replace(os.sep, "/"))

artifacts = []
truncated = []
for rel_path in candidates:
    full = os.path.join(OUT, rel_path)
    if not os.path.isfile(full):
        continue
    size = os.path.getsize(full)
    was_truncated = False
    if size > MAX_ARTIFACT_BYTES:
        original = tail_truncate(full, MAX_ARTIFACT_BYTES)
        truncated.append("%s（%d 字节 → 保留末尾 %d 字节）" % (rel_path, original, MAX_ARTIFACT_BYTES))
        size = os.path.getsize(full)
        was_truncated = True
    entry = {
        "name": rel_path[len("sla_out/"):] if rel_path.startswith("sla_out/") else rel_path,
        "path": rel_path,
        "size_bytes": size,
        "sha256": sha256_of(full),
    }
    if was_truncated:
        entry["truncated"] = True
    artifacts.append(entry)

if truncated:
    notes.append("产物超 50MB 已截断（保留末尾）：" + "；".join(truncated))
notes_text = "；".join(n for n in notes if n)
if len(notes_text) > 4000:
    notes_text = notes_text[:3999] + "…"

# ---------------------------------------------------------------- 错误对象
error_obj = None
if status != "succeeded":
    if group_count == 1:
        meta = groups[0]
        g = int(meta["group"])
        summary = group_summaries.get(g)
        detail = {
            "tool_exit_code": meta.get("rc"),
            "summary": meta.get("summary") or ("sla_out/g%d/sla_summary.json" % g),
        }
        if isinstance(summary, dict):
            info = infos.get(g) or {}
            detail["tool_status"] = summary.get("status")
            detail["sla_max_concurrency"] = (info.get("effective_max")
                                             if info.get("effective_max") is not None
                                             else summary.get("max_ok_concurrency"))
            detail["degraded_points"] = [point_concurrency(p)
                                         for p in (info.get("degraded") or [])]
    else:
        detail = {
            "group_count": group_count,
            "groups": [
                {"group": int(meta["group"]), "line": meta.get("line"),
                 "rc": meta.get("rc"), "status": meta.get("status"),
                 "code": meta.get("code"), "reason": meta.get("reason"),
                 "summary": meta.get("summary")}
                for meta in groups
            ],
        }
        if not groups:
            detail["tool_exit_code"] = as_number("AG_RC", int)
    error_obj = {
        "code": code or "RUNNER_NONZERO_EXIT",
        "message": (reason or "aisbench-sla 执行失败")[:1000],
        "detail": detail,
        "retryable": retryable,
    }

# ---------------------------------------------------------------- workload
single_effective = (infos.get(int(groups[0]["group"])) or {}).get("effective_max") \
    if group_count == 1 else None
if group_count > 1:
    entries = []
    for meta in groups:
        g = int(meta["group"])
        info = infos.get(g) or {}
        params = meta.get("params") or {}
        entry = {
            "group": g,
            "line": meta.get("line"),
            "status": meta.get("status"),
            "code": meta.get("code") or "",
            "rc": meta.get("rc"),
            "params": params,
            "effective_work_path": meta.get("effective_work_path") or "",
        }
        effective = info.get("effective_max")
        if effective is not None:
            entry["sla_max_concurrency"] = int(effective)
            entry["concurrency"] = int(effective)
        else:
            configured = params.get("max", 256)
            try:
                entry["concurrency"] = int(configured)
            except (TypeError, ValueError):
                entry["concurrency"] = 256
        if info.get("max_ok") is not None:
            entry["sla_max_concurrency_config"] = info.get("max_ok")
        entries.append(entry)
    workload = {
        "base_url": env("AG_URL"),
        "model_name": env("AG_MODEL_NAME"),
        "model_path": env("AG_MODEL_PATH"),
        "group_count": group_count,
        "groups": entries,
    }
    workload = {key: value for key, value in workload.items() if value not in (None, "", [])}
else:
    workload = {
        "base_url": env("AG_URL"),
        "model_name": env("AG_MODEL_NAME"),
        "model_path": env("AG_MODEL_PATH"),
        "input_len": as_number("AG_INPUT_LEN", int),
        "output_len": as_number("AG_OUTPUT_LEN", int),
        "data_num": as_number("AG_DATA_NUM", int),
        "sla": [line for line in env("AG_SLA_LIST").splitlines() if line.strip()],
        "start": as_number("AG_START", int),
        "max_concurrency": as_number("AG_MAX", int),
        # 本次结论落在哪个并发上（实测达标的最大并发）；没测出来时退回配置上限，
        # 让下游至少知道这一轮压的是哪个形态（附录 A `workload` 要求带 concurrency）。
        "concurrency": (int(single_effective) if single_effective is not None
                        else as_number("AG_MAX", int)),
        "max_probes": as_number("AG_MAX_PROBES", int),
        "request_rate": as_number("AG_REQUEST_RATE", float),
        "dataset_type": env("AG_DATASET_TYPE"),
        "dataset": env("AG_DATASET"),
        "dataset_path": env("AG_DATASET_PATH"),
        "work_path": env("AG_WORK_PATH"),
        "aisbench_cmd": env("AG_AISBENCH_CMD"),
        "metrics_info": [line for line in env("AG_METRICS_LIST").splitlines() if line.strip()],
    }
    workload = {key: value for key, value in workload.items() if value not in (None, "", [])}

if not tool_version:
    for meta in groups:
        if meta.get("tool_version"):
            tool_version = str(meta["tool_version"])
            break

payload = {
    "schema_version": "2.0",
    "task_id": env("AG_TASK_ID", "local") or "local",
    "attempt_no": as_int("AG_ATTEMPT_NO", 1),
    "runner_seq": as_int("AG_RUNNER_SEQ", 1),
    "runner": {
        "name": "aisbench-sla",
        "version": version,
        "image_ref": env("AG_IMAGE", "unknown"),
    },
    "status": status,
    "started_at": env("AG_STARTED"),
    "finished_at": finished,
    "duration_ms": duration_ms,
    "workload": workload,
    "metrics": all_metrics,
    "error": error_obj,
    "artifacts": artifacts,
    "notes": notes_text,
    "metadata": {
        "tool": "aisbench-sla",
        "tool_version": tool_version or "unknown",
        "tool_source": "vendored e271cb3bdddb714e526b0f8e5627c036e579d409 + 本地改动（见 tool/VENDORED.md）",
        "output_dir": "sla_out",
        "group_count": group_count,
    },
}

tmp = RESULT + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
os.replace(tmp, RESULT)
print("[runner] result.json: status=%s metrics=%d artifacts=%d groups=%d"
      % (status, len(all_metrics), len(artifacts), group_count), file=sys.stderr)
PYRESULT
}

# 参数错误统一出口：写 result.json（status=failed / VALIDATION_ERROR）后退出 2
param_error() {
  local message="$1"
  log "参数错误：${message}"
  usage
  AG_STATUS=failed AG_CODE=VALIDATION_ERROR AG_REASON="${message}" \
  AG_RETRYABLE=false AG_RC="" AG_EXTRA_NOTE="本脚本参数校验未通过，未执行任何压测" \
    write_result || log "result.json 写入失败"
  exit 2
}

# 运行期硬失败出口（work_path 不可写、摘要损坏等）：写 result.json 后退出 1。
# 这些都不是参数错误（参数本身合法），所以退出码用 1、code 用 RUNNER_NONZERO_EXIT。
# 可选第 3/4 参：平台码表里的 code 与 retryable（如 ENDPOINT_UNREACHABLE → retryable=true）。
# 形参约定 (message, code, note, retryable)——issue #237（同 aisbench-prefix）。
hard_fail() {
  local message="$1"
  local code="${2:-RUNNER_NONZERO_EXIT}"
  local note="${3:-}"
  local retryable="${4:-false}"
  log "失败：${message}"
  AG_STATUS=failed AG_CODE="${code}" AG_REASON="${message}" \
  AG_RETRYABLE="${retryable}" AG_RC="" AG_EXTRA_NOTE="${note}" \
    write_result || log "result.json 写入失败"
  exit 1
}

# --- 输入文件解析（§5.3）：JSONL 逐行 → shell 变量 -------------------------------
# 用 python3 解析（镜像里没有 jq）：逐行 json.loads、必须为对象、白名单字段，
# sla 可给字符串数组或单个字符串（逐条展开），其余字段必须是标量（类型由平台提交期
# 校验，这里做兜底）；未声明字段从严拒绝。多行时后面的标量覆盖前面。
# 白名单（与 runner.yaml.parameters 一一对应）：
PARSED_KEYS="input_len output_len data_num start max max_probes tolerance max_bisect \
request_rate dataset_type prefix_num repeat_rate seed dp dataset dataset_path work_path \
aisbench_cmd aisbench_extra_args point_timeout prefix_warmup no_stream metrics_info"

parse_params_file() {
  local file="$1"
  [ -r "${file}" ] || { param_error "输入文件不存在或不可读：${file}"; }
  local parsed
  parsed="$(mktemp "${TMPDIR:-/tmp}/aisbench-sla-params.XXXXXX")" || { hard_fail "无法创建临时文件"; }
  PARSED_TMP="${parsed}"
  if ! python3 - "${file}" >"${parsed}" <<'PYPARSE'
import json
import sys

KNOWN = set("""sla metrics_info input_len output_len data_num start max max_probes tolerance max_bisect
request_rate dataset_type prefix_num repeat_rate seed dp dataset dataset_path work_path
aisbench_cmd aisbench_extra_args point_timeout prefix_warmup no_stream metrics_info""".split())

path = sys.argv[1]
with open(path, "r", encoding="utf-8") as handle:
    for lineno, line in enumerate(handle, 1):
        text = line.strip()
        if not text:
            continue
        try:
            obj = json.loads(text)
        except ValueError as exc:
            print("输入第 %d 行不是合法 JSON：%s" % (lineno, exc), file=sys.stderr)
            raise SystemExit(2)
        if not isinstance(obj, dict):
            print("输入第 %d 行不是 JSON 对象：%s" % (lineno, text[:80]), file=sys.stderr)
            raise SystemExit(2)
        for key, value in obj.items():
            if key not in KNOWN:
                print("输入第 %d 行含未声明字段：%s" % (lineno, key), file=sys.stderr)
                raise SystemExit(2)
            if key == "sla":
                items = value if isinstance(value, list) else [value]
                if not items:
                    continue
                for item in items:
                    if not isinstance(item, str):
                        print("输入第 %d 行：sla 的每条约束必须是字符串" % lineno, file=sys.stderr)
                        raise SystemExit(2)
                    print("SLA\t%s" % item)
            elif key == "metrics_info":
                # metrics 端点列表（完整 URL 或 host:port）；逐项输出，由 shell 侧收进数组。
                items = value if isinstance(value, list) else [value]
                if not items:
                    continue
                for item in items:
                    text = str(item).strip()
                    if not text:
                        continue
                    if any(ch.isspace() for ch in text):
                        print("输入第 %d 行：metrics_info 的每一项不能含空白：%r" % (lineno, text),
                              file=sys.stderr)
                        raise SystemExit(2)
                    if "@" in text:
                        print("输入第 %d 行：metrics_info 不支持带凭据的 URL（user:pass@host）："
                              "凭据只走环境变量（§12.4），本 Runner 也不支持给 metrics "
                              "端点鉴权" % lineno, file=sys.stderr)
                        raise SystemExit(2)
                    if not (text.startswith(("http://", "https://")) or ":" in text):
                        print("输入第 %d 行：metrics_info 需要 http(s):// 开头的 URL 或 host:port，"
                              "收到 %r" % (lineno, text), file=sys.stderr)
                        raise SystemExit(2)
                    print("METRICS_INFO\t%s" % text)
            elif isinstance(value, bool):
                print("%s\t%s" % (key.upper(), "true" if value else "false"))
            elif isinstance(value, (int, float, str)):
                # 键转大写：与脚本内的 shell 变量名一一对应（input_len → INPUT_LEN）。
                # aisbench_extra_args 例外，shell 侧叫 AISBENCH_EXTRA（由 read 循环处理）。
                print("%s\t%s" % (key.upper(), value))
            else:
                print("输入第 %d 行：%s 必须是标量（字符串/数字/布尔）" % (lineno, key), file=sys.stderr)
                raise SystemExit(2)
PYPARSE
  then
    rm -f "${PARSED_TMP}" 2>/dev/null || true
    param_error "输入文件解析失败（见上一行平台外报错，带行号）"
  fi
  local key val
  while IFS=$'\t' read -r key val; do
    [ -n "${key}" ] || continue
    val="${val%$'\r'}"   # 防御：Windows 上自测时 python 可能写出 CRLF
    case "${key}" in
      SLA)                 SLA_ITEMS+=("${val}") ;;
      METRICS_INFO)        METRICS_INFO_ITEMS+=("${val}") ;;
      AISBENCH_EXTRA_ARGS) AISBENCH_EXTRA="${val}" ;;   # shell 侧变量名与 jsonl 键不同
      # 同类：jsonl 键 → shell 侧变量名不同，漏了映射会**静默丢参数**
      # （v2 重构引入：start/max 一直被丢，阶梯永远从 1 开始——容器冒烟复现后修复）
      START)               START_C="${val}" ;;
      MAX)                 MAX_C="${val}" ;;
      *)                   printf -v "${key}" '%s' "${val}" ;;
    esac
  done < "${PARSED_TMP}"
  rm -f "${PARSED_TMP}" 2>/dev/null || true
}

# --- CLI 参数（独立运行通道，§5.10）：只有输入文件指针与公共参数 ------------------
URL=""; MODEL_NAME=""; MODEL_PATH=""
INPUT_LEN=""; OUTPUT_LEN=""; DATA_NUM=""
SLA_ITEMS=()
METRICS_INFO_ITEMS=()
START_C=""; MAX_C=""; MAX_PROBES=""; TOLERANCE=""; MAX_BISECT=""
REQUEST_RATE=""; DATASET_TYPE=""; PREFIX_NUM=""; REPEAT_RATE=""; SEED=""; DP=""
DATASET=""; DATASET_PATH=""
WORK_PATH=""; AISBENCH_CMD=""; AISBENCH_EXTRA=""; POINT_TIMEOUT=""; PREFIX_WARMUP=""
NO_STREAM="false"
HELP_REQUESTED="false"
UNKNOWN=()
PARSED_FILE=""

while [ $# -gt 0 ]; do
  arg="$1"; shift
  case "${arg}" in
    --help|-h) HELP_REQUESTED="true"; continue ;;
    --params-file)   [ $# -ge 1 ] && { PARSED_FILE="$1"; shift; continue; } || { echo "--params-file 缺少路径" >&2; exit 2; } ;;
    --params-file=*) PARSED_FILE="${arg#*=}"; continue ;;
    --url)           [ $# -ge 1 ] && { URL="$1"; shift; continue; } || { echo "--url 缺少值" >&2; exit 2; } ;;
    --url=*)         URL="${arg#*=}"; continue ;;
    --model_name)    [ $# -ge 1 ] && { MODEL_NAME="$1"; shift; continue; } || { echo "--model_name 缺少值" >&2; exit 2; } ;;
    --model_name=*)  MODEL_NAME="${arg#*=}"; continue ;;
    --model_path)    [ $# -ge 1 ] && { MODEL_PATH="$1"; shift; continue; } || { echo "--model_path 缺少值" >&2; exit 2; } ;;
    --model_path=*)  MODEL_PATH="${arg#*=}"; continue ;;
    *)      # v2：业务参数不走 argv（§5.3）——任何 --key=value 形式的业务参数都报错
      UNKNOWN+=("${arg}") ;;
  esac
done

if [ "${HELP_REQUESTED}" = "true" ]; then
  param_error "收到 --help，未执行任何测试（用法见上方）"
fi

# --- 输入文件 = **每行一个独立实验组**（0.8.5 起）---------------------------------
# 旧行为把整个 JSONL 当成一份参数（标量后行覆盖、SLA_ITEMS/METRICS_INFO_ITEMS 跨行
# 累加），只跑一次搜索——多组输入会被吞/串味。新语义：每个非空、非 # 注释行 = 一个
# 独立实验组，组号按数据行 1-based（原文件行号另行保留），各组独立重置、独立校验、
# 独立跑一次 sla_search、产物落 sla_out/g<组>/，最后按组聚合结果。
# 第一遍（PYPREVALIDATE）整体预检：JSON 合法、每行是对象、白名单字段、逐行 required/
# 类型/范围/跨字段/SLA 语法校验；任一记录非法在开跑前 param_error（exit 2）。
PARAMS_SOURCE=""
if [ -n "${PARSED_FILE}" ]; then
  PARAMS_SOURCE="${PARSED_FILE}"
elif [ -n "${AG_PARAMS_FILE:-}" ]; then
  PARAMS_SOURCE="${AG_PARAMS_FILE}"
elif [ -f /workspace/input/params.jsonl ]; then
  PARAMS_SOURCE=/workspace/input/params.jsonl
fi

# raw/groups/g<N>.json：保存原始组参数与原文件行号，供 result.json 的 workload.groups
# 与 report 使用（与 shell 变量无关，避免逐组重置后丢参数）。
rm -rf "${RAW_DIR}/groups" 2>/dev/null || true
mkdir -p "${RAW_DIR}/groups" 2>/dev/null || true

GROUP_COUNT=0
GROUP_DIR=""
if [ -n "${PARAMS_SOURCE}" ]; then
  [ -r "${PARAMS_SOURCE}" ] || param_error "输入文件不存在或不可读：${PARAMS_SOURCE}"
  GROUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aisbench-sla-groups.XXXXXX")" || hard_fail "无法创建组参数临时目录"
  PREV_ERR="$(mktemp "${TMPDIR:-/tmp}/aisbench-sla-prevalidate.XXXXXX")" || hard_fail "无法创建临时文件"
  if ! GROUP_COUNT="$(python3 - "${PARAMS_SOURCE}" "${GROUP_DIR}" "${RAW_DIR}/groups" 2>"${PREV_ERR}" <<'PYPREVALIDATE'
import json
import math
import os
import re
import sys

KNOWN = set("""sla input_len output_len data_num start max max_probes tolerance max_bisect
request_rate dataset_type prefix_num repeat_rate seed dp dataset dataset_path work_path
aisbench_cmd aisbench_extra_args point_timeout prefix_warmup no_stream metrics_info""".split())

POSITIVE_INTS = ("input_len", "output_len", "data_num", "start", "max", "max_probes",
                 "tolerance", "dp", "prefix_num")
NONNEG_INTS = ("max_bisect", "seed")
SLA_SPEC_RE = re.compile(
    r"^\s*(?P<metric>[A-Za-z_]+)[.\-_](?P<agg>[A-Za-z0-9]+)\s*[:=]\s*"
    r"(?P<op><=|>=|<|>)?\s*(?P<value>[0-9]*\.?[0-9]+)\s*$")
METRIC_ALIASES = {"ttft", "tpot", "e2e", "e2el", "output_throughput",
                  "outputtokenthroughput", "output_token_throughput"}
AGG_ALIASES = {"avg", "average", "mean", "min", "max", "median", "p50", "p75", "p90", "p99"}


def fail(lineno, group, message):
    print("输入第 %d 行（组 %d）：%s" % (lineno, group, message), file=sys.stderr)
    raise SystemExit(2)


def int_value(lineno, group, key, value):
    if isinstance(value, bool):
        fail(lineno, group, "%s 必须是整数，收到布尔值" % key)
    if isinstance(value, int):
        return value
    if isinstance(value, str) and re.fullmatch(r"[+-]?\d+", value.strip()):
        return int(value.strip())
    fail(lineno, group, "%s 必须是整数" % key)


def num_value(lineno, group, key, value):
    if isinstance(value, bool):
        fail(lineno, group, "%s 必须是非负数" % key)
    if isinstance(value, (int, float)):
        number = float(value)
    elif isinstance(value, str):
        try:
            number = float(value.strip())
        except ValueError:
            fail(lineno, group, "%s 必须是非负数（0=不限）" % key)
    else:
        fail(lineno, group, "%s 必须是非负数" % key)
    if not math.isfinite(number) or number < 0:
        fail(lineno, group, "%s 必须是非负数（0=不限速）" % key)
    return number


def check_repeat_rate(lineno, group, value):
    if isinstance(value, bool):
        fail(lineno, group, 'repeat_rate 形如 "90%"、"90"（裸百分数）或 0.9')
    try:
        if isinstance(value, (int, float)):
            ratio = float(value)
            if ratio > 1.0:
                ratio /= 100.0
        elif isinstance(value, str):
            text = value.strip()
            if not text:
                raise ValueError
            if text.endswith("%"):
                ratio = float(text[:-1]) / 100.0
            else:
                ratio = float(text)
                if ratio > 1.0:
                    ratio /= 100.0
        else:
            raise ValueError
    except ValueError:
        fail(lineno, group, 'repeat_rate 形如 "90%"、"90"（裸百分数）或 0.9，收到：%r' % (value,))
    if not math.isfinite(ratio) or not (0.0 <= ratio <= 1.0):
        fail(lineno, group, "repeat_rate 超出 [0%%,100%%]，收到：%r" % (value,))


def check_sla(lineno, group, value):
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, list):
        items = value
    else:
        fail(lineno, group, "sla 必须是字符串或字符串数组")
    if not items:
        fail(lineno, group, "sla 不能为空（至少需要一条约束）")
    for item in items:
        if not isinstance(item, str):
            fail(lineno, group, "sla 的每条约束必须是字符串")
        text = item.strip()
        if not text:
            fail(lineno, group, "sla 的约束不能为空字符串")
        match = SLA_SPEC_RE.match(text)
        if not match:
            fail(lineno, group, "无法解析 SLA 约束：%r（示例：ttft.p90:2000 / tpot.avg:30）" % text)
        metric = match.group("metric").lower()
        agg = match.group("agg").lower()
        if metric not in METRIC_ALIASES:
            fail(lineno, group, "未知 SLA 指标：%s（可用：ttft / tpot / e2e / output_throughput）"
                 % match.group("metric"))
        if agg not in AGG_ALIASES:
            fail(lineno, group, "未知统计量：%s（可用：avg / min / max / median / p50 / p75 / p90 / p99）"
                 % match.group("agg"))
        if float(match.group("value")) <= 0:
            fail(lineno, group, "SLA 阈值必须 > 0：%r" % text)


def check_metrics_info(lineno, group, value):
    items = value if isinstance(value, list) else [value]
    for item in items:
        if isinstance(item, (dict, list)) or item is None:
            fail(lineno, group, "metrics_info 的每一项必须是标量（URL 或 host:port）")
        text = str(item).strip()
        if not text:
            continue
        if any(ch.isspace() for ch in text):
            fail(lineno, group, "metrics_info 的每一项不能含空白：%r" % text)
        if "@" in text:
            fail(lineno, group, "metrics_info 不支持带凭据的 URL（user:pass@host）：凭据只走环境变量")
        if not (text.startswith(("http://", "https://")) or ":" in text):
            fail(lineno, group, "metrics_info 需要 http(s):// 开头的 URL 或 host:port，收到 %r" % text)


def validate(lineno, group, obj):
    if not isinstance(obj, dict):
        fail(lineno, group, "不是 JSON 对象：%s" % str(obj)[:80])
    for key in obj:
        if key not in KNOWN:
            fail(lineno, group, "含未声明字段：%s" % key)
    missing = [name for name in ("sla", "work_path") if name not in obj]
    if missing:
        fail(lineno, group, "缺少必填参数：%s（每个实验组都要给全自己的参数，不跨行继承）"
             % " ".join(sorted(missing)))
    if not isinstance(obj["work_path"], str) or not obj["work_path"].strip():
        fail(lineno, group, "work_path 必须是非空字符串（ais_bench 源码根/工作目录，需可写）")
    check_sla(lineno, group, obj["sla"])
    if "metrics_info" in obj:
        check_metrics_info(lineno, group, obj["metrics_info"])
    for key in ("dataset", "dataset_path", "aisbench_cmd", "aisbench_extra_args"):
        if key in obj and not isinstance(obj[key], str):
            fail(lineno, group, "%s 必须是字符串" % key)
    if "no_stream" in obj and not isinstance(obj["no_stream"], bool):
        fail(lineno, group, "no_stream 只能是 true 或 false")
    if "dataset_type" in obj and obj["dataset_type"] not in ("prefix_cache", "normal"):
        fail(lineno, group, "dataset_type 只能是 prefix_cache 或 normal")
    if "prefix_warmup" in obj and obj["prefix_warmup"] not in ("per-point", "once", "none"):
        fail(lineno, group, "prefix_warmup 只能是 per-point / once / none")
    if "repeat_rate" in obj:
        check_repeat_rate(lineno, group, obj["repeat_rate"])
    if "request_rate" in obj:
        num_value(lineno, group, "request_rate", obj["request_rate"])
    if "point_timeout" in obj:
        num_value(lineno, group, "point_timeout", obj["point_timeout"])
    start = 1
    max_c = 256
    for key in POSITIVE_INTS:
        if key not in obj:
            continue
        number = int_value(lineno, group, key, obj[key])
        if number < 1:
            fail(lineno, group, "%s 必须是正整数（≥1），收到：%r" % (key, obj[key]))
        if key == "start":
            start = number
        if key == "max":
            max_c = number
    for key in NONNEG_INTS:
        if key not in obj:
            continue
        number = int_value(lineno, group, key, obj[key])
        if number < 0:
            fail(lineno, group, "%s 必须是非负整数，收到：%r" % (key, obj[key]))
    if start > max_c:
        fail(lineno, group, "start（%d）不能大于 max（%d）" % (start, max_c))


src, group_dir, raw_dir = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(group_dir, exist_ok=True)
os.makedirs(raw_dir, exist_ok=True)
group = 0
with open(src, "r", encoding="utf-8") as handle:
    for lineno, line in enumerate(handle, 1):
        text = line.strip()
        if not text or text.startswith("#"):
            continue
        group += 1
        try:
            obj = json.loads(text)
        except ValueError as exc:
            fail(lineno, group, "不是合法 JSON：%s" % exc)
        validate(lineno, group, obj)
        with open(os.path.join(group_dir, "params-g%d.jsonl" % group), "w",
                  encoding="utf-8", newline="\n") as out:
            out.write(text + "\n")
        with open(os.path.join(raw_dir, "g%d.json" % group), "w",
                  encoding="utf-8", newline="\n") as out:
            json.dump({"group": group, "line": lineno, "params": obj}, out,
                      ensure_ascii=False, indent=2)
            out.write("\n")
print(group)
PYPREVALIDATE
)"; then
    PREV_MESSAGE="$(tail -n 3 "${PREV_ERR}" 2>/dev/null | tr '\n' ' ')"
    rm -f "${PREV_ERR}" 2>/dev/null || true
    param_error "输入文件校验失败：${PREV_MESSAGE:-见 logs/sla.log}"
  fi
  rm -f "${PREV_ERR}" 2>/dev/null || true
  case "${GROUP_COUNT}" in ''|*[!0-9]*) param_error "输入文件拆分失败（未得到实验组数量）" ;; esac
fi

# 公共参数回落（§5.4.1）：CLI 未给时读平台注入的环境变量；它们全局生效、不属于任何组
[ -n "${URL}" ]        || URL="${AG_SERVED_URL:-}"
[ -n "${MODEL_NAME}" ] || MODEL_NAME="${AG_SERVED_MODEL_NAME:-}"
[ -n "${MODEL_PATH}" ] || MODEL_PATH="${AG_MODEL_PATH:-}"

if [ "${#UNKNOWN[@]}" -gt 0 ]; then
  param_error "无法识别的参数：${UNKNOWN[*]}（v2 业务参数只走输入文件 --params-file；公共参数用 --url / --model_name / --model_path）"
fi
[ -n "${URL}" ] || param_error "缺少被测服务地址（--url 或环境变量 AG_SERVED_URL，公共参数 §5.4.1）"

if [ "${GROUP_COUNT}" -eq 0 ]; then
  # 空输入（空文件 / 只有注释）保持原有必填校验行为：先报缺少 work_path，再报缺少 sla。
  [ -n "${WORK_PATH}" ]  || param_error "缺少 work_path（输入文件字段；ais_bench 源码根，工具要求存在且可写）"
  [ "${#SLA_ITEMS[@]}" -gt 0 ] || param_error "缺少 sla（输入文件字段；SLA 搜索至少需要一条约束，如 {\"sla\":[\"ttft.avg:1200\"]}）"
fi

# --- AG_MODEL_PATH 前置校验（公共参数，全局）------------------------------------
[ -n "${MODEL_PATH}" ] || param_error "缺少容器内 tokenizer 路径（--model_path 或环境变量 AG_MODEL_PATH，公共参数 §5.4.1）：ais_bench 的性能汇总器要用它算 token 数。部署模式由 service-deploy 导出；外接模式（service: 块）平台目前不注入，可在 Task 里给 env: {AG_MODEL_PATH: /models/<模型名>}，或按 D-63 配统一共享挂载"
case "${MODEL_PATH}" in
  /*) [ -d "${MODEL_PATH}" ] || param_error "AG_MODEL_PATH 指向的目录不存在：${MODEL_PATH}（容器内绝对路径；由 D-63 统一共享挂载或 Profile 挂载提供，本 Runner 不代管权重）" ;;
esac

# --- url 归一化：平台给 OpenAI base URL（.../v1），工具要服务根地址 -----------------
TARGET="${URL}"
while [ "${TARGET%/}" != "${TARGET}" ]; do TARGET="${TARGET%/}"; done
case "${TARGET}" in
  */v1) TARGET="${TARGET%/v1}" ;;
esac

# --- 清理上次残留的 sla_out / 建根目录 --------------------------------------------
if [ -d "${SLA_OUT}" ]; then
  rm -rf "${SLA_OUT}" 2>/dev/null && log "已清理上次残留的 ${SLA_OUT}"
fi
mkdir -p "${SLA_OUT}" 2>/dev/null || hard_fail "无法创建产物目录 ${SLA_OUT}（产物必须落在 /workspace/output 下）"

# 退出时清理临时组参数目录与（万一残留的）临时模型配置。临时配置本身不含凭据。
CURRENT_GROUP_WORK_PATH=""
cleanup_model_cfg() {
  if [ -n "${CURRENT_GROUP_WORK_PATH}" ] && [ -f "${CURRENT_GROUP_WORK_PATH}/ais_bench/benchmark/configs/models/vllm_api/vllm_api_chat_temp.py" ]; then
    rm -f "${CURRENT_GROUP_WORK_PATH}/ais_bench/benchmark/configs/models/vllm_api/vllm_api_chat_temp.py" 2>/dev/null || true
  fi
  if [ -n "${GROUP_DIR}" ]; then
    rm -rf "${GROUP_DIR}" 2>/dev/null || true
  fi
}
trap cleanup_model_cfg EXIT

# --- 被测服务可达性预检（全局一次；各组共用同一 url）-------------------------------
# 新建 Pod 的前 1-2 分钟 pod→service 转发可能没就绪；12 次 × (10s 连接 + 5s 间隔) ≈ 3 分钟。
if [ "${GROUP_COUNT}" -gt 0 ]; then
  if ! python3 - "${TARGET}" <<'PYPROBE' >&2
import socket, sys
from urllib.parse import urlparse

url = sys.argv[1]
parsed = urlparse(url if "://" in url else "http://" + url)
host = parsed.hostname or ""
port = parsed.port or (443 if parsed.scheme == "https" else 80)
for attempt in range(12):
    try:
        with socket.create_connection((host, port), timeout=10):
            sys.exit(0)
    except OSError as exc:
        print(f"[probe] 第 {attempt + 1} 次：TCP 连不上 {host}:{port}：{exc}", file=sys.stderr)
        import time; time.sleep(5)
sys.exit(1)
PYPROBE
  then
    hard_fail "被测服务不可达：${TARGET}（约 3 分钟内 12 次 TCP 连接都失败）。若 precheck 是通过的，说明是集群网络还没就绪或 NetworkPolicy 没放行被测端口" \
      "ENDPOINT_UNREACHABLE" "" "true"
  fi
fi

# --- 逐组重置：上一组的任何业务字段都不得泄漏进下一组 ----------------------------
reset_group_vars() {
  INPUT_LEN=""; OUTPUT_LEN=""; DATA_NUM=""
  SLA_ITEMS=()
  METRICS_INFO_ITEMS=()
  START_C=""; MAX_C=""; MAX_PROBES=""; TOLERANCE=""; MAX_BISECT=""
  REQUEST_RATE=""; DATASET_TYPE=""; PREFIX_NUM=""; REPEAT_RATE=""; SEED=""; DP=""
  DATASET=""; DATASET_PATH=""
  WORK_PATH=""; AISBENCH_CMD=""; AISBENCH_EXTRA=""; POINT_TIMEOUT=""; PREFIX_WARMUP=""
  NO_STREAM="false"
}

# 每组元数据：写 sla_out/g<组>/group.json（供 result.json 聚合与 report.py 读取）
write_group_meta() {
  local g="$1"
  AG_GROUP="${g}" AG_OUT="${OUT}" \
  AG_RC="${GROUP_RC}" AG_STATUS="${GROUP_STATUS}" AG_CODE="${GROUP_CODE}" \
  AG_REASON="${GROUP_REASON}" AG_RETRYABLE="${GROUP_RETRYABLE}" \
  AG_EXIT_CODE="${GROUP_EXIT_CODE}" AG_DURATION_MS="${GROUP_DURATION_MS}" \
  AG_SUMMARY="${GROUP_SUMMARY_REL}" AG_SUMMARY_VALID="${GROUP_SUMMARY_VALID}" \
  AG_SUMMARY_PROBLEM="${GROUP_SUMMARY_PROBLEM}" AG_TOOL_VERSION="${GROUP_TOOL_VERSION}" \
  AG_EFFECTIVE_WORK_PATH="${GROUP_WORK_PATH}" \
  python3 - <<'PYGROUP'
import json
import os

out = os.environ["AG_OUT"]
group = int(os.environ["AG_GROUP"])

def text(name):
    return (os.environ.get(name) or "").strip()

def int_or_none(name):
    raw = text(name)
    if raw == "":
        return None
    try:
        return int(raw)
    except ValueError:
        return None

raw_path = os.path.join(out, "raw", "groups", "g%d.json" % group)
try:
    with open(raw_path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
except (OSError, ValueError):
    raw = {}
payload = {
    "group": group,
    "line": raw.get("line"),
    "params": raw.get("params") or {},
    "rc": int_or_none("AG_RC"),
    "status": text("AG_STATUS") or "failed",
    "code": text("AG_CODE"),
    "reason": os.environ.get("AG_REASON") or "",
    "retryable": text("AG_RETRYABLE") == "true",
    "exit_code": int_or_none("AG_EXIT_CODE"),
    "duration_ms": int_or_none("AG_DURATION_MS") or 0,
    "summary": text("AG_SUMMARY"),
    "summary_valid": text("AG_SUMMARY_VALID") == "true",
    "summary_problem": os.environ.get("AG_SUMMARY_PROBLEM") or "",
    "tool_version": text("AG_TOOL_VERSION"),
    "effective_work_path": os.environ.get("AG_EFFECTIVE_WORK_PATH") or "",
}
path = os.path.join(out, "sla_out", "g%d" % group, "group.json")
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, ensure_ascii=False, indent=2)
    handle.write("\n")
os.replace(tmp, path)
PYGROUP
}

finish_group() {
  local g="$1"
  local now_ms
  now_ms="$(python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || echo 0)"
  if [ "${GROUP_START_MS:-0}" -gt 0 ] 2>/dev/null && [ "${now_ms:-0}" -gt 0 ] 2>/dev/null; then
    GROUP_DURATION_MS=$(( now_ms - GROUP_START_MS ))
  else
    GROUP_DURATION_MS=0
  fi
  [ "${GROUP_DURATION_MS}" -ge 0 ] || GROUP_DURATION_MS=0
  GROUP_STATUSES+=("${GROUP_STATUS}")
  GROUP_CODES+=("${GROUP_CODE}")
  GROUP_REASONS+=("${GROUP_REASON}")
  GROUP_RETRYABLES+=("${GROUP_RETRYABLE}")
  GROUP_RCS+=("${GROUP_RC}")
  GROUP_TOOL_VERSIONS+=("${GROUP_TOOL_VERSION}")
  if ! write_group_meta "${g}"; then
    log "警告：无法写 ${SLA_OUT}/g${g}/group.json"
  fi
  CURRENT_GROUP_WORK_PATH=""
}

GROUP_STATUSES=()
GROUP_CODES=()
GROUP_REASONS=()
GROUP_RETRYABLES=()
GROUP_RCS=()
GROUP_TOOL_VERSIONS=()
FINAL_RC=""

# --- 逐组执行：每组独立一次 sla_search，产物写 sla_out/g<组>/ --------------------
for ((G=1; G<=GROUP_COUNT; G++)); do
  reset_group_vars
  GROUP_START_MS="$(python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || echo 0)"
  GROUP_SLA_OUT="${SLA_OUT}/g${G}"
  GROUP_SUMMARY_REL="sla_out/g${G}/sla_summary.json"
  GROUP_SUMMARY_PROBLEM=""
  GROUP_SUMMARY_VALID="false"
  GROUP_TOOL_VERSION=""
  GROUP_RC=""
  GROUP_STATUS="failed"
  GROUP_CODE="RUNNER_NONZERO_EXIT"
  GROUP_REASON="未执行"
  GROUP_RETRYABLE="false"
  GROUP_EXIT_CODE=1
  GROUP_DURATION_MS=0
  GROUP_WORK_PATH=""
  [ -d "${GROUP_SLA_OUT}" ] || mkdir -p "${GROUP_SLA_OUT}" 2>/dev/null \
    || hard_fail "无法创建组产物目录 ${GROUP_SLA_OUT}（产物必须落在 /workspace/output 下）"

  parse_params_file "${GROUP_DIR}/params-g${G}.jsonl"

  log "实验组 g=${G}/${GROUP_COUNT}：sla=$(printf '%s ' ${SLA_ITEMS[@]+"${SLA_ITEMS[@]}"})work_path=${WORK_PATH}（工具实际使用 ${WORK_PATH%/}/argus-g${G}）"

  # --- 用户显式 work_path 的存在 + 可写预检（组级失败，不中止其他组）-----------
  if [ ! -d "${WORK_PATH}" ]; then
    if mkdir -p "${WORK_PATH}" 2>/dev/null; then
      log "g=${G} work_path 不存在，已创建：${WORK_PATH}"
    fi
  fi
  if [ ! -d "${WORK_PATH}" ]; then
    GROUP_REASON="work_path 不可写：${WORK_PATH}（目录不存在且无法创建）。容器内请用 /tmp 下的路径，例如 /tmp/aisbench-ws —— 平台 Job 的根文件系统只读，/benchmark 之类不可写"
    GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1
    log "g=${G} 失败：${GROUP_REASON}"
    finish_group "${G}"
    continue
  fi
  if ! { : > "${WORK_PATH}/.argus-write-probe" 2>/dev/null; }; then
    GROUP_REASON="work_path 不可写：${WORK_PATH}（目录存在但不可写）。容器内请用 /tmp 下的路径，例如 /tmp/aisbench-ws"
    GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1
    log "g=${G} 失败：${GROUP_REASON}"
    finish_group "${G}"
    continue
  fi
  rm -f "${WORK_PATH}/.argus-write-probe" 2>/dev/null || true

  # --- 每组派生独立 work_path：<work_path>/argus-g<组> ---------------------------
  # 工具会在 work_path 下写临时模型配置、把数据集挂到 ais_bench/datasets/gsm8k；
  # 多组即使写同一个 work_path，也各用各的影子源码根，临时文件/挂载互不覆盖。
  GROUP_WORK_PATH="${WORK_PATH%/}/argus-g${G}"
  if [ ! -d "${GROUP_WORK_PATH}" ]; then
    mkdir -p "${GROUP_WORK_PATH}" 2>/dev/null || true
  fi
  if [ ! -d "${GROUP_WORK_PATH}" ]; then
    GROUP_REASON="g=${G} 的独立工作目录不可创建：${GROUP_WORK_PATH}（work_path 下的 argus-g${G} 子目录）"
    GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1
    log "g=${G} 失败：${GROUP_REASON}"
    finish_group "${G}"
    continue
  fi
  if ! { : > "${GROUP_WORK_PATH}/.argus-write-probe" 2>/dev/null; }; then
    GROUP_REASON="g=${G} 的独立工作目录不可写：${GROUP_WORK_PATH}（work_path 下的 argus-g${G} 子目录）"
    GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1
    log "g=${G} 失败：${GROUP_REASON}"
    finish_group "${G}"
    continue
  fi
  rm -f "${GROUP_WORK_PATH}/.argus-write-probe" 2>/dev/null || true

  # ais_bench 侧接线：数据集缓存与模型配置都指向本组自己的影子源码根。
  export AIS_BENCH_DATASETS_CACHE="${GROUP_WORK_PATH}"
  export STUB_WORK_DIR="${GROUP_WORK_PATH}"
  export PYTHONUNBUFFERED=1
  CURRENT_GROUP_WORK_PATH="${GROUP_WORK_PATH}"

  # --- 组装工具命令（逐项 argv，不经过 shell，§5.3）-----------------------------
  CMD=(python3 "${TOOL_SLA}" search)
  add_opt() { [ -n "$2" ] && CMD+=("$1" "$2"); return 0; }

  add_opt --target      "${TARGET}"
  add_opt --model       "${MODEL_NAME}"
  add_opt --model-path  "${MODEL_PATH}"
  # 未传的数值参数不进 argv，由工具用自己的默认值（与 runner.yaml 的 default 一致）
  add_opt --input-len   "${INPUT_LEN}"
  add_opt --output-len  "${OUTPUT_LEN}"
  add_opt --data-num    "${DATA_NUM}"
  add_opt --start       "${START_C}"
  add_opt --max         "${MAX_C}"
  add_opt --max-probes  "${MAX_PROBES}"
  add_opt --tolerance   "${TOLERANCE}"
  add_opt --max-bisect  "${MAX_BISECT}"
  add_opt --request-rate "${REQUEST_RATE}"
  add_opt --dataset-type "${DATASET_TYPE}"
  add_opt --prefix-num  "${PREFIX_NUM}"
  add_opt --repeat-rate "${REPEAT_RATE}"
  add_opt --seed        "${SEED}"
  add_opt --dp          "${DP}"
  add_opt --dataset     "${DATASET}"
  add_opt --dataset-path "${DATASET_PATH}"
  add_opt --work-path   "${GROUP_WORK_PATH}"
  add_opt --aisbench-cmd "${AISBENCH_CMD}"
  # 用户自己给的 --aisbench-extra-args 保留，再补本组影子源码根的 --config-dir。
  AISBENCH_EXTRA_GROUP="${AISBENCH_EXTRA}"
  if [ "${GROUP_WORK_PATH}" != "/benchmark" ]; then
    AISBENCH_EXTRA_GROUP="${AISBENCH_EXTRA_GROUP:+${AISBENCH_EXTRA_GROUP} }--config-dir ${GROUP_WORK_PATH}/ais_bench/benchmark/configs"
  fi
  add_opt --aisbench-extra-args "${AISBENCH_EXTRA_GROUP}"
  add_opt --point-timeout "${POINT_TIMEOUT}"
  add_opt --prefix-warmup "${PREFIX_WARMUP}"
  # metrics_info：完整 URL 列表（PD 分离时各 P 节点的 metrics 端口/路径可能不同）。
  METRICS_JSON="$(printf '%s\n' ${METRICS_INFO_ITEMS[@]+"${METRICS_INFO_ITEMS[@]}"} | json_array)"
  if [ "${METRICS_JSON}" != "[]" ]; then
    CMD+=(--metrics-info "${METRICS_JSON}")
    log "g=${G} metrics 端点（metrics_info，${#METRICS_INFO_ITEMS[@]} 个）：${METRICS_INFO_ITEMS[*]}"
  else
    log "g=${G} metrics 端点：未指定 → 用被测服务的 host:port（PD 分离时请填 metrics_info）"
  fi
  for item in ${SLA_ITEMS[@]+"${SLA_ITEMS[@]}"}; do CMD+=(--sla "${item}"); done
  if [ "${NO_STREAM}" = "true" ]; then CMD+=(--no-stream); fi
  if [ -n "${DATASET}" ]; then
    CMD+=(--no-seed-per-point)
    log "g=${G} 给了 dataset：按复用同一份数据集运行（关闭每点换 seed，避免现生成）"
  fi
  CMD+=(--output-dir "${GROUP_SLA_OUT}" --no-color --no-banner)

  # 凭据只走环境变量（§12.4）：不拼进 argv、不落日志、不写临时配置。
  mask_argv() {
    local out="" prev="" arg
    for arg in "$@"; do
      if [ "${prev}" = "--api-key" ]; then
        out+="*** "
      else
        out+="$(printf '%q ' "${arg}")"
      fi
      prev="${arg}"
    done
    printf '%s' "${out}"
  }

  printf '[%s] g=%d 命令：%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${G}" "$(mask_argv "${CMD[@]}")" >> "${LOG}"
  if [ -n "${ENDPOINT_API_KEY:-}" ]; then
    log "g=${G} 已通过环境变量注入 ENDPOINT_API_KEY（不进 argv、不落日志、不写临时配置）"
  fi
  log "SLA 约束：$(printf '%s ' ${SLA_ITEMS[@]+"${SLA_ITEMS[@]}"})| 并发 ${START_C:-1}→${MAX_C:-256} 预算 ${MAX_PROBES:-20} 点"

  # --- 执行：stdout/stderr 同时落盘（tee），退出码取工具自己的 -------------------
  "${CMD[@]}" 2>&1 | tee -a "${LOG}"
  GROUP_RC="${PIPESTATUS[0]}"

  # issue #284：工具 exit=2/3 可能来自「执行异常 / 指标无数据」而不是 SLA 阈值不满足。
  # 读摘要里的 status/note，避免把前者误导成「阈值与能力矛盾，请放宽 SLA」。
  SUMMARY_STATUS=""
  SUMMARY_NOTE=""
  if [ -s "${GROUP_SLA_OUT}/sla_summary.json" ]; then
    SUMMARY_JSON="$(python3 - "${GROUP_SLA_OUT}/sla_summary.json" <<'PYMETA'
import json
import sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
    clean = lambda value: " ".join(str(value or "").split())
    print(json.dumps({"status": clean(data.get("status")), "note": clean(data.get("note"))}, ensure_ascii=False))
except Exception:
    print("{}")
PYMETA
)"
    SUMMARY_STATUS="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("status",""))' "${SUMMARY_JSON}" 2>/dev/null || true)"
    SUMMARY_NOTE="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("note",""))' "${SUMMARY_JSON}" 2>/dev/null || true)"
  fi

  case "${GROUP_RC}" in
    0) GROUP_STATUS="succeeded"; GROUP_CODE=""; GROUP_EXIT_CODE=0; GROUP_RETRYABLE="false"
       GROUP_REASON="工具退出码 0：已得到 SLA 搜索结论" ;;
    2) GROUP_STATUS="failed"; GROUP_EXIT_CODE=1; GROUP_RETRYABLE="false"
       if [ "${SUMMARY_STATUS}" = "preflight_unevaluable" ]; then
         GROUP_CODE="RUNNER_NONZERO_EXIT"
         GROUP_REASON="预检未得到可判定结果：${SUMMARY_NOTE:-进程异常退出或指标无数据}（点日志见 sla_out/g${G}/points/c1/full.log；请先排查执行/服务/指标，不要据此放宽 SLA）"
       else
         GROUP_CODE="SLA_PRECHECK_FAILED"
         GROUP_REASON="工具退出码 2：预检（并发=1）不满足 SLA，阈值与服务实际能力矛盾"
       fi ;;
    3) GROUP_STATUS="failed"; GROUP_EXIT_CODE=1; GROUP_RETRYABLE="false"
       if [ "${SUMMARY_STATUS}" = "unevaluable" ]; then
         GROUP_CODE="RUNNER_NONZERO_EXIT"
         GROUP_REASON="没有可判定的并发点：${SUMMARY_NOTE:-进程异常退出或指标无数据}（点日志见 sla_out/g${G}/points/；请先排查执行/服务/指标，不要据此放宽 SLA）"
       else
         GROUP_CODE="SLA_NO_FEASIBLE_CONCURRENCY"
         GROUP_REASON="工具退出码 3：没有任何并发点满足 SLA"
       fi ;;
    1) GROUP_STATUS="failed"; GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1; GROUP_RETRYABLE="false"
       GROUP_REASON="工具退出码 1：参数或执行错误（详见 sla_out/g${G}/run.log）" ;;
    *) GROUP_STATUS="failed"; GROUP_CODE="RUNNER_NONZERO_EXIT"; GROUP_EXIT_CODE=1; GROUP_RETRYABLE="false"
       GROUP_REASON="工具异常退出（exit=${GROUP_RC}，例如被信号终止、OOM 或解释器缺失）" ;;
  esac

  # 退出码 0 但摘要不可用 = 工具没跑通，不能算成功（§5.8 的"执行完成"要有结果）。
  GROUP_SUMMARY_PROBLEM="$(python3 - "${GROUP_SLA_OUT}/sla_summary.json" <<'PYCHECK'
import json
import sys

path = sys.argv[1]
try:
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
except FileNotFoundError:
    print("没有产出 sla_out/sla_summary.json（工具没跑到写摘要那一步）")
    raise SystemExit(0)
except (OSError, ValueError) as exc:
    print("sla_out/sla_summary.json 无法解析：%s" % exc)
    raise SystemExit(0)
if not isinstance(data, dict):
    print("sla_out/sla_summary.json 不是 JSON 对象")
    raise SystemExit(0)
points = data.get("points")
if not isinstance(points, list) or not points:
    print("sla_out/sla_summary.json 的 points 为空（没有任何探测点）")
    raise SystemExit(0)
for key in ("status", "max_ok_concurrency", "sla", "tool"):
    if key not in data:
        print("sla_out/sla_summary.json 缺少关键字段 %s" % key)
        raise SystemExit(0)
if str(data.get("status") or "") == "dry_run":
    print("工具只做了 dry-run，没有真实压测结果")
    raise SystemExit(0)
if not any(isinstance(p, dict) and p.get("concurrency") is not None for p in points):
    print("sla_out/sla_summary.json 的 points 里没有可用的并发点")
    raise SystemExit(0)
PYCHECK
)"
  if [ -z "${GROUP_SUMMARY_PROBLEM}" ]; then
    GROUP_SUMMARY_VALID="true"
  fi
  if [ "${GROUP_RC}" -eq 0 ] && [ -n "${GROUP_SUMMARY_PROBLEM}" ]; then
    # 工具退出码 0 但结果不可用：RESULT_INVALID 比 RUNNER_NONZERO_EXIT 更贴切。
    GROUP_STATUS="failed"; GROUP_CODE="RESULT_INVALID"; GROUP_EXIT_CODE=1; GROUP_RETRYABLE="false"
    GROUP_REASON="工具退出码 0 但 ${GROUP_SUMMARY_PROBLEM}（结果不完整，按失败处理）"
  fi

  GROUP_TOOL_VERSION="$(sed -n 's/.*"tool": "aisbench-sla \([^"]*\)".*/\1/p' "${GROUP_SLA_OUT}/sla_summary.json" 2>/dev/null | head -n1)"
  log "g=${G} 结论：status=${GROUP_STATUS} code=${GROUP_CODE:-<无>} rc=${GROUP_RC:-<无>} ${GROUP_REASON}"

  # 删除本组临时模型配置（不含凭据）；即使失败也清理，避免下一组/下游误读。
  GROUP_MODEL_CFG="${GROUP_WORK_PATH}/ais_bench/benchmark/configs/models/vllm_api/vllm_api_chat_temp.py"
  if [ -f "${GROUP_MODEL_CFG}" ]; then
    rm -f "${GROUP_MODEL_CFG}" 2>/dev/null && log "g=${G} 已删除临时模型配置（不含凭据）：${GROUP_MODEL_CFG}"
  fi
  finish_group "${G}"
done
FINAL_RC="${GROUP_RC}"

# --- 整体结论：至少一个成功的实验组（rc=0 且摘要有效）就 succeeded -----------------
SUCCESS_GROUPS=0
FAILED_GROUPS=0
for ((i=0; i<GROUP_COUNT; i++)); do
  if [ "${GROUP_STATUSES[$i]:-failed}" = "succeeded" ]; then
    SUCCESS_GROUPS=$(( SUCCESS_GROUPS + 1 ))
  else
    FAILED_GROUPS=$(( FAILED_GROUPS + 1 ))
  fi
done

AG_TOOL_VERSION=""
for ((i=0; i<GROUP_COUNT; i++)); do
  if [ -z "${AG_TOOL_VERSION}" ] && [ -n "${GROUP_TOOL_VERSIONS[$i]:-}" ]; then
    AG_TOOL_VERSION="${GROUP_TOOL_VERSIONS[$i]}"
  fi
done

if [ "${GROUP_COUNT}" -eq 1 ]; then
  STATUS="${GROUP_STATUSES[0]}"
  CODE="${GROUP_CODES[0]}"
  REASON="${GROUP_REASONS[0]}"
  RETRYABLE="${GROUP_RETRYABLES[0]}"
  FINAL_RC="${GROUP_RCS[0]}"
  if [ "${STATUS}" = "succeeded" ]; then EXIT_CODE=0; else EXIT_CODE=1; fi
elif [ "${GROUP_COUNT}" -eq 0 ]; then
  # 理论上走不到（空输入在开跑前已按必填校验 param_error）；保底。
  STATUS="failed"; CODE="VALIDATION_ERROR"; REASON="输入文件没有任何实验组（每行一个 JSON 对象）"
  RETRYABLE="false"; EXIT_CODE=2
else
  if [ "${SUCCESS_GROUPS}" -gt 0 ]; then
    STATUS="succeeded"; CODE=""; EXIT_CODE=0; RETRYABLE="false"
    REASON="共 ${GROUP_COUNT} 个实验组：成功 ${SUCCESS_GROUPS} 组，失败 ${FAILED_GROUPS} 组"
  else
    STATUS="failed"; EXIT_CODE=1; RETRYABLE="false"
    # 全部失败时的错误码优先级（从最能定位行动到 SLA 业务结论）：
    #   RUNNER_NONZERO_EXIT > RESULT_INVALID > SLA_PRECHECK_FAILED > SLA_NO_FEASIBLE_CONCURRENCY
    pick_code() {
      local wanted="$1" i
      for ((i=0; i<GROUP_COUNT; i++)); do
        if [ "${GROUP_CODES[$i]:-}" = "${wanted}" ]; then return 0; fi
      done
      return 1
    }
    if pick_code RUNNER_NONZERO_EXIT; then
      CODE="RUNNER_NONZERO_EXIT"
    elif pick_code RESULT_INVALID; then
      CODE="RESULT_INVALID"
    elif pick_code SLA_PRECHECK_FAILED; then
      CODE="SLA_PRECHECK_FAILED"
    elif pick_code SLA_NO_FEASIBLE_CONCURRENCY; then
      CODE="SLA_NO_FEASIBLE_CONCURRENCY"
    else
      CODE="${GROUP_CODES[0]:-RUNNER_NONZERO_EXIT}"
    fi
    PARTS=""
    for ((i=0; i<GROUP_COUNT; i++)); do
      if [ "${GROUP_STATUSES[$i]:-failed}" = "succeeded" ]; then continue; fi
      PARTS="${PARTS}g=$((i + 1)) ${GROUP_CODES[$i]:-RUNNER_NONZERO_EXIT}（rc=${GROUP_RCS[$i]:-—}）：${GROUP_REASONS[$i]:-}；"
    done
    REASON="全部 ${GROUP_COUNT} 个实验组失败：${PARTS}"
  fi
fi

log "结论：status=${STATUS} code=${CODE:-<无>} 成功组=${SUCCESS_GROUPS}/${GROUP_COUNT} ${REASON}"

# --- 观察面：result.html（多组对比报告）+ result.csv（带 group 列）---------------
# 失败只告警不终止——报告是观察面，不能影响 result.json 的产出与退出码。
AG_STATUS="${STATUS}" AG_CODE="${CODE}" AG_REASON="${REASON}" \
AG_DURATION_MS="$(( $(date +%s) - START_EPOCH ))" \
AG_RUNNER_VERSION="${VERSION}" AG_TASK_ID="${TASK_ID}" AG_ATTEMPT="${ATTEMPT_NO}" \
AG_RUNNER_SEQ="${RUNNER_SEQ}" \
python3 "${REPORT_PY}" --groups-root "${SLA_OUT}" --out "${OUT}" \
  && log "已生成 result.html 与 result.csv" \
  || log "警告：result.html / result.csv 生成失败（不影响 result.json 与退出码）"

if ! AG_STATUS="${STATUS}" AG_CODE="${CODE}" AG_REASON="${REASON}" \
     AG_RETRYABLE="${RETRYABLE}" AG_RC="${FINAL_RC}" AG_EXTRA_NOTE="" \
     AG_TOOL_VERSION="${AG_TOOL_VERSION:-}" write_result; then
  log "result.json 写入失败（本 Runner 的产物即 result.json，三选一 D-74），按参数错误退出"
  printf '{"schema_version":"2.0","task_id":"%s","attempt_no":%s,"runner_seq":%s,"runner":{"name":"aisbench-sla","version":"%s","image_ref":"%s"},"status":"failed","started_at":"%s","finished_at":"%s","metrics":[],"error":{"code":"RUNNER_NONZERO_EXIT","message":"result.json 写入失败","detail":{},"retryable":false},"artifacts":[]}\n' \
    "${TASK_ID}" "$(num_or "${ATTEMPT_NO}" 1)" "$(num_or "${RUNNER_SEQ}" 1)" "${VERSION}" "${IMAGE_REF}" "${STARTED}" \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${RESULT}" 2>/dev/null || true
  exit 2
fi

log "产物：result.json / result.html / result.csv + ${SLA_OUT}/g<组>/（group.json / sla_summary.json / sla_points.csv / run.log / aisbench_all.log / points/**）"
exit "${EXIT_CODE}"

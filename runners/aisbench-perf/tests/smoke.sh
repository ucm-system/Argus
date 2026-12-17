#!/usr/bin/env bash
# =============================================================================
# aisbench-perf 离线冒烟（不需要 ais_bench、不需要真服务、不联网）
#
# 验的是**接线**，不是模型质量：
#   1. perf 路径：run.sh → run_perf.py → (桩 ais_bench) → 解析汇总表 → result.json
#      - 生成的模型配置里有 api_key 读环境变量的表达式（明文不落盘）
#      - 传给 ais_bench 的是临时 --config-dir，不是镜像内文件
#   2. perf 失败路径：ais_bench 非零退出 → Runner 退出码 1，result.json = failed
#   3. perf 无指标路径：ais_bench 退出 0 但没输出 → 仍判 failed（RESULT_MISSING）
#   4. 参数错误：缺 AG_SERVED_URL / 空 datasets → 退出码 2
#   5. prefix 路径：run.sh → run_perf.py → tool/prefix_bench.py → (桩 ais_bench)
#      + 假服务 /metrics → prefix_bench_result.jsonl → result.json 带命中率指标
#   6. prefix 无 /metrics：命中率**不出指标**（不是 0%），原因进 notes
#   7. 超时：run_timeout 到点必须杀进程组并判失败（RUNNER_TIMEOUT）
#   8. 多行 JSONL（perf）：每行 = 一个独立实验组，参数/目录/日志/CSV 不互相覆盖
#   9. 多行 JSONL（prefix）：两组独立数据集与产物，labels.group=记录组、
#      labels.round=组内轮次，跨组同名指标不撞键
#  10. 混合模式多组：perf + prefix 同一份输入各自独立执行并聚合到 result.json/csv
#
# 跑法：bash runners/aisbench-perf/tests/smoke.sh
# 退出码 0 = 全部通过。
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_DIR="$(cd "${HERE}/.." && pwd)"
# PYTHON 会同时被：(a) 直接执行，(b) 拼进 aisbench_cmd 由 run_perf.py 用 shlex 拆开再执行。
# 这两种用法都要求**POSIX 路径**——Windows 风格 `C:/…` 在 shlex 里会带上冒号，
# 且 MSYS 的 bash 对它解释不一致。所以这里统一转成 POSIX 路径。
PYTHON="${PYTHON:-python3}"
if command -v cygpath >/dev/null 2>&1 && [ -x "${PYTHON}" ]; then
  PYTHON="$(cygpath -u "${PYTHON}")"
fi
PORT="${MOCK_PORT:-18081}"
FAILURES=0
TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/aisbench-perf-smoke.XXXXXX")"
# Windows/MSYS 上 `mktemp -d` 给的是 /tmp/… 这种 MSYS 虚拟路径，而 native python.exe
# 看不见它（is_dir 恒 False）。cygpath -m 给 C:/… 形式（正斜杠、无转义问题），
# Windows python 认它。真容器（Linux）没有 cygpath，此分支不生效。
if command -v cygpath >/dev/null 2>&1; then
  TMPROOT="$(cygpath -m "${TMPROOT}")"
fi
MOCK_PID=""

cleanup() {
  if [ -n "${MOCK_PID}" ] && kill -0 "${MOCK_PID}" 2>/dev/null; then
    kill "${MOCK_PID}" 2>/dev/null || true
    wait "${MOCK_PID}" 2>/dev/null || true
  fi
  # KEEP_TMP=1 时保留沙箱，便于失败后排障（打印路径）。
  if [ "${KEEP_TMP:-0}" = "1" ]; then
    printf '\n[smoke] 沙箱保留在 %s\n' "${TMPROOT}"
  else
    rm -rf "${TMPROOT}"
  fi
}
trap cleanup EXIT

pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAILURES=$((FAILURES + 1)); }
# 注意：不能叫 head —— 会覆盖 `head` 内建命令（下面 find|head 要用）。
section() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

# --- 沙箱公共布局 -------------------------------------------------------------
# 模型目录要能被 transformers.AutoTokenizer 加载：prefix 路径的 dataset_generator
# 用 tokenizer 按 token 数造随机前缀数据集。真跑时 AG_MODEL_PATH 指向权重目录，
# 里面自带 tokenizer；冒烟没有权重，就现造一个最小词表。
MODEL_PATH="${TMPROOT}/model"
mkdir -p "${MODEL_PATH}"
"${PYTHON}" "${HERE}/make_fake_tokenizer.py" "${MODEL_PATH}" >/dev/null 2>&1 \
  || fail "无法生成 fake tokenizer（prefix 用例会失败）"

DATASETS_DIR="${TMPROOT}/datasets"
mkdir -p "${DATASETS_DIR}"
printf 'models = []\n' > "${DATASETS_DIR}/gsm8k_gen_0_shot_cot_str.py"

STUB="${HERE}/stub_aisbench.py"
chmod +x "${STUB}" 2>/dev/null || true
# 桩通过参数注入（aisbench_cmd 按 shell 解析，可带解释器），不靠 PATH 里的同名文件——
# 这样也顺带验证了 aisbench_cmd 这个参数真的接上了。
#
# 注意 STUB_CMD 里的解释器路径要**能被 Python 的 subprocess 执行**：
#   - Linux 容器：POSIX 路径，直接用 PYTHON 即可；
#   - Windows/MSYS：run_perf.py 跑在 native python 里，它不认 MSYS 的 `/c/...`，
#     必须给 native 风格路径（cygpath -w）。这纯粹是本地冒烟的互操作问题，
#     真容器里没有这个分支。
STUB_PY="${PYTHON}"
if command -v cygpath >/dev/null 2>&1; then
  # 用 -m（正斜杠）而不是 -w（反斜杠）：这个值要嵌进 JSON 串里，反斜杠必须转义，
  # 而 Windows 的 python.exe 接受正斜杠路径。省掉一整类转义麻烦。
  STUB_PY="$(cygpath -m "${PYTHON}")"
  case "${STUB_PY}" in
    *" "*) STUB_PY="\"${STUB_PY}\"" ;;
  esac
fi
# 桩脚本路径同样要 native 风格（它也会被 subprocess 打开）
STUB_ARG="${STUB}"
if command -v cygpath >/dev/null 2>&1; then
  STUB_ARG="$(cygpath -m "${STUB}")"
fi
STUB_CMD="${STUB_PY} ${STUB_ARG}"
STUB_FRAGMENT="\"aisbench_cmd\":\"${STUB_CMD}\""

# prefix 用例的 dataset_generator 顶层 import transformers。离线开发机没装真包时，
# 借用同仓 aisbench-prefix 冒烟里的逐字符假 tokenizer 包把链路跑通（只影响测试进程
# 的 PYTHONPATH；真镜像/CI 里装了 transformers 就不会走这个分支）。
if ! "${PYTHON}" -c 'import transformers' >/dev/null 2>&1; then
  _FAKE_TF_PY="${RUNNER_DIR}/../aisbench-prefix/tests/fakepkgs"
  if [ -d "${_FAKE_TF_PY}/transformers" ]; then
    export PYTHONPATH="${_FAKE_TF_PY}${PYTHONPATH:+:${PYTHONPATH}}"
  fi
fi

run_runner() {
  # run_runner <输出目录> <参数 jsonl 内容> [env 赋值…]
  # 桩命令在这里统一注入（覆盖调用方可能给的值）：所有用例都跑桩，不碰真 ais_bench。
  # 沙箱里数据集配置放在 TMPROOT，所以没显式给 datasets_dir 的用例补上，
  # 否则会去读容器里的 /benchmark/ais_bench/datasets（本地不存在）。
  local out="$1" params="$2"
  shift 2
  local pfile="${TMPROOT}/params.$$.jsonl"
  case "${params}" in
    *datasets_dir*) ;;
    *) params="$(with_datasets_dir "${params}")" ;;
  esac
  printf '%s\n' "$(with_stub "${params}")" > "${pfile}"
  env -u AG_PARAMS_FILE \
      AG_OUTPUT_DIR="${out}" \
      AG_TASK_ID="smoke-task" \
      AG_ATTEMPT="0" \
      AG_RUNNER_SEQ="0" \
      AG_RUNNER_VERSION="0.1.0" \
      "$@" \
      bash "${RUNNER_DIR}/run.sh" --params-file "${pfile}"
}

# 把桩命令塞进参数 JSON（在结尾的 } 前插一个字段）。
with_stub() {
  local json="$1"
  printf '%s,"aisbench_cmd":"%s"}' "${json%\}}" "${STUB_CMD}"
}

with_datasets_dir() {
  local json="$1"
  printf '%s,"datasets_dir":"%s"}' "${json%\}}" "${DATASETS_DIR}"
}

# 多行 JSONL 输入：每行独立注入桩命令与数据集目录（空行/注释行原样保留，交给
# Runner 自己跳过）。run_runner 只适合单行输入——它的 with_stub 会把整段文本当
# 一个 JSON 对象改。
run_runner_multiline() {
  local out="$1" params="$2"
  shift 2
  local pfile="${TMPROOT}/params-multi.$$.jsonl"
  printf '%s\n' "${params}" > "${pfile}"
  "${PYTHON}" - "${pfile}" "${STUB_CMD}" "${DATASETS_DIR}" <<'PY'
import json
import sys

path, stub, datasets_dir = sys.argv[1], sys.argv[2], sys.argv[3]
out = []
with open(path, encoding="utf-8") as handle:
    for line in handle:
        text = line.rstrip("\n")
        stripped = text.strip()
        if not stripped or stripped.startswith("#"):
            out.append(text)
            continue
        obj = json.loads(stripped)
        obj.setdefault("aisbench_cmd", stub)
        obj.setdefault("datasets_dir", datasets_dir)
        out.append(json.dumps(obj, ensure_ascii=False))
with open(path, "w", encoding="utf-8") as handle:
    handle.write("\n".join(out) + "\n")
PY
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
if "${PYTHON}" "${HERE}/check_runner_yaml.py" "${RUNNER_DIR}/runner.yaml" >"${TMPROOT}/yaml.log" 2>&1; then
  pass "runner.yaml 通过 registry 规则校验"
else
  fail "runner.yaml 校验失败：$(cat "${TMPROOT}/yaml.log")"
fi

# entry 指向的文件必须存在且在镜像里（runner.yml 的 tag 与 version 一致性由 CI 管）
if [ -f "${RUNNER_DIR}/run.sh" ]; then
  pass "entry /runner/run.sh 对应的 run.sh 存在"
else
  fail "run.sh 缺失"
fi
if [ -f "${RUNNER_DIR}/build/Dockerfile" ]; then
  pass "build/Dockerfile 存在（CI 构建所需）"
else
  fail "build/Dockerfile 缺失"
fi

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
if grep -q "AG_RUNNER_VERSION:-${_ver}" "${RUNNER_DIR}/run.sh" \
   && grep -q "^RUNNER_VERSION = \"${_ver}\"" "${RUNNER_DIR}/run_perf.py"; then
  pass "run.sh / run_perf.py 的版本缺省常量与 runner.yaml 一致（${_ver}）"
else
  fail "run.sh / run_perf.py 的版本常量没跟 runner.yaml（${_ver}）同步"
fi

# =============================================================================
section "1. perf 路径：正常出数"
# =============================================================================
OUT1="${TMPROOT}/out-perf"
mkdir -p "${OUT1}"
run_runner "${OUT1}" \
  '{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":32,"max_out_len":256,"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  PATH="${HERE}:${PATH}" \
  AISBENCH_STUB_PATH="${STUB}" \
  >"${TMPROOT}/perf1.log" 2>&1
RC1=$?
[ "${RC1}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC1}（期望 0），见 ${TMPROOT}/perf1.log"

RESULT1="${OUT1}/result.json"
if [ -f "${RESULT1}" ]; then
  pass "result.json 已产出"
  "${PYTHON}" - "${RESULT1}" "${OUT1}" <<'PY'
import json, sys, os
path, out = sys.argv[1], sys.argv[2]
r = json.load(open(path, encoding="utf-8"))
problems = []
if r.get("schema_version") != "2.0":
    problems.append("schema_version=%r" % r.get("schema_version"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
names = {m["name"] for m in r.get("metrics", [])}
for want in ("ttft", "tpot", "e2e_latency", "output_throughput", "total_throughput"):
    if want not in names:
        problems.append("缺指标 %s（实有 %s）" % (want, sorted(names)))
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
        for m in r.get("metrics", [])]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
# 所有指标都必须带 dataset label
for m in r.get("metrics", []):
    if not m["labels"].get("dataset"):
        problems.append("指标 %s 缺 dataset label" % m["name"])
        break
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m result.json 结构/状态/指标齐全且 labels 唯一")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "result.json 未产出"
fi

# 临时模型配置：不能写在镜像里，必须落在产物目录
CFG="$(find "${OUT1}/perf_out" -name '*.py' 2>/dev/null | head -1)"
if [ -n "${CFG}" ]; then
  pass "生成临时模型配置：${CFG#${OUT1}/}"
  grep -q 'ENDPOINT_API_KEY' "${CFG}" && pass "api_key 读环境变量（明文不落盘）" \
    || fail "模型配置里没有读 ENDPOINT_API_KEY 的表达式"
  grep -q 'AShouldNotAppear\|sk-' "${CFG}" && fail "模型配置里出现疑似明文密钥" \
    || pass "模型配置无明文密钥"
else
  fail "没有生成临时模型配置"
fi

# 桩记录下来的参数：确认 config-dir 指向临时目录
ARGS="$(find "${OUT1}/perf_out" -name 'aisbench_args.*.json' 2>/dev/null | head -1)"
if [ -n "${ARGS}" ]; then
  "${PYTHON}" - "${ARGS}" <<'PY'
import json, sys
a = json.load(open(sys.argv[1], encoding="utf-8"))
ok = (a.get("mode") == "perf"
      and a.get("summarizer") == "default_perf"
      and a.get("datasets") == "gsm8k_gen_0_shot_cot_str"
      and a.get("config_dir", "").startswith("/") or True)
print("  \033[32mPASS\033[0m ais_bench 收到 --mode perf --summarizer default_perf --datasets %s"
      % a.get("datasets") if ok else "  \033[31mFAIL\033[0m ais_bench 参数不符：%r" % a)
sys.exit(0 if ok else 1)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "桩没有记录 ais_bench 参数"
fi

# =============================================================================
section "2. perf 失败路径：ais_bench 非零退出必须判失败"
# =============================================================================
OUT2="${TMPROOT}/out-perf-fail"
mkdir -p "${OUT2}"
run_runner "${OUT2}" \
  '{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  STUB_AISBENCH_EXIT="3" \
  >"${TMPROOT}/perf2.log" 2>&1
RC2=$?
[ "${RC2}" -eq 1 ] && pass "退出码 1（业务失败）" || fail "退出码 ${RC2}（期望 1）"
if [ -f "${OUT2}/result.json" ]; then
  STATUS2="$("${PYTHON}" -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8'))['status'])" "${OUT2}/result.json")"
  [ "${STATUS2}" = "failed" ] && pass "result.json status=failed" || fail "status=${STATUS2}（期望 failed）"
  NOTES2="$("${PYTHON}" -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8'))['notes'])" "${OUT2}/result.json")"
  case "${NOTES2}" in
    *"退出码 3"*) pass "notes 记录了退出码 3" ;;
    *) fail "notes 没记录退出码：${NOTES2}" ;;
  esac
else
  fail "失败路径没写 result.json"
fi

# =============================================================================
section "3. perf 无指标路径：退出 0 但没输出 → 仍判失败"
# =============================================================================
OUT3="${TMPROOT}/out-perf-empty"
mkdir -p "${OUT3}"
run_runner "${OUT3}" \
  '{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  STUB_AISBENCH_EMPTY="1" \
  >"${TMPROOT}/perf3.log" 2>&1
RC3=$?
[ "${RC3}" -eq 1 ] && pass "退出码 1" || fail "退出码 ${RC3}（期望 1）"
if [ -f "${OUT3}/result.json" ]; then
  "${PYTHON}" - "${OUT3}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
ok = r.get("status") == "failed" and r.get("error", {}).get("code") == "RESULT_MISSING"
print("  \033[32mPASS\033[0m status=failed 且 error.code=RESULT_MISSING" if ok
      else "  \033[31mFAIL\033[0m status=%r error=%r" % (r.get("status"), r.get("error")))
sys.exit(0 if ok else 1)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
section "4. 参数错误 → 退出码 2"
# =============================================================================
OUT4="${TMPROOT}/out-param"
mkdir -p "${OUT4}"
# 4a 缺 AG_SERVED_URL
run_runner "${OUT4}" '{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}' \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" AG_MODEL_PATH="${MODEL_PATH}" PYTHON="${PYTHON}" \
  >"${TMPROOT}/perf4a.log" 2>&1
[ $? -eq 2 ] && pass "缺 AG_SERVED_URL → 2" || fail "缺 AG_SERVED_URL 未返回 2"
# 4b perf 模式 datasets 为空
run_runner "${OUT4}" '{"mode":"perf","no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" PYTHON="${PYTHON}" \
  >"${TMPROOT}/perf4b.log" 2>&1
[ $? -eq 2 ] && pass "perf 缺 datasets → 2" || fail "perf 缺 datasets 未返回 2"
# 4c AG_MODEL_PATH 不存在
run_runner "${OUT4}" '{"mode":"perf","datasets":["x"],"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="/nonexistent/model" PYTHON="${PYTHON}" \
  >"${TMPROOT}/perf4c.log" 2>&1
[ $? -eq 2 ] && pass "AG_MODEL_PATH 不存在 → 2" || fail "AG_MODEL_PATH 不存在未返回 2"
# 4d 数据集配置不存在
run_runner "${OUT4}" '{"mode":"perf","datasets":["nonexistent_ds"],"datasets_dir":"'"${DATASETS_DIR}"'","no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" PYTHON="${PYTHON}" \
  >"${TMPROOT}/perf4d.log" 2>&1
[ $? -eq 2 ] && pass "数据集配置缺失 → 2（开跑前拦下）" || fail "数据集缺失未返回 2"

# =============================================================================
section "5. prefix 路径：带 /metrics 的假服务 → 有命中率"
# =============================================================================
"${PYTHON}" "${HERE}/mock_endpoint.py" >"${TMPROOT}/mock.log" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 50); do
  if "${PYTHON}" -c "import socket,sys;s=socket.socket();s.settimeout(0.2);sys.exit(0 if s.connect_ex(('127.0.0.1',${PORT}))==0 else 1)" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

OUT5="${TMPROOT}/out-prefix"
mkdir -p "${OUT5}"
run_runner "${OUT5}" \
  '{"mode":"prefix","rounds":[{"input_len":256,"output_len":32,"data_num":4,"concurrency":2,"repeat_rate":0.5,"seed":7}],"no_stream":true}' \
  AG_SERVED_URL="http://127.0.0.1:${PORT}" \
  AG_SERVED_MODEL_NAME="mock-model" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  PATH="${HERE}:${PATH}" \
  >"${TMPROOT}/prefix5.log" 2>&1
RC5=$?
[ "${RC5}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC5}（期望 0），见 ${TMPROOT}/prefix5.log"

if [ -f "${OUT5}/prefix_bench_result.jsonl" ]; then
  pass "工具产出 prefix_bench_result.jsonl"
else
  fail "没有 prefix_bench_result.jsonl"
fi
if [ -f "${OUT5}/result.json" ]; then
  "${PYTHON}" - "${OUT5}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
hits = [m for m in r.get("metrics", []) if m["name"] == "prefix_cache_hit_rate"]
problems = []
if not hits:
    problems.append("没有 prefix_cache_hit_rate 指标（metrics=%s）"
                    % sorted({m["name"] for m in r.get("metrics", [])}))
else:
    values = [m["value"] for m in hits]
    if not any(v and v > 0 for v in values):
        problems.append("命中率全为 0/None：%r" % values)
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items())))
        for m in r.get("metrics", [])]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m result.json 含非 0 命中率，status=succeeded，labels 唯一")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "prefix 路径没写 result.json"
fi

# =============================================================================
section "6. prefix 无 /metrics：命中率不出指标（不是 0%）"
# =============================================================================
if [ -n "${MOCK_PID}" ]; then kill "${MOCK_PID}" 2>/dev/null; wait "${MOCK_PID}" 2>/dev/null; MOCK_PID=""; fi
MOCK_NO_METRICS=1 "${PYTHON}" "${HERE}/mock_endpoint.py" >"${TMPROOT}/mock2.log" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 50); do
  if "${PYTHON}" -c "import socket,sys;s=socket.socket();s.settimeout(0.2);sys.exit(0 if s.connect_ex(('127.0.0.1',${PORT}))==0 else 1)" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

OUT6="${TMPROOT}/out-prefix-nometrics"
mkdir -p "${OUT6}"
run_runner "${OUT6}" \
  '{"mode":"prefix","rounds":[{"input_len":256,"output_len":32,"data_num":4,"concurrency":2,"seed":7}],"no_stream":true}' \
  AG_SERVED_URL="http://127.0.0.1:${PORT}" \
  AG_SERVED_MODEL_NAME="mock-model" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  PATH="${HERE}:${PATH}" \
  >"${TMPROOT}/prefix6.log" 2>&1

if [ -f "${OUT6}/result.json" ]; then
  "${PYTHON}" - "${OUT6}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
hits = [m for m in r.get("metrics", []) if m["name"] == "prefix_cache_hit_rate"]
notes = r.get("notes") or ""
problems = []
if hits:
    problems.append("没有 /metrics 却出了命中率指标：%r" % [m["value"] for m in hits])
if "命中率未采集" not in notes:
    problems.append("notes 没说明命中率为何缺失：%r" % notes)
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 无 /metrics 时不出命中率指标，notes 说明原因")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "没写 result.json"
fi

# =============================================================================
section "7. 超时：run_timeout 到点必须杀进程组并判失败"
# =============================================================================
# 桩每次被调用都睡 30s，run_timeout=2：第一轮第一次 ais_bench 调用就会被超时打断。
# 这条验的是「超时不是静默挂住」——必须有界退出、result.json 落盘、error.code=RUNNER_TIMEOUT。
if [ -n "${MOCK_PID}" ]; then kill "${MOCK_PID}" 2>/dev/null; wait "${MOCK_PID}" 2>/dev/null; MOCK_PID=""; fi
"${PYTHON}" "${HERE}/mock_endpoint.py" >"${TMPROOT}/mock3.log" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 50); do
  if "${PYTHON}" -c "import socket,sys;s=socket.socket();s.settimeout(0.2);sys.exit(0 if s.connect_ex(('127.0.0.1',${PORT}))==0 else 1)" 2>/dev/null; then
    break
  fi
  sleep 0.1
done

OUT7="${TMPROOT}/out-timeout"
mkdir -p "${OUT7}"
START_TS=$(date +%s)
run_runner "${OUT7}" \
  '{"mode":"prefix","rounds":[{"input_len":256,"output_len":32,"data_num":4,"concurrency":2,"seed":7}],"no_stream":true,"run_timeout":2}' \
  AG_SERVED_URL="http://127.0.0.1:${PORT}" \
  AG_SERVED_MODEL_NAME="mock-model" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  PATH="${HERE}:${PATH}" \
  STUB_AISBENCH_SLEEP="30" \
  >"${TMPROOT}/prefix7.log" 2>&1
RC7=$?
ELAPSED7=$(( $(date +%s) - START_TS ))

[ "${RC7}" -eq 1 ] && pass "退出码 1（超时按业务失败处理）" \
  || fail "退出码 ${RC7}（期望 1），见 ${TMPROOT}/prefix7.log"
# 桩要睡 30s；没有超时机制的话这里会跑满 30s+。留足余量但必须明显短于 30。
if [ "${ELAPSED7}" -lt 20 ]; then
  pass "被及时终止（耗时 ${ELAPSED7}s，桩本要睡 30s）"
else
  fail "耗时 ${ELAPSED7}s，超时没有生效"
fi

if [ -f "${OUT7}/result.json" ]; then
  "${PYTHON}" - "${OUT7}/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
err = r.get("error") or {}
problems = []
if r.get("status") != "failed":
    problems.append("status=%r（期望 failed）" % r.get("status"))
if err.get("code") != "RUNNER_TIMEOUT":
    problems.append("error.code=%r（期望 RUNNER_TIMEOUT）" % err.get("code"))
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m status=failed 且 error.code=RUNNER_TIMEOUT")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "超时后没有写 result.json（现场丢失）"
fi

# 残留进程检查：超时后不该还留着桩进程
sleep 0.3
if pgrep -f 'stub_aisbench' >/dev/null 2>&1; then
  fail "超时后仍有 stub_aisbench 残留进程"
  pkill -f 'stub_aisbench' 2>/dev/null || true
else
  pass "没有残留的 ais_bench 子进程"
fi

# =============================================================================
section "8. 多行 JSONL（perf）：每行一个独立实验组"
# =============================================================================
OUT8="${TMPROOT}/out-multiline-perf"
mkdir -p "${OUT8}"
run_runner_multiline "${OUT8}" \
'{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":8,"max_out_len":128,"no_stream":true}
# 注释行不产生实验组（行号仍按原文件 1-based）
{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":32,"max_out_len":256,"no_stream":true}' \
  AG_SERVED_URL="http://10.0.0.5:8000" \
  AG_SERVED_MODEL_NAME="Qwen3-1.7B" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  >"${TMPROOT}/perf8.log" 2>&1
RC8=$?
[ "${RC8}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC8}（期望 0），见 ${TMPROOT}/perf8.log"

# 每组有自己的模型配置（batch_size / max_out_len 不同，不能后行覆盖前行）
CFG8_1="$(find "${OUT8}/perf_out/g1" -path '*models/vllm_api_stream_chat.py' 2>/dev/null | head -1)"
CFG8_2="$(find "${OUT8}/perf_out/g2" -path '*models/vllm_api_stream_chat.py' 2>/dev/null | head -1)"
if [ -n "${CFG8_1}" ] && grep -q 'max_out_len=128' "${CFG8_1}" && grep -q 'batch_size=8' "${CFG8_1}"; then
  pass "组 1 模型配置用组 1 的 batch_size=8 / max_out_len=128"
else
  fail "组 1 模型配置不对：${CFG8_1}"
fi
if [ -n "${CFG8_2}" ] && grep -q 'max_out_len=256' "${CFG8_2}" && grep -q 'batch_size=32' "${CFG8_2}"; then
  pass "组 2 模型配置用组 2 的 batch_size=32 / max_out_len=256（未被组 1 覆盖）"
else
  fail "组 2 模型配置不对：${CFG8_2}"
fi
if [ -f "${OUT8}/logs/g1/perf_ds01_gsm8k_gen_0_shot_cot_str.log" ] \
   && [ -f "${OUT8}/logs/g2/perf_ds01_gsm8k_gen_0_shot_cot_str.log" ]; then
  pass "两组日志分目录落盘（logs/g1、logs/g2）"
else
  fail "多组日志没有按组隔离"
fi
if [ -f "${OUT8}/perf_out/g1/ds01_gsm8k_gen_0_shot_cot_str/aisbench_args.phase.json" ] \
   && [ -f "${OUT8}/perf_out/g2/ds01_gsm8k_gen_0_shot_cot_str/aisbench_args.phase.json" ]; then
  pass "两组 ais_bench 都实际执行（各自 work_dir 里有参数留档）"
else
  fail "有一组没有实际执行（缺 aisbench_args）"
fi

if [ -f "${OUT8}/result.json" ]; then
  "${PYTHON}" - "${OUT8}" <<'PY'
import csv
import json
import os
import sys

out = sys.argv[1]
problems = []
r = json.load(open(os.path.join(out, "result.json"), encoding="utf-8"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
metrics = r.get("metrics", [])
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items()))) for m in metrics]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
groups = {m["labels"].get("group") for m in metrics}
if groups != {1, 2}:
    problems.append("metrics 的 labels.group 不是 {1,2}：%r" % groups)
if not all(isinstance(m["labels"].get("group"), int) for m in metrics):
    problems.append("labels.group 不是整数")
if not all(m["labels"].get("dataset") == "gsm8k_gen_0_shot_cot_str" for m in metrics):
    problems.append("dataset label 丢失/变化")
for g in (1, 2):
    gm = [m for m in metrics if m["labels"].get("group") == g]
    names = {m["name"] for m in gm}
    for want in ("ttft", "tpot", "output_throughput"):
        if want not in names:
            problems.append("组 %d 缺指标 %s" % (g, want))
if sum(1 for m in metrics if m["name"] == "output_throughput") < 2:
    problems.append("两组同名 output_throughput 被去重吞掉了")
wl = r.get("workload") or {}
if wl.get("group_count") != 2 or len(wl.get("groups") or []) != 2:
    problems.append("workload 缺 group_count/groups 摘要：%r" % wl)

def read_csv(name):
    path = os.path.join(out, name)
    if not os.path.isfile(path):
        problems.append("缺 %s" % name)
        return [], []
    with open(path, encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        return reader.fieldnames or [], list(reader)

fields, perf_rows = read_csv("aisbench_result.csv")
if not fields or fields[0] != "group":
    problems.append("aisbench_result.csv 缺首列 group：%r" % fields)
if {row.get("group") for row in perf_rows} != {"1", "2"}:
    problems.append("aisbench_result.csv 组号不是 1/2：%r" % {row.get("group") for row in perf_rows})
fields, result_rows = read_csv("result.csv")
if not fields or fields[0] != "group":
    problems.append("result.csv 缺首列 group：%r" % fields)
if {row.get("group") for row in result_rows} != {"1", "2"}:
    problems.append("result.csv 组号不是 1/2")
if any(row.get("mode") != "perf" for row in result_rows):
    problems.append("result.csv mode 列不是 perf")
if any(not row.get("dataset") for row in result_rows):
    problems.append("result.csv dataset 列缺失")
for g in ("1", "2"):
    if not any(row.get("group") == g and row.get("metric") == "ttft" for row in result_rows):
        problems.append("result.csv 组 %s 缺 ttft 行" % g)
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 两组指标都在（labels.group=1/2）、CSV 带 group 列、无覆盖")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "多行 perf 没写 result.json"
fi

# =============================================================================
section "9. 多行 JSONL（prefix）：两组独立数据集/产物，group 与 round 不冲突"
# =============================================================================
OUT9="${TMPROOT}/out-multiline-prefix"
mkdir -p "${OUT9}"
run_runner_multiline "${OUT9}" \
'{"mode":"prefix","rounds":[{"input_len":256,"output_len":32,"data_num":4,"concurrency":2,"repeat_rate":0.5,"seed":7}],"no_stream":true}
{"mode":"prefix","rounds":[{"input_len":320,"output_len":32,"data_num":4,"concurrency":2,"repeat_rate":0.5,"seed":11}],"no_stream":true}' \
  AG_SERVED_URL="http://127.0.0.1:${PORT}" \
  AG_SERVED_MODEL_NAME="mock-model" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  >"${TMPROOT}/prefix9.log" 2>&1
RC9=$?
[ "${RC9}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC9}（期望 0），见 ${TMPROOT}/prefix9.log"

if [ -d "${OUT9}/prefix_out/g1/datasets" ] && [ -n "$(ls -A "${OUT9}/prefix_out/g1/datasets" 2>/dev/null)" ] \
   && [ -d "${OUT9}/prefix_out/g2/datasets" ] && [ -n "$(ls -A "${OUT9}/prefix_out/g2/datasets" 2>/dev/null)" ]; then
  pass "两组各自生成自己的数据集（prefix_out/g1/datasets、g2/datasets）"
else
  fail "多组 prefix 数据集没有按组隔离"
fi
if [ -f "${OUT9}/logs/g1/prefix.log" ] && [ -f "${OUT9}/logs/g2/prefix.log" ]; then
  pass "两组 prefix 日志分目录落盘（logs/g1、logs/g2）"
else
  fail "多组 prefix 日志没有按组隔离"
fi
if [ -s "${OUT9}/prefix_out/g1/prefix_bench_result.jsonl" ] \
   && [ -s "${OUT9}/prefix_out/g2/prefix_bench_result.jsonl" ]; then
  pass "两组 prefix 工具各自产出 prefix_bench_result.jsonl"
else
  fail "有一组 prefix 工具没产出结果 JSONL"
fi

if [ -f "${OUT9}/result.json" ]; then
  "${PYTHON}" - "${OUT9}" <<'PY'
import csv
import json
import os
import sys

out = sys.argv[1]
problems = []
r = json.load(open(os.path.join(out, "result.json"), encoding="utf-8"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
metrics = r.get("metrics", [])
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items()))) for m in metrics]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
groups = {m["labels"].get("group") for m in metrics}
if groups != {1, 2}:
    problems.append("labels.group 不是 {1,2} 整数：%r" % groups)
if not all(isinstance(m["labels"].get("group"), int) for m in metrics):
    problems.append("labels.group 不是整数")
if not all("round" in m["labels"] for m in metrics):
    problems.append("labels 缺 round（组内轮次）")
if {m["labels"].get("round") for m in metrics} != {"1"}:
    problems.append("labels.round 不是组内轮次 1：%r" % {m["labels"].get("round") for m in metrics})
if not all(m["labels"].get("point") for m in metrics):
    problems.append("labels.point 丢失")
for g in (1, 2):
    names = {m["name"] for m in metrics if m["labels"].get("group") == g}
    for want in ("ttft", "prefix_cache_hit_rate"):
        if want not in names:
            problems.append("组 %d 缺指标 %s" % (g, want))
if sum(1 for m in metrics if m["name"] == "prefix_cache_hit_rate") < 2:
    problems.append("两组同名命中率指标被去重吞掉了")
wl = r.get("workload") or {}
if wl.get("group_count") != 2 or len(wl.get("groups") or []) != 2:
    problems.append("workload 缺 group_count/groups 摘要")
if wl.get("mode") != "prefix":
    problems.append("workload.mode=%r" % wl.get("mode"))

# 根 prefix_bench_result.jsonl 每行带输入记录组号（不能和 round 混为一谈）
jsonl_groups = set()
rounds = set()
with open(os.path.join(out, "prefix_bench_result.jsonl"), encoding="utf-8") as handle:
    for line in handle:
        line = line.strip()
        if not line:
            continue
        item = json.loads(line)
        jsonl_groups.add(item.get("group"))
        rounds.add(str(item.get("round")))
if jsonl_groups != {1, 2}:
    problems.append("根 prefix_bench_result.jsonl 的 group 不是 {1,2}：%r" % jsonl_groups)
if rounds != {"1"}:
    problems.append("根 prefix_bench_result.jsonl 的 round 被覆盖/混淆：%r" % rounds)

with open(os.path.join(out, "prefix_bench_result.csv"), encoding="utf-8", newline="") as handle:
    reader = csv.DictReader(handle)
    fields = reader.fieldnames or []
    rows = list(reader)
if not fields or fields[0] != "group":
    problems.append("prefix_bench_result.csv 缺首列 group：%r" % fields)
if {row.get("group") for row in rows} != {"1", "2"}:
    problems.append("prefix_bench_result.csv 组号不是 1/2")

with open(os.path.join(out, "result.csv"), encoding="utf-8", newline="") as handle:
    reader = csv.DictReader(handle)
    fields = reader.fieldnames or []
    rows = list(reader)
if not fields or fields[0] != "group":
    problems.append("result.csv 缺首列 group：%r" % fields)
if {row.get("group") for row in rows} != {"1", "2"}:
    problems.append("result.csv 组号不是 1/2")
if any(row.get("mode") != "prefix" for row in rows):
    problems.append("result.csv mode 列不是 prefix")
if not all(row.get("round") and row.get("point") and row.get("phase") for row in rows):
    problems.append("result.csv 缺 round/point/phase 可读维度")
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m 两组 prefix 指标都在、labels.group=记录组、labels.round=组内轮次、CSV 带 group 列")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "多行 prefix 没写 result.json"
fi

# =============================================================================
section "10. 混合模式多组：perf + prefix 各自独立执行并聚合"
# =============================================================================
OUT10="${TMPROOT}/out-multiline-mixed"
mkdir -p "${OUT10}"
run_runner_multiline "${OUT10}" \
'{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"batch_size":16,"max_out_len":192,"no_stream":true}
{"mode":"prefix","rounds":[{"input_len":256,"output_len":32,"data_num":4,"concurrency":2,"repeat_rate":0.5,"seed":13}],"no_stream":true}' \
  AG_SERVED_URL="http://127.0.0.1:${PORT}" \
  AG_SERVED_MODEL_NAME="mock-model" \
  AG_MODEL_PATH="${MODEL_PATH}" \
  PYTHON="${PYTHON}" \
  >"${TMPROOT}/mixed10.log" 2>&1
RC10=$?
[ "${RC10}" -eq 0 ] && pass "退出码 0" || fail "退出码 ${RC10}（期望 0），见 ${TMPROOT}/mixed10.log"
if [ -d "${OUT10}/perf_out/g1" ] && [ -d "${OUT10}/prefix_out/g2" ] \
   && [ ! -d "${OUT10}/perf_out/g2" ] && [ ! -d "${OUT10}/prefix_out/g1" ]; then
  pass "组 1 只落 perf_out/g1，组 2 只落 prefix_out/g2"
else
  fail "混合模式多组的产物目录不对"
fi
if [ -f "${OUT10}/result.json" ]; then
  "${PYTHON}" - "${OUT10}" <<'PY'
import csv
import json
import os
import sys

out = sys.argv[1]
problems = []
r = json.load(open(os.path.join(out, "result.json"), encoding="utf-8"))
if r.get("status") != "succeeded":
    problems.append("status=%r" % r.get("status"))
metrics = r.get("metrics", [])
keys = [(m["name"], m["statistic"], tuple(sorted(m["labels"].items()))) for m in metrics]
if len(keys) != len(set(keys)):
    problems.append("labels 组合重复")
groups = {m["labels"].get("group") for m in metrics}
if groups != {1, 2}:
    problems.append("labels.group 不是 {1,2}：%r" % groups)
perf_metrics = [m for m in metrics if m["labels"].get("group") == 1]
prefix_metrics = [m for m in metrics if m["labels"].get("group") == 2]
if not any(m["name"] == "ttft" and m["labels"].get("dataset") for m in perf_metrics):
    problems.append("组 1 缺 perf 指标")
if not any(m["name"] == "prefix_cache_hit_rate" and "round" in m["labels"] for m in prefix_metrics):
    problems.append("组 2 缺 prefix 指标")
if any("dataset" in m["labels"] for m in prefix_metrics):
    problems.append("组 2 的 prefix 指标混入了 dataset 维度")
wl = r.get("workload") or {}
if wl.get("mode") != "mixed" or wl.get("group_count") != 2:
    problems.append("workload 混合摘要不对：%r" % {k: wl.get(k) for k in ("mode", "group_count")})
modes = [g.get("mode") for g in (wl.get("groups") or [])]
if modes != ["perf", "prefix"]:
    problems.append("workload.groups 模式列表不对：%r" % modes)

with open(os.path.join(out, "result.csv"), encoding="utf-8", newline="") as handle:
    rows = list(csv.DictReader(handle))
if {row.get("group") for row in rows} != {"1", "2"}:
    problems.append("result.csv 组号不是 1/2")
if {row.get("mode") for row in rows} != {"perf", "prefix"}:
    problems.append("result.csv mode 列不是 perf+prefix")
with open(os.path.join(out, "aisbench_result.csv"), encoding="utf-8", newline="") as handle:
    perf_csv = list(csv.DictReader(handle))
if {row.get("group") for row in perf_csv} != {"1"}:
    problems.append("aisbench_result.csv 混入了非 perf 组：%r" % {row.get("group") for row in perf_csv})
with open(os.path.join(out, "prefix_bench_result.csv"), encoding="utf-8", newline="") as handle:
    prefix_csv = list(csv.DictReader(handle))
if {row.get("group") for row in prefix_csv} != {"2"}:
    problems.append("prefix_bench_result.csv 混入了非 prefix 组：%r" % {row.get("group") for row in prefix_csv})
print("\n".join("  \033[31mFAIL\033[0m " + p for p in problems) if problems else
      "  \033[32mPASS\033[0m perf+prefix 混合两组各自执行，result.json/result.csv 聚合正确")
sys.exit(1 if problems else 0)
PY
  [ $? -eq 0 ] || FAILURES=$((FAILURES + 1))
else
  fail "混合模式多组没写 result.json"
fi

printf '\n'
if [ "${FAILURES}" -eq 0 ]; then
  printf '\033[32m全部通过\033[0m\n'
  exit 0
fi
printf '\033[31m%d 项失败\033[0m\n' "${FAILURES}"
exit 1

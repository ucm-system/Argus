#!/usr/bin/env bash
# =============================================================================
# Argus Runner: aisbench-perf —— AISBench 性能 + UCM 前缀缓存命中率
#
# 迁移自旧平台两条流水线：
#   perf   ← K8s-AISBench-Test.Jenkinsfile（TEST_TYPE=perf）：
#            ais_bench --datasets <用户选> --summarizer default_perf --mode perf
#   prefix ← K8s-Prefix-AISBench-Test.Jenkinsfile：
#            prefix_bench.py --rounds '<JSON>'（纯随机 token 前缀 + /metrics 差分命中率）
#
# 契约：design/ARCHITECTURE.md §5.2（entry）/§5.3（输入文件 + env + 产物）/
#       §5.4.1（公共参数）/§5.8（退出码）/§5.9（结果归一化）/§12.4（环境变量与凭据）/
#       附录 A（result.json 2.0）
#
# 本脚本只做 Argus 契约层，两条路径的业务逻辑分别落在：
#   perf   → run_perf.py（模型配置生成 + ais_bench 调用 + 指标解析）
#   prefix → tool/prefix_bench.py（vendored 上游，本地改动见 tool/VENDORED.md）
#   两者产物都由 result_mapping.py 归一化到 result.json
#
# 输入语义（JSONL）：每个非空、非 # 注释行 = 一个独立实验组（行号按原文件 1-based）。
# 每条记录独立套默认值/校验，mode 可为 perf 或 prefix（--mode 覆盖所有组）；多组可混合。
# 多组时每组产物隔离到 perf_out/g<N>/、prefix_out/g<N>/、logs/g<N>/；单组沿用旧路径。
#
# 产物（写 $AG_OUTPUT_DIR）：
#   result.json              平台长表（附录 A schema 2.0），metrics 带 labels.group（记录组号）
#   result.csv               所有组/模式的指标汇总长表（group, mode, dataset/round/point/phase, metric, ...）
#   aisbench_result.csv      perf：宽表（一行 = 组 × 数据集 × 指标，带 group 列）
#   prefix_bench_result.csv  prefix：上游宽表聚合（一行 = 组 × 轮次 × 阶段，带 group 列）
#   prefix_bench_result.jsonl prefix：上游 JSONL 聚合（每行带 group 字段；轮次仍在 round）
#   logs/perf_ds*.log、logs/prefix.log   单组日志；多组在 logs/g<N>/ 下
#   perf_out/                perf：每个数据集一份 ais_bench 产物目录（多组在 perf_out/g<N>/）
#   prefix_out/              prefix：数据集、ais_bench 输出、工作树（多组在 prefix_out/g<N>/）
# =============================================================================
set -uo pipefail   # 不用 -e：任何一步失败也要让结果归一化把 result.json 写出来（§5.9）

SELF="${BASH_SOURCE[0]}"
command -v readlink >/dev/null 2>&1 && SELF="$(readlink -f "${SELF}" 2>/dev/null || printf '%s' "${SELF}")"
RUNNER_DIR="${RUNNER_DIR:-$(cd "$(dirname "${SELF}")" && pwd)}"

PYTHON="${PYTHON:-python3}"
DRIVER="${RUNNER_DIR}/run_perf.py"

OUT="${AG_OUTPUT_DIR:-/workspace/output}"
mkdir -p "${OUT}/logs" 2>/dev/null || {
  echo "[aisbench-perf] 无法创建产物目录 ${OUT}/logs（平台要求 AG_OUTPUT_DIR 可写）" >&2
  exit 2
}

# 版本由镜像构建期注入（AG_RUNNER_VERSION），缺省值与 runner.yaml.version 保持一致。
export AG_RUNNER_VERSION="${AG_RUNNER_VERSION:-3.0.4}"

if [ ! -f "${DRIVER}" ]; then
  echo "[aisbench-perf] 驱动脚本缺失：${DRIVER}（镜像损坏或 RUNNER_DIR 指错）" >&2
  exit 2
fi

# TZ 由平台强制覆写；这里只在独立运行时兜一个默认，保证 started_at 的时区可读。
export TZ="${TZ:-Asia/Shanghai}"
export AG_OUTPUT_DIR="${OUT}"

# prefix 路径的 vendored 工具会把 temp_api.py 写到**当前工作目录**（os.getcwd()），
# 再 symlink 进 work_path。镜像里 /runner 是只读的（PSA restricted +
# ReadOnlyRootFilesystem），必须在可写目录里跑，否则第一步就 FileNotFoundError。
# 统一 cd 到 $AG_OUTPUT_DIR 下的临时目录：跑完随产物保留，便于回溯生成的模型配置。
RUN_CWD="${OUT}/.cwd"
mkdir -p "${RUN_CWD}" 2>/dev/null || RUN_CWD="/tmp"
cd "${RUN_CWD}" 2>/dev/null || cd /tmp || true
export TMPDIR="${TMPDIR:-/tmp}"

exec "${PYTHON}" "${DRIVER}" "$@"

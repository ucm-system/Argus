"""infer_datasets_root / 默认目录必须跟随 chart 的共享挂载（#298）。

ais_bench 在根后面拼 `ais_bench/datasets/<name>`；chart 默认布局是配置在
`<数据根>/aisbench_configs/datasets`、数据在 `<数据根>/ais_bench/datasets`。
配置目录的上一级是 `<数据根>/aisbench_configs`，不能直接当根。
当前 chart 的 dataset 卷挂到 `/mnt/private`，原 `/data` 内容位于卷内 `dataset/` 子目录，
所以数据根是 `/mnt/private/dataset`；旧 `/data` 路径仍按同一规则兼容。
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RUNNER_DIR = os.path.dirname(HERE)
sys.path.insert(0, RUNNER_DIR)
import run_perf  # noqa: E402

CASES = [
    ("/benchmark/ais_bench/datasets", "/benchmark"),
    ("/benchmark/ais_bench/datasets/", "/benchmark"),
    ("/data/ais_bench/datasets", "/data"),
    ("/ais_bench/datasets", "/"),
    ("/data/aisbench_configs/datasets", "/data"),
    ("/data/aisbench_configs/datasets/", "/data"),
    ("/data/configs/datasets", "/data/configs"),
    ("/data/mydatasets", "/data"),
    ("/mnt/private/dataset/ais_bench/datasets", "/mnt/private/dataset"),
    ("/mnt/private/dataset/aisbench_configs/datasets", "/mnt/private/dataset"),
    ("/mnt/private/dataset/aisbench_configs/datasets/", "/mnt/private/dataset"),
    ("/mnt/private/dataset/configs/datasets", "/mnt/private/dataset/configs"),
    ("/mnt/private/dataset/mydatasets", "/mnt/private/dataset"),
]

fails = []
for src, want in CASES:
    got = run_perf.infer_datasets_root(src)
    flag = "PASS" if got == want else "FAIL"
    print("  %s %-32s -> %-18s (期望 %s)" % (flag, src, got, want))
    if got != want:
        fails.append("%s -> %s，期望 %s" % (src, got, want))

if run_perf.DEFAULTS["datasets_dir"] != "/mnt/private/dataset/aisbench_configs/datasets":
    fails.append("DEFAULTS['datasets_dir'] = %r，期望 /mnt/private/dataset/aisbench_configs/datasets"
                 % run_perf.DEFAULTS["datasets_dir"])

# issue #7：gsm8k 必须同时具备可读的 test.jsonl 与 train.jsonl，缺少任一或悬空软链都应回退内置兜底。
import tempfile
with tempfile.TemporaryDirectory() as tmp:
    only_test = os.path.join(tmp, "only_test", "gsm8k")
    os.makedirs(only_test)
    with open(os.path.join(only_test, "test.jsonl"), "w", encoding="utf-8") as fh:
        fh.write('{"question":"1+1","answer":"2"}\n')
    if run_perf._has_payload(only_test):
        fails.append("gsm8k 缺 train.jsonl 时 _has_payload 仍返回 True")

    only_train = os.path.join(tmp, "only_train", "gsm8k")
    os.makedirs(only_train)
    with open(os.path.join(only_train, "train.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("")
    if run_perf._has_payload(only_train):
        fails.append("gsm8k 缺 test.jsonl 时 _has_payload 仍返回 True")

    complete = os.path.join(tmp, "complete", "gsm8k")
    os.makedirs(complete)
    with open(os.path.join(complete, "test.jsonl"), "w", encoding="utf-8") as fh:
        fh.write('{"question":"1+1","answer":"2"}\n')
    with open(os.path.join(complete, "train.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("")
    if not run_perf._has_payload(complete):
        fails.append("gsm8k 同时含 test.jsonl 与 train.jsonl 时 _has_payload 返回 False")

    # 校验仓库内置兜底目录完整
    bundled_gsm8k = os.path.join(RUNNER_DIR, "data", "gsm8k")
    if not run_perf._has_payload(bundled_gsm8k):
        fails.append("内置兜底目录 %s 不完整（缺少 test.jsonl 或 train.jsonl）" % bundled_gsm8k)

    # 共享盘只有 train.jsonl（或 test.jsonl 损坏）时，build_dataset_cache 应回退到内置兜底
    broken_root = os.path.join(tmp, "shared")
    broken_gsm8k = os.path.join(broken_root, "ais_bench", "datasets", "gsm8k")
    os.makedirs(broken_gsm8k)
    with open(os.path.join(broken_gsm8k, "train.jsonl"), "w", encoding="utf-8") as fh:
        fh.write("")
    cfg_dir = os.path.join(tmp, "cfgs")
    os.makedirs(cfg_dir)
    with open(os.path.join(cfg_dir, "gsm8k_gen_0_shot_cot_str_perf.py"), "w", encoding="utf-8") as fh:
        fh.write("path = 'ais_bench/datasets/gsm8k'\n")
    out_dir = os.path.join(tmp, "out")
    os.makedirs(out_dir)
    old_builtin = run_perf.BUILTIN_DATASETS_ROOT
    try:
        run_perf.BUILTIN_DATASETS_ROOT = os.path.join(RUNNER_DIR, "data")
        cache = run_perf.build_dataset_cache(
            out_dir, broken_root, ["gsm8k_gen_0_shot_cot_str_perf"], cfg_dir
        )
        mapped = os.path.join(cache, "ais_bench", "datasets", "gsm8k")
        if cache == broken_root or not run_perf._has_payload(mapped):
            fails.append("共享盘 gsm8k 缺 test.jsonl 时未正确回退内置兜底：cache=%s" % cache)
    finally:
        run_perf.BUILTIN_DATASETS_ROOT = old_builtin

print()
if fails:
    for f in fails:
        print("  FAIL", f)
    sys.exit(1)
print("  PASS infer_datasets_root / 默认目录 / gsm8k 兜底校验全部用例通过")

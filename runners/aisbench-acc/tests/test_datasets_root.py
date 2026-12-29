"""校验 AISBench 数据集目录/配置目录的新约定。

- 数据集配置来自镜像内置 ais_bench 包，不再要求共享卷挂载 datasets_dir；
- 真实数据根默认 /mnt/private/dataset，数据放在 <root>/ais_bench/datasets/<配置 path；
- 多模态配置有明确分类，默认不执行，需 enable_multimodal=true；
- 裸数据集目录名/错误配置名会被拒绝并提示可用配置。
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import run_acc  # noqa: E402

fails = []


def check(name, cond, detail=""):
    print(("  PASS " if cond else "  FAIL ") + name + ((" — " + detail) if detail and not cond else ""))
    if not cond:
        fails.append(name)


check("默认 datasets_root 是 /mnt/private/dataset",
      run_acc.DEFAULT_DATASET_ROOT == "/mnt/private/dataset")
check("默认真实数据前缀是 ais_bench/datasets",
      run_acc._DATA_PATH_PREFIX == "ais_bench/datasets")

# 以下断言校验的是镜像内置 ais_bench 包里的数据集配置；没有装 ais_bench（如 CI 只装轻量依赖）时
# run_acc 走的是回退路径，这些断言没有意义。此时明确跳过，而不是报失败或静默通过。
try:
    import ais_bench.benchmark  # noqa: F401
except ImportError:
    print("  SKIP ais_bench 未安装：内置配置相关断言需在 Runner 镜像内执行")
    if fails:
        sys.exit(1)
    sys.exit(0)

index = run_acc.builtin_config_index()
check("能发现镜像内置 datasets 配置", len(index) > 200, f"实际 {len(index)} 个")
for name in ("gsm8k_gen_0_shot_cot_str", "mmlu_gen_5_shot_chat_prompt",
             "ceval_gen_0_shot_cot_chat_prompt", "humaneval_gen_0_shot",
             "longbenchv2_gen", "mmmu_gen", "docvqa_gen"):
    check(f"经典配置存在：{name}", name in index)
for bare, name in sorted(run_acc.CLASSIC_CONFIG_BY_DATASET.items()):
    check(f"裸名建议映射到真实配置：{bare} -> {name}", name in index)
for helper in sorted(run_acc.AUXILIARY_CONFIG_FILES):
    check(f"辅助模块不作为配置：{helper}", helper not in index)

check("gsm8k 配置不是多模态", not run_acc.is_multimodal_dataset("gsm8k_gen_0_shot_cot_str"))
for name in ("mmmu_gen", "mmmu_pro_options10_gen", "docvqa_gen",
             "textvqa_gen_base64", "glm4v_textvqa_gen_base64", "videobench_gen_base64",
             "vocalsound_gen_base64"):
    check(f"多模态分类：{name}", run_acc.is_multimodal_dataset(name))

check("gsm8k 相对数据路径来自内置配置",
      run_acc.data_subpath_for("gsm8k_gen_0_shot_cot_str") == "ais_bench/datasets/gsm8k",
      run_acc.data_subpath_for("gsm8k_gen_0_shot_cot_str"))

print()
if fails:
    for f in fails:
        print("  FAIL", f)
    sys.exit(1)
print("  PASS 内置配置目录/默认数据根/多模态分类全部通过")

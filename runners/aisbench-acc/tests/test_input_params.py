"""多行 JSONL 输入语义回归：每行一条独立记录（一个实验组）。

覆盖曾经把多行合并成一份配置（后行覆盖前行）的 bug：
1. 每个非空行独立套默认值，行间不继承、不覆盖；
2. 空白行与 ``#`` 注释行跳过，错误里的行号仍是原文件 1-based；
3. 每行都必须独立满足 required（``datasets``），任一行非法即 ParamError。
"""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import run_acc  # noqa: E402

fails = []


def check(label, got, want):
    if got == want:
        print("  PASS %s" % label)
    else:
        print("  FAIL %s\n       得到 %r\n       期望 %r" % (label, got, want))
        fails.append(label)


def write_lines(path, lines):
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")


tmp = tempfile.mkdtemp(prefix="acc_input_")

print("=== 1. 每个非空行独立归一化（注释/空行跳过）===")
path = os.path.join(tmp, "multi.jsonl")
write_lines(path, [
    "# 注释行，跳过",
    "",
    '{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_out_len":111,"batch_size":7}',
    '{"datasets":["aime2024_gen_0_shot_str"],"max_out_len":222}',
    '{"datasets":["gsm8k_gen_0_shot_cot_str"],"no_stream":true}',
])
rows = run_acc.read_params(path)
check("2 个注释/空行被跳过", len(rows), 3)
check("行号按原文件 1-based", [getattr(r, "line", 0) for r in rows], [3, 4, 5])
configs = run_acc.normalize_params(rows, {})
check("返回与记录等长的配置列表", len(configs), 3)
check("组号从 1 开始递增", [c["group"] for c in configs], [1, 2, 3])
check("输入行号保留在配置上", [c["input_line"] for c in configs], [3, 4, 5])
check("第 1 组 datasets", configs[0]["datasets"], ["gsm8k_gen_0_shot_cot_str"])
check("第 2 组 datasets", configs[1]["datasets"], ["aime2024_gen_0_shot_str"])
check("第 1 组 max_out_len 按本行", configs[0]["max_out_len"], 111)
check("第 1 组 batch_size 按本行", configs[0]["batch_size"], 7)
check("第 2 组 max_out_len 按本行", configs[1]["max_out_len"], 222)
check("第 2 组 batch_size 用默认值（不继承第 1 组）", configs[1]["batch_size"], 64)
check("第 3 组 max_out_len 用默认值（不被前面的 222 覆盖）", configs[2]["max_out_len"], 1024)
check("第 3 组 batch_size 用默认值", configs[2]["batch_size"], 64)
check("第 3 组 no_stream 按本行", configs[2]["no_stream"], True)
check("第 1 组 no_stream 仍是默认（不被后行覆盖）", configs[0]["no_stream"], False)

print("\n=== 2. 后行缺 datasets 不能被前行补上 ===")
bad = os.path.join(tmp, "missing.jsonl")
write_lines(bad, [
    '{"datasets":["gsm8k_gen_0_shot_cot_str"]}',
    '{"max_out_len":64}',
])
try:
    run_acc.normalize_params(run_acc.read_params(bad), {})
    check("缺 datasets 应抛 ParamError", False, True)
except run_acc.ParamError as exc:
    message = exc.message
    check("错误带原文件第 2 行", "第 2 行" in message, True)
    check("错误带第 2 组", "第 2 组" in message, True)
    check("错误带字段 datasets", "datasets" in message, True)

print("\n=== 3. 字段非法按原始行号/组号报出 ===")
bad2 = os.path.join(tmp, "bad-range.jsonl")
write_lines(bad2, [
    "# 注释",
    '{"datasets":["gsm8k_gen_0_shot_cot_str"]}',
    '{"datasets":["aime2024_gen_0_shot_str"],"max_out_len":0}',
])
try:
    run_acc.normalize_params(run_acc.read_params(bad2), {})
    check("max_out_len=0 应抛 ParamError", False, True)
except run_acc.ParamError as exc:
    message = exc.message
    check("错误带原文件第 3 行", "第 3 行" in message, True)
    check("错误带第 2 组", "第 2 组" in message, True)
    check("错误带字段 max_out_len", "max_out_len" in message, True)

print("\n=== 4. 空输入仍是缺 datasets（旧行为）===")
empty = os.path.join(tmp, "empty.jsonl")
write_lines(empty, ["", "# only comment"])
try:
    run_acc.normalize_params(run_acc.read_params(empty), {})
    check("空输入应抛 ParamError", False, True)
except run_acc.ParamError as exc:
    check("空输入错误提到 datasets", "datasets" in exc.message, True)

print("\n=== 5. 未声明字段按原始行号/组号报出 ===")
unknown = os.path.join(tmp, "unknown.jsonl")
write_lines(unknown, [
    '{"datasets":["gsm8k_gen_0_shot_cot_str"]}',
    '{"datasets":["gsm8k_gen_0_shot_cot_str"],"max_outlen":8}',
])
try:
    run_acc.read_params(unknown)
    check("未声明字段应抛 ParamError", False, True)
except run_acc.ParamError as exc:
    message = exc.message
    check("未声明字段错误带第 2 行/第 2 组", ("第 2 行" in message and "第 2 组" in message), True)
    check("未声明字段错误带字段名", "max_outlen" in message, True)

print("\n=== 6. 配置名校验、多模态开关与 datasets_root ===")
try:
    run_acc._normalize_record({"datasets": ["gsm8k"]}, {})
    check("裸数据集目录名应被预检拒绝", False, True)
except run_acc.ParamError as exc:
    check("裸名错误给出完整配置名建议",
          "gsm8k_gen_0_shot_cot_str" in (exc.message + " " + exc.detail), True)

mixed = run_acc._normalize_record(
    {"datasets": ["gsm8k_gen_0_shot_cot_str", "mmmu_gen"]},
    {"datasets_root": "/mnt/private/dataset"},
)
check("默认 enable_multimodal=false", mixed["enable_multimodal"], False)
check("混合选择默认只保留文本 active", mixed["active_datasets"], ["gsm8k_gen_0_shot_cot_str"])
check("混合选择默认记录跳过多模态", mixed["skipped_datasets"], ["mmmu_gen"])

enabled = run_acc._normalize_record(
    {"datasets": ["gsm8k_gen_0_shot_cot_str", "mmmu_gen"], "enable_multimodal": True},
    {"datasets_root": "/mnt/private/dataset"},
)
check("显式 enable_multimodal=true 才执行多模态",
      enabled["active_datasets"], ["gsm8k_gen_0_shot_cot_str", "mmmu_gen"])
check("开启多模态后 skipped 为空", enabled["skipped_datasets"], [])

try:
    run_acc._normalize_record(
        {"datasets": ["mmmu_gen", "docvqa_gen"]},
        {"datasets_root": "/mnt/private/dataset"},
    )
    check("仅多模态且未开启开关应被预检拒绝", False, True)
except run_acc.ParamError as exc:
    check("仅多模态错误提到 enable_multimodal", "enable_multimodal" in exc.message, True)

check("datasets_root 默认 /mnt/private/dataset",
      mixed["datasets_root"], "/mnt/private/dataset")
legacy = run_acc._normalize_record(
    {"datasets": ["gsm8k_gen_0_shot_cot_str"], "datasets_dir": "/old/configs/datasets"},
    {},
)
check("旧 datasets_dir 被兼容忽略且不再进入配置", "datasets_dir" not in legacy, True)
check("旧 datasets_dir 不影响默认 datasets_root",
      legacy["datasets_root"], "/mnt/private/dataset")

print()
if fails:
    for name in fails:
        print("  FAIL", name)
    sys.exit(1)
print("  PASS 多行输入独立语义全部通过")

import logging
from data_picker import *
import os
import random
import hashlib

import prefix_env

try:
    from tqdm import tqdm
except ImportError:
    tqdm = None

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')


def _load_tokenizer(tokenizer_path):
    """惰性加载 AutoTokenizer（**本地改动**）。

    上游在模块顶层 `from transformers import AutoTokenizer` + `import torch`：
    1) 只要 import 本模块就要拖起 transformers/torch（几百 MB、启动数秒），
       而指定 `--dataset` 时根本不需要 tokenizer；
    2) 离线回归（镜像里没有 transformers）因此完全跑不起来。
    改成用时再 import，行为不变；torch 的 manual_seed 一并去掉
    （本文件不用任何 torch 算子，`torch.manual_seed` 对可复现性没有贡献）。
    """
    from transformers import AutoTokenizer
    return AutoTokenizer.from_pretrained(tokenizer_path)


def _dataset_failed(what: str) -> None:
    """数据集生成失败的统一出口（**本地改动**）。

    上游这里打一行 `ERROR 生成数据集失败，请清空picked ids` 然后 **exit(0)**：
    进程「成功」退出，但既没有数据集也没有压测结果——在 Runner 里这会变成一个
    status=succeeded、零指标的 Task（§5.8 要求「执行完成」必须有可用结果）。
    现在按 3 号退出码失败，并把真正的原因与处置写清楚。
    """
    logging.error(
        f"生成数据集失败：{what}。题库={prefix_env.gsm8k_pool()} "
        f"挑题记录={prefix_env.picked_ids_path()}"
        f"（题库为空或没有可用的文本行时无法生成；另行确认 AGP_GSM8K_FILE 可读）")
    raise SystemExit(prefix_env.EXIT_DATASET)


def create_dataset(tokenizer_path: str, input_len: int, number: int, prefix_flag,
                   allow_reuse=False):

    logging.info(f"加载tokenizer: {tokenizer_path}")
    tokenizer = _load_tokenizer(tokenizer_path)

    output_samples = []
    attempts = 0
    max_attempts = number * 10  # 防止意外无限循环

    pbar = tqdm(total=number, desc="Generating dataset", unit="row") if tqdm else None
    # 【本地改动】整批生成只建一个 picker（内存缓存题库/未挑集合），并把
    # picked_ids.txt 的写盘合并到循环结束，避免每个前缀都重读 10k 行题库 + 重写状态文件。
    picker = DataPicker(prefix_env.gsm8k_pool(), prefix_env.picked_ids_path(),
                        prefix_flag, allow_reuse=allow_reuse, auto_save=False)
    while len(output_samples) < number and attempts < max_attempts:
        attempts += 1
        # 随机选择一条文本
        # 【本地改动】题库与挑题记录都改成绝对路径（上游写死 "./GSM8K.jsonl" /
        # "./picked_ids.txt"，跟着 CWD 走：换个目录跑就攒出一个新的状态文件，
        # 而 FAQ 里那句「删除 picked_ids.txt」正是这个跨次累积文件的产物）。
        raw_text = picker.pick_one()
        if raw_text is None:
            break

        # tokenize
        tokens = tokenizer.encode(raw_text, add_special_tokens=False)

        if len(tokens) == 0:
            # logging.info(f"生成数据集失败，请清空pick ids")
            break

        # 根据需求调整长度：重复或截断
        if len(tokens) >= input_len:
            # 截断到 input_len
            adjusted_tokens = tokens[:input_len]
        else:
            # 重复整个序列直到达到 input_len
            repeat_times = (input_len + len(tokens) - 1) // len(tokens)
            repeated_tokens = tokens * repeat_times
            adjusted_tokens = repeated_tokens[:input_len]

        # 解码回文本
        adjusted_text = tokenizer.decode(adjusted_tokens, skip_special_tokens=True)
        final_len = len(tokenizer.encode(adjusted_text, add_special_tokens=False))
        if final_len != input_len:
            corrected_tokens = tokenizer.encode(adjusted_text, add_special_tokens=False)
            if len(corrected_tokens) >= input_len:
                corrected_tokens = corrected_tokens[:input_len]
            else:
                corrected_tokens = (corrected_tokens * ((input_len // len(corrected_tokens)) + 1))[:input_len]
            adjusted_text = tokenizer.decode(corrected_tokens, skip_special_tokens=True)


        output_samples.append(adjusted_text)
        if pbar:
            pbar.update(1)

    if pbar:
        pbar.close()
    picker.save()

    if len(output_samples) < number:
        return None

    return output_samples


def generate_unique_tokens(tokenizer_path, seed, n, number):
    """
    根据模型 tokenizer 和随机种子，生成 n 个不相同的 token，共 number 行数据

    Args:
        model_name_or_tokenizer: 模型名称或已加载的 tokenizer 对象
        seed: 随机种子
        n: 每行需要生成的 token 数量
        number: 需要生成的数据行数

    Returns:
        list: 包含 number 行数据的列表
    """
    # 加载 tokenizer
    tokenizer = _load_tokenizer(tokenizer_path)

    # 获取词表大小
    vocab_size = len(tokenizer)

    if n > vocab_size:
        raise ValueError(f"每行请求的 token 数量 {n} 超过词表大小 {vocab_size}")

    all_lines = []
    used = set()
    pbar = tqdm(total=number, desc="Generating unique tokens", unit="row") if tqdm else None

    for line_idx in range(number):
        if pbar:
            pbar.update(1)
        # 【本地改动】每行用独立的 RNG（不污染全局 random 状态，suffix 生成因此
        # 不再依赖本函数内部的 random.seed 顺序）；同时保证行间 marker 的唯一性。
        # 原来的实现只保证「行内 n 个 token 不重复」，不同行的 marker 仍可能撞车；
        # 撞车时两行会在 prefix 之后继续共享同样的 token，造成同 seed 内额外命中。
        line_seed = seed + line_idx
        marker = None
        marker_key = None
        for attempt in range(1000):
            rng = random.Random(line_seed + attempt * 1_000_003)
            texts = []
            seen_tokens = set()
            max_attempts = vocab_size * 10 + n * 100
            tries = 0
            while len(texts) < n and tries < max_attempts:
                tries += 1
                token_id = rng.randrange(vocab_size)
                if token_id in seen_tokens:
                    continue
                try:
                    token_text = tokenizer.decode([token_id])
                except Exception:
                    continue
                # 空 token / 纯空白 token 解码后不可见：多个这样的 token 拼起来
                # 与别的行看起来一模一样（假 tokenizer 的低 id 就是这种）。
                if not token_text or not token_text.strip():
                    continue
                seen_tokens.add(token_id)
                texts.append(token_text)
            if len(texts) < n:
                continue
            candidate = ''.join(texts)
            try:
                candidate_key = tuple(tokenizer.encode(candidate, add_special_tokens=False))
            except Exception:
                candidate_key = (candidate,)
            if candidate_key and candidate_key not in used:
                marker = candidate
                marker_key = candidate_key
                break
        if marker is None:
            # 极端兜底：题库/词表太小，随机重试仍撞车。用行号区分，保证唯一性。
            marker = f"{line_idx:0{n}d}"
            marker_key = tuple(tokenizer.encode(marker, add_special_tokens=False)) or (marker,)
            if marker_key in used:
                marker = f"{line_idx}-{seed}"
                marker_key = tuple(tokenizer.encode(marker, add_special_tokens=False)) or (marker,)
        used.add(marker_key)
        all_lines.append(marker)

    if pbar:
        pbar.close()
    return all_lines


_SALT_CHARS = 8
_SALT_ALPHABET = "0123456789abcdef"


def seed_salt(seed, prefix_index=0, attempt=0):
    """为 (seed, prefix_index) 生成确定性「随机」盐。

    【本地改动】把随机盐放在每条请求/每个公共前缀的最前面：
    * 同 seed + 同 prefix 序号 ⇒ 盐相同（预热文件与命中数据集共用同一份前缀）；
    * 不同 seed（或同 seed 下不同 prefix 序号）⇒ 从第一个字符就不同，
      即使挑到同一条 GSM8K 题库行，也不会跨 seed / 跨 prefix 命中缓存；
    * seed=0 是「不固定」语义，用系统随机源，每次运行不同。
    """
    try:
        seed_int = int(seed)
        prefix_int = int(prefix_index)
    except (TypeError, ValueError):
        seed_int, prefix_int = 0, 0
    if seed_int == 0:
        return "".join(random.SystemRandom().choice(_SALT_ALPHABET)
                       for _ in range(_SALT_CHARS))
    material = f"argus-prefix-salt:{seed_int}:{prefix_int}"
    if attempt:
        material += f":retry:{attempt}"
    digest = hashlib.sha256(material.encode("utf-8")).hexdigest()
    return digest[:_SALT_CHARS]


def _prefix_with_salt(tokenizer, prefix_text, target_len, seed, prefix_index,
                      attempt=0):
    """把 seed 盐拼到前缀最前面，并保持目标 token 长度不变。

    盐占用的 token 从前缀正文尾部等量扣掉，因此 repeat_rate 的「前缀占比」
    口径不变；target_len <= 0（repeat_rate=0）时不加盐，保持「没有公共前缀」。
    """
    if target_len <= 0:
        return ""
    salt_tokens = tokenizer.encode(seed_salt(seed, prefix_index, attempt),
                                  add_special_tokens=False)
    if not salt_tokens:
        salt_tokens = tokenizer.encode(str(seed), add_special_tokens=False)
    if len(salt_tokens) >= target_len:
        return tokenizer.decode(salt_tokens[:target_len], skip_special_tokens=True)
    body_tokens = tokenizer.encode(prefix_text, add_special_tokens=False) if prefix_text else []
    if not body_tokens:
        body_tokens = list(salt_tokens)
    need = target_len - len(salt_tokens)
    while len(body_tokens) < need:
        body_tokens = body_tokens * 2
    return tokenizer.decode(salt_tokens + body_tokens[:need], skip_special_tokens=True)


def _salted_prefixes(tokenizer, prefix_texts, target_len, seed):
    """给每个前缀加 seed 盐，并保证 prefix_num 个前缀文本互不相同。

    题库被复用时（prefix_num > GSM8K 行数），相同正文会再次出现；盐按前缀序号
    不同，理论上已能区分。这里再做一次 token 级去重校验，极小 prefix_len 下
    盐被截断导致碰撞时换重试盐（attempt），保证每个公共前缀仍可区分。
    """
    result = []
    if target_len <= 0:
        for index, text in enumerate(prefix_texts):
            result.append(_prefix_with_salt(tokenizer, text, target_len,
                                            seed, index))
        return result
    used = set()
    for index, text in enumerate(prefix_texts):
        for attempt in range(1000):
            candidate = _prefix_with_salt(tokenizer, text, target_len, seed,
                                          index, attempt=attempt)
            key = tuple(tokenizer.encode(candidate, add_special_tokens=False))
            if key not in used:
                used.add(key)
                result.append(candidate)
                break
        else:
            _dataset_failed(
                f"无法生成 {len(prefix_texts)} 个互不相同的前缀"
                f"（prefix_len={target_len} 太短，唯一前缀不足）")
    return result

def write_data(path, dataset, num):
    if num is not None:
        if len(dataset) < num:
            # 重复数据
            repeats = num // len(dataset)
            remainder = num % len(dataset)
            dataset = dataset * repeats + dataset[:remainder]
        else:
            # 截取数据
            dataset = dataset[:num]
    with open(path, "w", encoding="utf-8") as f:
        for item in dataset:
            f.write(json.dumps({"question": item, "answer": "none"}, ensure_ascii=False))
            f.write("\n")

def sample_target_length(rng, fixed_length, length_mean=None, length_std=None, length_min=None, length_max=None):
    """从高斯或均匀分布中采样目标长度"""
    fixed_length = max(1, int(fixed_length))
    has_gauss = (length_mean is not None) and (length_std is not None)
    has_range = (length_min is not None) and (length_max is not None)

    lo = 1 if length_min is None else max(1, int(length_min))
    hi = None if length_max is None else max(1, int(length_max))
    if hi is not None and lo > hi:
        lo, hi = hi, lo

    if has_gauss:
        mu = max(1, int(length_mean))
        sigma = max(0.0, float(length_std))
        val = mu if sigma == 0 else int(round(rng.gauss(mu, sigma)))
        if hi is not None:
            val = min(val, hi)
        val = max(lo, val)
        return max(1, val)

    if has_range:
        return rng.randint(lo, hi)

    return fixed_length


def _build_length_tag(input_len, length_mean, length_std, length_min, length_max):
    if (length_mean is not None) and (length_std is not None):
        tag = f"G{int(length_mean)}_{str(length_std).replace('.', 'd')}"
        if (length_min is not None) and (length_max is not None):
            tag += f"_C{int(length_min)}_{int(length_max)}"
        return tag
    if (length_min is not None) and (length_max is not None):
        return f"U{int(length_min)}_{int(length_max)}"
    return f"L{int(input_len)}"


def _truncate_or_pad_text(tokenizer, text, target_len):
    """将文本的 token 长度调整到 target_len（截断或重复填充）"""
    tokens = tokenizer.encode(text, add_special_tokens=False)
    if len(tokens) >= target_len:
        tokens = tokens[:target_len]
    else:
        repeat_times = (target_len + len(tokens) - 1) // len(tokens)
        tokens = (tokens * repeat_times)[:target_len]
    return tokenizer.decode(tokens, skip_special_tokens=True)


def create_multi_prefix_dataset(tokenizer_path: str, input_len: int, number: int, save_path, prefix_flag, dp, repeat_rate, seed, prefix_num,
                                length_mean=None, length_std=None, length_min=None, length_max=None):
    base_name = os.path.basename(os.path.normpath(tokenizer_path))
    # 【本地改动】清挑题记录 + 播种，两件事都放在**生成入口**而不是调用方：
    # 只要「同参数同 seed ⇒ 同一份数据集」这个承诺成立，Runner 与手跑都拿到同样的语义。
    # 记录不清 → 上一次跑过的前缀行这次挑不到（跨次累积，最终报「生成数据集失败」）；
    # RNG 不播 → GSM8K 挑题路径每次都不同（上游 --seed 管不到这里）。
    removed = prefix_env.reset_pick_state()
    if removed:
        logging.info(f"已清理挑题记录（keep_pick_state=false）：{', '.join(removed)}")
    prefix_env.seed_rng(seed)
    logging.info(f"数据集生成开始: seed={seed} input_len={input_len} number={number} "
                 f"prefix_flag={prefix_flag} prefix_num={prefix_num} repeat_rate={repeat_rate} "
                 f"dp={dp} save_path={save_path}")
    use_variable_length = (
        (length_mean is not None and length_std is not None)
        or (length_min is not None and length_max is not None)
    )

    # ========== 普通数据集（无前缀）==========
    if prefix_flag == 0:
        if use_variable_length:
            rng = random.Random(seed)
            real_lens = [max(1, int(sample_target_length(rng, input_len, length_mean, length_std, length_min, length_max))) for _ in range(number)]
            max_len = max(real_lens)
            # 先生成统一最大长度的文本池，再逐条截断
            long_texts = create_dataset(tokenizer_path, max_len, number, 0)
            if long_texts is None:
                _dataset_failed("变长普通数据集的文本池挑不出足够多的行")
            tokenizer = _load_tokenizer(tokenizer_path)
            dataset = []
            pbar = tqdm(total=number, desc="Truncating to variable lengths", unit="row") if tqdm else None
            for i, rl in enumerate(real_lens):
                adjusted = _truncate_or_pad_text(tokenizer, long_texts[i], rl)
                dataset.append(adjusted)
                if pbar:
                    pbar.update(1)
            if pbar:
                pbar.close()
            length_tag = _build_length_tag(input_len, length_mean, length_std, length_min, length_max)
            dataset_path = os.path.join(save_path, f'GSM8K-{length_tag}-num{number}-{base_name}.jsonl')
            write_data(dataset_path, dataset, number)
            return "", dataset_path
        else:
            dataset = create_dataset(tokenizer_path, input_len, number, 0)
            # 【本地改动】原来这里不判空：dataset=None 时 write_data() 里 len(None)
            # 直接 TypeError，报错看不出是「题库被挑空了」。
            if dataset is None:
                _dataset_failed("定长普通数据集挑不出足够多的行")
            dataset_path = os.path.join(save_path, f'GSM8K-in{input_len}-num{number}-{base_name}.jsonl')
            write_data(dataset_path, dataset, number)
            return "", dataset_path

    # ========== 前缀数据集 ==========
    if use_variable_length:
        return _create_prefix_dataset_variable(tokenizer_path, input_len, number, save_path, base_name, dp, repeat_rate, seed, prefix_num,
                                               length_mean, length_std, length_min, length_max)

    # -------- 定长前缀数据集（原有逻辑）--------
    prefix_len = int(input_len * repeat_rate)
    # 【本地改动】prefix_num 可以大于 GSM8K 行数：挑完所有不同行后允许复用行，
    # 每个前缀再由 seed 盐（按 prefix 序号/重试次数）保证互不相同。
    prefix_data = create_dataset(tokenizer_path, prefix_len, prefix_num, 1,
                                 allow_reuse=True)
    if prefix_data is None:
        _dataset_failed(f"前缀池为空，无法生成 {prefix_num} 条前缀")

    # 【本地改动】每个公共前缀最前面插入 (seed, prefix 序号) 决定的随机盐。
    # 预热文件与完整数据集都从这里取 prefix_data，所以同 seed 的两次生成
    # （分离式 warmup / hit）逐字节相同，且预热的前缀就是命中请求的前缀部分。
    tokenizer = _load_tokenizer(tokenizer_path)
    prefix_data = _salted_prefixes(tokenizer, prefix_data, prefix_len, seed)

    prefix_dataset = []
    for i in range(prefix_num):
        for j in range(dp):
            prefix_dataset.append(prefix_data[i])

    prefix_path = os.path.join(save_path, f'prefix-GSM8K-in{prefix_len}-num{dp*prefix_num}-{base_name}.jsonl')
    write_data(prefix_path, prefix_dataset, dp*prefix_num)
    if repeat_rate >= 1:
        dataset_path = os.path.join(save_path, f'GSM8K-in{prefix_len}-num{number}-{base_name}-repeatRate{repeat_rate}.jsonl')
        write_data(dataset_path, prefix_dataset, number)
        return prefix_path, dataset_path

    # 前缀后插入3个随机token
    uniq_token_set = generate_unique_tokens(tokenizer_path, seed, 3, number)
    # 后缀数据
    suffix_len = int(input_len - prefix_len - 3)
    suffix_dataset = create_dataset(tokenizer_path, suffix_len, number, 0)
    # 【本地改动】同上：后缀池挑空时给出带原因的失败退出，而不是拼接时 TypeError。
    if suffix_dataset is None:
        _dataset_failed(f"后缀池挑不出 {number} 条长度 {suffix_len} 的行")

    # 拼接完整数据集
    dataset = []
    data_len = 0
    pbar = tqdm(total=number, desc="Stitching dataset", unit="row") if tqdm else None
    while data_len < number:
        single_data = prefix_data[data_len % prefix_num] + uniq_token_set[data_len] + suffix_dataset[data_len]
        dataset.append(single_data)
        data_len += 1
        if pbar:
            pbar.update(1)
    if pbar:
        pbar.close()

    dataset_path = os.path.join(save_path, f'GSM8K-in{input_len}-num{number}-{base_name}-repeatRate{repeat_rate}.jsonl')
    write_data(dataset_path, dataset, number)

    return prefix_path, dataset_path


def _create_prefix_dataset_variable(tokenizer_path, input_len, number, save_path, base_name, dp, repeat_rate, seed, prefix_num,
                                    length_mean, length_std, length_min, length_max):
    """变长前缀数据集生成：预采样长度 → 前缀池 → 逐条截断前缀/后缀并拼接"""
    rng = random.Random(seed)

    # 预采样每条数据的实际长度和公共前缀长度
    real_lens = [max(1, int(sample_target_length(rng, input_len, length_mean, length_std, length_min, length_max))) for _ in range(number)]
    common_lens = [max(0, min(rl, int(round(rl * repeat_rate)))) for rl in real_lens]
    max_common_len = max(common_lens) if common_lens else 0

    # 生成前缀池（统一最大公共长度，后续逐条截断）
    prefix_data = []
    if max_common_len > 0:
        prefix_data = create_dataset(tokenizer_path, max_common_len, prefix_num, 1,
                                     allow_reuse=True)
        if prefix_data is None:
            _dataset_failed(f"变长前缀池为空，无法生成 {prefix_num} 条前缀")
    else:
        prefix_data = [""] * prefix_num

    # 【本地改动】变长前缀同样在最前面插入 seed 盐（按 prefix 序号区分），
    # 后续逐条截断到 cl 时盐在最前面会被保留。
    tokenizer = _load_tokenizer(tokenizer_path)
    prefix_data = _salted_prefixes(tokenizer, prefix_data, max_common_len, seed)

    # 写前缀文件
    prefix_dataset = []
    for i in range(prefix_num):
        for j in range(dp):
            prefix_dataset.append(prefix_data[i])
    prefix_path = os.path.join(save_path, f'prefix-GSM8K-in{max_common_len}-num{dp*prefix_num}-{base_name}.jsonl')
    write_data(prefix_path, prefix_dataset, dp*prefix_num)
    if repeat_rate >= 1:
        dataset_path = os.path.join(save_path, f'GSM8K-in{max_common_len}-num{number}-{base_name}-repeatRate{repeat_rate}.jsonl')
        write_data(dataset_path, prefix_dataset, number)
        return prefix_path, dataset_path

    # 生成唯一 token 集合（每组3个不同token）
    uniq_token_set = generate_unique_tokens(tokenizer_path, seed, 3, number)

    # 后缀池：生成最大后缀长度，逐条截断
    max_suffix_len = max(rl - cl - 3 for rl, cl in zip(real_lens, common_lens))
    if max_suffix_len < 1:
        max_suffix_len = 1
    suffix_pool = create_dataset(tokenizer_path, max_suffix_len, number, 0)
    if suffix_pool is None:
        _dataset_failed(f"变长后缀池挑不出 {number} 条长度 {max_suffix_len} 的行")

    # 逐条拼接
    dataset = []
    pbar = tqdm(total=number, desc="Stitching dataset (variable)", unit="row") if tqdm else None
    for idx in range(number):
        rl = real_lens[idx]
        cl = common_lens[idx]
        suffix_len_needed = max(0, rl - cl - 3)

        # 前缀截断
        prefix_text = prefix_data[idx % prefix_num]
        if cl > 0 and prefix_text:
            prefix_text = _truncate_or_pad_text(tokenizer, prefix_text, cl)
        else:
            prefix_text = ""

        # 后缀截断
        suffix_text = suffix_pool[idx]
        if suffix_len_needed > 0 and suffix_text:
            suffix_text = _truncate_or_pad_text(tokenizer, suffix_text, suffix_len_needed)
        else:
            suffix_text = ""

        single_data = prefix_text + uniq_token_set[idx] + suffix_text
        dataset.append(single_data)

        if pbar:
            pbar.update(1)
    if pbar:
        pbar.close()

    length_tag = _build_length_tag(input_len, length_mean, length_std, length_min, length_max)
    dataset_path = os.path.join(save_path, f'GSM8K-{length_tag}-num{number}-{base_name}-repeatRate{repeat_rate}.jsonl')
    write_data(dataset_path, dataset, number)

    logging.info(f"  max_common_len={max_common_len}, max_suffix_len={max_suffix_len}")
    logging.info(f"  avg_hit_ratio={sum(c / r for c, r in zip(common_lens, real_lens)) / len(real_lens):.2%}")

    return prefix_path, dataset_path

def parse_prefix_ratio(r: str) -> float:
    """
    "50%" -> 0.5, "0.5" -> 0.5, "0.500" -> 0.5
    【本地改动（issue #233）】裸数 >1 视为百分数："90" -> 0.9——比率 >1 没有别的
    合法含义，用户写 90 就是指 90%（此前每个并发点各炸一次裸 traceback）。
    """
    r = str(r).strip()
    if r.endswith("%"):
        v = float(r[:-1]) / 100.0
    else:
        v = float(r)
        if v > 1.0:
            v = v / 100.0
    if not (0.0 <= v <= 1.0):
        raise ValueError("prefix-ratio 必须在 [0,1] 区间、[1,100] 裸百分数或 [0%,100%]")
    return v

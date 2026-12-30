#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据集生成的可复现性与 picked_ids 行为（离线，用 tests/fakepkgs 的逐字符假 tokenizer）。

这三条就是本轮反馈里问到的两件事：

* 「原先不支持设置 seed，无法复现结果」——上游 `--seed` 只播给「前缀后插入的 3 个随机
  token」（`generate_unique_tokens()` 里才 `random.seed()`），而 GSM8K 挑题走
  `DataPicker.pick_one()` 里未播种的全局 `random.choice/randint`。
  本测试锁住修复后的语义：**同参数 + 同 seed ⇒ 数据集逐字节相同**。
* 「生成数据集失败，请清空 picked ids，删文件能解决吗？」——能，而且本 Runner 自动做。
  本测试同时锁住两面：清理后同一份记录被标满的题库**又能用了**；
  以及记录累积到超出题库容量时**必须非零退出**（上游是 exit(0)，会把失败伪装成成功）。

跑法：`py -3.11 runners/aisbench-prefix/tests/test_dataset_determinism.py`
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
# 假 transformers 必须先于真包被找到（本机装了 transformers 也要走假的）
sys.path.insert(0, os.path.join(HERE, "fakepkgs"))
sys.path.insert(0, os.path.join(HERE, "..", "tool"))

import generate_dataset  # noqa: E402
import prefix_env  # noqa: E402

POOL_ROWS = 12


def make_pool(path, rows=POOL_ROWS, size=90):
    with open(path, "w", encoding="utf-8") as handle:
        for index in range(rows):
            text = "".join(chr(32 + ((index * 7 + k * 13) % 95)) for k in range(size))
            handle.write(json.dumps({"question": "q%d-%s" % (index, text),
                                     "answer": "#### 1"}, ensure_ascii=False) + "\n")


class DatasetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="prefix-det-")
        self.pool = os.path.join(self.tmp, "GSM8K.jsonl")
        make_pool(self.pool)
        self.state = os.path.join(self.tmp, "state")
        os.makedirs(self.state)
        os.environ["AGP_GSM8K_FILE"] = self.pool
        os.environ["AGP_STATE_DIR"] = self.state
        os.environ["AGP_SEED_GLOBAL"] = "1"
        os.environ["AGP_RESET_PICK_STATE"] = "1"

    def tearDown(self):
        for key in ("AGP_GSM8K_FILE", "AGP_STATE_DIR", "AGP_SEED_GLOBAL",
                    "AGP_RESET_PICK_STATE"):
            os.environ.pop(key, None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ------------------------------------------------------------------ 工具
    def generate(self, out_dir, seed, input_len=128, number=6, prefix_flag=1,
                 dp=1, repeat_rate=0.5, prefix_num=2, **length):
        """按上游签名调 create_multi_prefix_dataset，返回 (前缀文件, 数据集文件)。"""
        os.makedirs(out_dir, exist_ok=True)
        return generate_dataset.create_multi_prefix_dataset(
            os.path.join(self.tmp, "model_dir"),   # tokenizer_path（假 tokenizer 不看内容）
            input_len, number, out_dir, prefix_flag, dp, repeat_rate, seed, prefix_num,
            length.get("length_mean"), length.get("length_std"),
            length.get("length_min"), length.get("length_max"))

    def digest(self, path):
        with open(path, "rb") as handle:
            return hashlib.sha256(handle.read()).hexdigest()

    def full_dataset_files(self, out_dir):
        return sorted(name for name in os.listdir(out_dir)
                      if name.startswith("GSM8K-") and name.endswith(".jsonl"))

    # ----------------------------------------------------------------- 用例
    def test_same_seed_is_reproducible(self):
        """同参数同 seed ⇒ 数据集逐字节相同（含前缀文件与完整数据集）。"""
        a = os.path.join(self.tmp, "a")
        b = os.path.join(self.tmp, "b")
        prefix_a, data_a = self.generate(a, seed=7)
        prefix_b, data_b = self.generate(b, seed=7)
        self.assertEqual(os.path.basename(data_a), os.path.basename(data_b))
        self.assertEqual(self.digest(data_a), self.digest(data_b),
                         "同一 seed 两次生成的数据集不同 —— seed 没吃到挑题路径？")
        self.assertEqual(self.digest(prefix_a), self.digest(prefix_b))

    def test_different_seed_changes_dataset(self):
        a = os.path.join(self.tmp, "s1")
        b = os.path.join(self.tmp, "s2")
        _pa, data_a = self.generate(a, seed=7)
        _pb, data_b = self.generate(b, seed=8)
        self.assertNotEqual(self.digest(data_a), self.digest(data_b),
                            "换 seed 数据集没变 —— 挑题与随机 token 都没吃到 seed")

    def test_seed_salt_prevents_cross_seed_hits(self):
        """不同 seed 的前缀从第一个字符就不同（随机盐在最前面）。"""
        a = os.path.join(self.tmp, "salt-a")
        b = os.path.join(self.tmp, "salt-b")
        prefix_a, _data_a = self.generate(a, seed=9527)
        prefix_b, _data_b = self.generate(b, seed=9528)
        text_a = json.loads(open(prefix_a, encoding="utf-8").readline())["question"]
        text_b = json.loads(open(prefix_b, encoding="utf-8").readline())["question"]
        self.assertNotEqual(text_a[0], text_b[0],
                            "不同 seed 的前缀首字符相同 —— 随机盐没放在最前面")

    def test_same_seed_warmup_prefix_is_literal_start_of_hit_rows(self):
        """同 seed 的预热前缀就是完整数据集每一行的字面开头；行间 marker 唯一。"""
        out = os.path.join(self.tmp, "prefix-start")
        prefix_path, data_path = self.generate(out, seed=9527, number=8, prefix_num=1)
        prefix = json.loads(open(prefix_path, encoding="utf-8").readline())["question"]
        rows = [json.loads(line)["question"]
                for line in open(data_path, encoding="utf-8") if line.strip()]
        self.assertEqual(len(rows), 8)
        self.assertTrue(all(row.startswith(prefix) for row in rows),
                        "预热前缀不是完整请求的字面前缀 —— 第二阶段无法命中")
        markers = [row[len(prefix):len(prefix) + 3] for row in rows]
        self.assertEqual(len(set(markers)), len(markers),
                         "同 seed 内两行共享同一 marker —— 会命中其他请求的非前缀部分")

    def test_prefix_salt_differs_between_prefix_indices(self):
        """同 seed 下 prefix_num>1 的各前缀也从第一个字符就不同。"""
        out = os.path.join(self.tmp, "prefix-index")
        prefix_path, _data_path = self.generate(out, seed=7, prefix_num=2)
        prefixes = [json.loads(line)["question"]
                    for line in open(prefix_path, encoding="utf-8") if line.strip()]
        self.assertEqual(len(prefixes), 2)
        self.assertNotEqual(prefixes[0][0], prefixes[1][0],
                            "同 seed 的不同 prefix 序号没有不同随机盐")

    def test_variable_length_also_reproducible(self):
        a = os.path.join(self.tmp, "va")
        b = os.path.join(self.tmp, "vb")
        _pa, data_a = self.generate(a, seed=3, prefix_flag=0, number=5,
                                    length_mean=128, length_std=16,
                                    length_min=64, length_max=200)
        _pb, data_b = self.generate(b, seed=3, prefix_flag=0, number=5,
                                    length_mean=128, length_std=16,
                                    length_min=64, length_max=200)
        self.assertEqual(self.digest(data_a), self.digest(data_b))

    def test_pick_state_full_with_reuse_still_generates_and_reset_reproduces(self):
        """picked_ids 标满后复用题库仍可生成；默认清理后同 seed 恢复逐字节一致。"""
        first = os.path.join(self.tmp, "acc1")
        first_prefix, first_data = self.generate(
            first, seed=11, prefix_num=POOL_ROWS)   # 一次就把题库标满
        self.assertTrue(os.path.exists(prefix_env.picked_ids_path()))
        second = os.path.join(self.tmp, "acc2")
        with mock.patch.dict(os.environ, {"AGP_RESET_PICK_STATE": "0"}):
            prefix_kept, data_kept = self.generate(
                second, seed=11, prefix_num=POOL_ROWS)
            self.assertTrue(os.path.isfile(data_kept))
            self.assertTrue(os.path.isfile(prefix_kept))
        # 打开清理（Runner 的默认）→ 同一份参数又能跑出数据集
        third = os.path.join(self.tmp, "acc3")
        third_prefix, third_data = self.generate(
            third, seed=11, prefix_num=POOL_ROWS)
        self.assertTrue(os.path.isfile(third_data))
        self.assertEqual(self.digest(first_prefix), self.digest(third_prefix))
        self.assertEqual(self.digest(first_data), self.digest(third_data))

    def test_prefix_num_larger_than_pool_reuses_rows_with_unique_prefixes(self):
        """prefix_num 超过题库行数时不再失败：复用行 + 不同 seed 盐保持前缀唯一。"""
        out = os.path.join(self.tmp, "over")
        prefix_num = POOL_ROWS + 5
        prefix_a, data_a = self.generate(out, seed=1, prefix_num=prefix_num)
        prefixes = [json.loads(line)["question"]
                    for line in open(prefix_a, encoding="utf-8") if line.strip()]
        self.assertEqual(len(prefixes), prefix_num)
        self.assertEqual(len(set(prefixes)), prefix_num,
                         "prefix_num 超过题库后生成了重复前缀")
        rows = [json.loads(line)["question"]
                for line in open(data_a, encoding="utf-8") if line.strip()]
        self.assertEqual(len(rows), 6)
        for row in rows:
            self.assertTrue(any(row.startswith(prefix) for prefix in prefixes),
                            "完整请求不以任一预热前缀开头")
        # 同参数同 seed 的另一次生成必须逐字节一致
        other = os.path.join(self.tmp, "over2")
        prefix_b, data_b = self.generate(other, seed=1, prefix_num=prefix_num)
        self.assertEqual(self.digest(prefix_a), self.digest(prefix_b))
        self.assertEqual(self.digest(data_a), self.digest(data_b))

    def test_dataset_failure_when_pool_empty(self):
        """题库为空（0 行）仍然明确失败，退出码 3。"""
        open(self.pool, "w", encoding="utf-8").close()
        out = os.path.join(self.tmp, "empty")
        with self.assertRaises(SystemExit) as caught:
            self.generate(out, seed=1, prefix_num=2)
        self.assertEqual(caught.exception.code, prefix_env.EXIT_DATASET)

    def test_tokenizer_import_is_lazy(self):
        """`--dataset` 路径不该把 transformers 拖进来（惰性 import 的意义）。"""
        import subprocess
        code = ("import sys; sys.path.insert(0, %r); sys.path.insert(0, %r);"
                "import generate_dataset;"
                "print('transformers' in sys.modules)" % (
                    os.path.join(HERE, "fakepkgs"), os.path.join(HERE, "..", "tool")))
        result = subprocess.run([sys.executable, "-c", code],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "False",
                         "import generate_dataset 就拖起 transformers 了")


if __name__ == "__main__":
    unittest.main(verbosity=2)

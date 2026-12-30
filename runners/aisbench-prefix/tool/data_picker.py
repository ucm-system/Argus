import json
import random
import os


class DataPicker:
    def __init__(self, jsonl_file, record_file="picked_ids.txt", prefix_flag=0,
                 allow_reuse=False, auto_save=True):
        """
        初始化挑选器

        Args:
            jsonl_file: GSM8K数据集文件路径
            record_file: 记录已挑选数据编号的文件路径
            allow_reuse: 【本地改动】prefix_flag=1 且题库已挑空时，允许从全部行
                中随机复用（prefix_num 可以大于 GSM8K 行数）；默认 False 保持
                上游「挑空返回 None」的行为
            auto_save: 【本地改动】每次挑题后立刻重写 picked_ids.txt（上游行为）；
                批量生成时传 False，循环结束调用 save() 一次落盘，避免 O(n²) 写盘
        """
        self.jsonl_file = jsonl_file
        self.record_file = record_file
        self.total_lines = self._count_lines()
        self.picked_ids = self._load_picked_ids()
        self.prefix_flag = prefix_flag
        self.allow_reuse = allow_reuse
        self.auto_save = auto_save
        self._questions = None
        self._unpicked = None
        self._dirty = False

    def _count_lines(self):
        """统计jsonl文件总行数"""
        with open(self.jsonl_file, 'r', encoding='utf-8') as f:
            return sum(1 for _ in f)

    def _load_picked_ids(self):
        """加载已挑选的编号记录"""
        if os.path.exists(self.record_file):
            with open(self.record_file, 'r', encoding='utf-8') as f:
                return set(int(line.strip()) for line in f if line.strip())
        return set()

    def _save_picked_ids(self):
        """保存已挑选的编号记录"""
        with open(self.record_file, 'w', encoding='utf-8') as f:
            for pid in sorted(self.picked_ids):
                f.write(f"{pid}\n")

    def get_unpicked_ids(self):
        """获取所有未被挑选过的编号"""
        if self._unpicked is None:
            self._unpicked = sorted(set(range(self.total_lines)) - self.picked_ids)
        return list(self._unpicked)

    def save(self):
        """落盘待保存的 pick 记录（auto_save=False 时由调用方在结束时调用）。"""
        if self._dirty:
            self._save_picked_ids()
            self._dirty = False

    def _mark_dirty(self):
        self._dirty = True
        if self.auto_save:
            self.save()

    def pick_one(self):
        """
        随机挑选一条数据

        Returns:
            挑选的数据内容，如果没有未挑选的数据则返回None
        """

        # 获取可选的编号列表
        if self.total_lines <= 0:
            return None
        if self.prefix_flag == 1:
            # 不重复模式：从未挑选的编号中选择
            available_ids = self.get_unpicked_ids()
            if available_ids:
                # 随机选择一个未挑选的编号
                selected_id = random.choice(available_ids)
                # 记录已挑选的编号
                self.picked_ids.add(selected_id)
                if self._unpicked is not None:
                    try:
                        self._unpicked.remove(selected_id)
                    except ValueError:
                        pass
                self._mark_dirty()
            elif self.allow_reuse and self.total_lines > 0:
                # 【本地改动】题库行数不足时复用全部行：前面的行仍然先各挑一次，
                # 之后从全题库随机选择（seed 控制，仍可复现）。生成 dataset 时
                # 每个 prefix 序号还会加不同的 seed 盐，所以前缀文本仍互不相同。
                selected_id = random.randint(0, self.total_lines - 1)
            else:
                return None
        else:
            # 可重复模式：从所有编号中随机选择，不记录编号
            selected_id = random.randint(0, self.total_lines - 1)

        # 读取对应编号的数据（【本地改动】整库缓存在内存里，反复挑题不再每行重读文件）
        if self._questions is None:
            with open(self.jsonl_file, 'r', encoding='utf-8') as f:
                self._questions = [json.loads(line)['question']
                                   for line in f if line.strip()]
        return self._questions[selected_id]

    # def reset(self):
    #     """重置记录（清空已挑选记录）"""
    #     self.picked_ids.clear()
    #     self._save_picked_ids()

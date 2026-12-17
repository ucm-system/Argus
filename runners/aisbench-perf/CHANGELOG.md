# aisbench-perf 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 3.0.4（2026-12-17）

- AISBench / prefix 子进程统一走共享进度适配器 `argus_progress.py`：tqdm 的 CR/ANSI 光标重绘由适配器折算成 `$AG_OUTPUT_DIR/.argus-progress.json` 当前帧（最多 4 Hz），stdout 只输出普通日志与最终进度行，不再把每个 revision 变成一行历史日志；原始输出仍追加进 `ds_log`。
- 保留超时与进程组终止语义；在 3.0.3 的数据集路径调整之上继续，`version` / `image` tag 升到 3.0.4。

## 3.0.3（2026-12-17）

- 跟随平台 `argus-dataset` 卷的新挂载布局：NFS 导出根 `/private` 挂到容器内 `/mnt/private`，原先 `/data` 下的内容位于卷内 `dataset/` 子目录，即 `/mnt/private/dataset`。
- `DEFAULTS["datasets_dir"]` 与 `runner.yaml` 的 `datasets_dir` 默认值/示例改为 `/mnt/private/dataset/aisbench_configs/datasets`；`infer_datasets_root` 对 `.../aisbench_configs/datasets` 推导出 `/mnt/private/dataset`（旧 `/data` 路径仍按同一规则兼容）。
- `resolve_datasets_root` / `check_datasets_root` 的候选根加入新的默认数据根 `/mnt/private/dataset`，保留旧挂载 `/data` 与 `/benchmark` 作为兼容回退；预检错误提示、README、Dockerfile 注释与测试同步。
- 版本升至 3.0.3；新镜像由下一次 Runner 发布流水线构建。

## 3.0.2（2026-12-17）

- JSONL 输入语义改为**每个非空行 = 一个独立实验组**：空行与 `#` 开头的注释行跳过（行号按原文件 1-based），每条记录独立套默认值、独立归一化/校验，互不覆盖；所有记录先全部解析/校验再执行，任一记录非法退出码 2 + `VALIDATION_ERROR`（消息带输入行号、组号与字段）。CLI `--mode` 覆盖所有组的模式。
- 多组独立运行 `run_perf_mode` / `run_prefix_mode`：多组产物隔离到 `perf_out/g<N>/`、`prefix_out/g<N>/`、`logs/g<N>/`，显式 `work_path` 按组落到 `<work_path>/g<N>/`；单组保持现有路径。组间失败不互相中止：某组失败/无指标记入 notes 继续其余组，至少一组有指标则整体 succeeded；全部失败按 `RUNNER_TIMEOUT` / `RUNNER_NONZERO_EXIT` / `RUNNER_ERROR` / `RESULT_MISSING` 选取错误码。
- metrics 每组都带 `labels.group`（输入记录组号，1-based 整数；单组也带）；prefix 原「轮次序号」维度改用 `labels.round`（字符串），`labels.point` 仍为 `r<轮>p<阶段>`，避免与记录组冲突并保证 `(name, statistic, labels)` 唯一。
- 新增输出根目录 `result.csv`：汇总 perf 与 prefix 所有组的指标长表（`group, input_line, mode, dataset, round, point, phase, metric, statistic, value, unit, sample_size, status`）；`aisbench_result.csv`、`prefix_bench_result.csv` 首列新增 `group`，`prefix_bench_result.jsonl` 每行新增 `group` 字段。产物清单排除根目录 `result.csv` / `result.html` 避免重复登记，各组原始产物照常登记（300 条上限、相对路径、只收普通文件）。
- 多组输入时 `workload` 增加 `group_count` / `groups` 摘要（单组 workload 键不变）；`runner.yaml`（description 面向使用者同步多行语义与产物）与 `run.sh` 的版本/镜像 tag 升至 **3.0.2**，运行期版本缺省常量同步；README 同步。
- 超时清理补齐：POSIX 下同时终止跨会话的孙进程（prefix_bench 以 `start_new_session=True` 起 ais_bench，原先只杀父进程组会留下孤儿）；离线冒烟在本机缺 `transformers` 时借用同仓 aisbench-prefix 测试的逐字符假 tokenizer 包跑通 prefix 用例。

## 3.0.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 3.0.0 升到 3.0.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 3.0.0）

用 AISBench 量一个已在线的 OpenAI 兼容推理服务的**性能**，并在 **UCM 前缀缓存**
场景下给出前缀缓存命中率。一个 Runner 覆盖旧平台两条流水线：

| mode | 旧平台来源 | 干什么 |
|---|---|---|
| `perf`（默认） | `K8s-AISBench-Test` 的 `TEST_TYPE=perf` | 对输入给的每个数据集跑 `ais_bench --mode perf --summarizer default_perf`，产出 TTFT/TPOT/E2E 与各类吞吐 |
| `prefix` | `K8s-Prefix-AISBench-Test` | 调 `prefix_bench.py`（vendored 在 tool/），纯随机 token 前缀数据集 + 两阶段（warmup → full）+ `/metrics` 差分，产出命中率 |

两条路径的公共口径：
  - 被测地址 / 模型名 / 权重路径是**公共参数**（§5.4.1），由平台以
    AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH 注入，**不进输入文件**；
  - **AG_MODEL_PATH 是硬要求**：两条路径都要 load_tokenizer（生成前缀数据集 / 算 token 数），
    缺了或路径不存在会在跑完压测后才报错，白烧几分钟——所以本 Runner 提前拦下并给
    VALIDATION_ERROR；
  - 数据集配置目录由 **Execution Profile 挂载**提供（默认 `/data/aisbench_configs/datasets`：
    chart 把 dataset 卷挂在 `/data`，对应旧平台 `aisbench_configs/datasets/**/*.py` 那一份内容；
    `/benchmark/ais_bench/datasets` 仅作旧平台兼容路径）；
  - 数据集名必须是**配置名**（`<datasets_dir>` 下 `**/<名字>.py`），不是数据集目录名：
    `gsm8k` 会报 `UTILS-MATCH-001 match config file failed`，正确写法是
    `gsm8k_gen_0_shot_cot_str`（`<数据集>_<变体>_<shot>_<cot>`）；
  - **不改镜像里的文件**：旧实现用 `sed -i` 就地改 `vllm_api_stream_chat.py`，平台
    只读根文件系统下不可行；这里每次运行在产物目录下生成临时模型配置，用
    `--config-dir` 交给 ais_bench，跑完作为产物留档可审计。

本 Runner 只回答「这套服务在这个负载下的性能与命中率是多少」，**不判定达标与否**——
阈值由下游消费 `metrics` 自行比较。

相对旧实现的四处修正：
  1. **工具失败不再被吞**：旧流水线 `ais_bench ... | tee` 取的是 tee 的退出码，
     ais_bench 崩了也返回 0；`prefix_bench.py` 更是失败只 warn 然后 exit 0。现在
     `bash -o pipefail` + 逐轮比对退出码，失败必然反映到 Runner 退出码（§5.8）。
  2. **单数据集/单轮失败不吞整轮**：旧流水线任一数据集失败即整轮红、前面已出的数作废；
     现在按 `on_failure: continue` 逐个跑，失败的记进 `notes`，其余照常产出。
  3. **缺数不编数**：`prefix_bench.py` 上游在「`/metrics` 抓不到」与「queries=0」两种
     「不知道」的情况下都返回 `0.0`，会让「命中率 0%」这种结论凭空出现；性能指标缺省
     值也写成 `-1` 这种合法数值。现在缺值一律不出指标，原因进 `notes`（§5.9 / D-74）。
  4. **多轮指标不串台**：上游 `tee aisbench.log` 追加而解析读整个文件，第 2 轮的 warmup
     会读到第 1 轮 full 的数字。现在每次执行前截断日志。

不做 Merge / Mongo 推送：旧平台的 `--merge-ds` 与 Mongo 写入是平台侧职责；Argus 的产物
契约是 `AG_OUTPUT_DIR` 三选一（D-74），Runner 不向任何外部系统写数据。

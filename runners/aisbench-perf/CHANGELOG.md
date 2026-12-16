# aisbench-perf 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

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

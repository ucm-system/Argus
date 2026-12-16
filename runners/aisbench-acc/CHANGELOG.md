# aisbench-acc 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 3.0.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 3.0.0 升到 3.0.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 3.0.0）

用 AISBench（ais_bench）对一个已在线的 OpenAI 兼容服务做**精度评测**：逐个数据集跑
generate/ppl，解析各场景得分，产出跨数据集可比的精度结果。迁移自旧平台
（Jenkins `K8s-AISBench-Test` + `TEST_TYPE=acc`），按 Argus 的 Runner 契约重写，
**不复用**仓库里已有的 aisbench-prefix / aisbench-sla 实现。

一次 Task 跑哪些数据集由输入文件给（`datasets` 数组，元素是 ais_bench 数据集配置名，
如 `gsm8k_gen_0_shot_cot_str`），逐个串行执行、每个数据集单独一份 ais_bench 输出目录。
与旧平台一致的口径：
  - 数据集配置目录由**容器挂载**提供，默认 `/data/aisbench_configs/datasets`
    （chart 的统一共享挂载把 dataset 卷挂到 `/data`；对应旧流水线
    `aisbench_configs/datasets/**/*.py` 那一份内容）。`/benchmark/ais_bench/datasets`
    是旧平台兼容路径（镜像内默认是空目录），需要时用 `datasets_dir` 显式覆盖；
  - 数据集名必须是**配置名**（`<datasets_dir>` 下 `**/<名字>.py`），不是数据集目录名：
    `gsm8k` 会报 `UTILS-MATCH-001 match config file failed`，正确写法是
    `gsm8k_gen_0_shot_cot_str`（`<数据集>_<变体>_<shot>_<cot>`）；
  - 被测地址、模型名、权重路径是公共参数（§5.4.1），由平台以
    AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH 注入，**不进输入文件**；
  - ais_bench 的模型配置**不改镜像里的文件**（旧实现用 sed 就地改，只读根文件系统下不可行）：
    每个数据集在 `$AG_OUTPUT_DIR/acc_out/ds_<i>/` 下生成一份临时模型配置，用
    `--config-dir` 交给 ais_bench，跑完作为产物留档可审计。

本 Runner 只回答「这套服务在各数据集上的精度分数是多少」，**不判定达标与否**——阈值由
下游消费 `metrics`（`unit=score`，`labels.dataset` 区分场景）自行比较。

**不要用内置 mock-llm 出精度**：它返回固定/随机文本，判分必然不对（OpenICLEval 会失败或
分数全空），这是预期行为，不是 Runner 坏了。mock-llm 只适合验证链路（能起、能跑、能出
summary 文件）；真实精度需要接真实推理服务。

相对旧实现的四处修正：
 1. **数据集配置缺失提前报错**：ais_bench 找不到配置会在跑完模型加载后才失败，白烧一次
    权重加载；现在预检配置目录并直接 `VALIDATION_ERROR`（退出码 2）。
 2. **单数据集失败不吞整轮**：旧流水线任一数据集失败即整轮红、前面已得分的场景全部作废；
    现在按 `on_failure: continue` 逐个跑，失败的数据集记进 `notes`，其余分数照常产出。
 3. **分数从结构化产物解析**：旧实现靠人看日志；现在读 ais_bench 的 `results/*.json` /
    汇总 CSV，解析不到的项写 `null` 并说明原因，**不编数**（不用默认哨兵值）。
 4. **不做 Merge/Mongo 推送**：旧平台的 `--merge-ds` 与 Mongo 写入是平台侧职责；
    Argus 的产物契约是 `AG_OUTPUT_DIR` 三选一（D-74），Runner 不向外写任何东西。

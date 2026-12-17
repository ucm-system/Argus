# aisbench-acc / perf / sla 测试设计 Skill：数据集、负载与结果有效性

面向用 `aisbench-acc`、`aisbench-perf`、`aisbench-sla` 做推理服务评测的设计者与排障者，按 `aisbench-acc@3.0.4`、`aisbench-perf@3.0.4`、`aisbench-sla@0.8.6` 的 `runner.yaml` 与 Runner README 整理。**强制校验以 `runner.yaml`、平台提交校验和 Runner 实现为准，本 Skill 只给建议**；冲突时以 Runner 目录和设计文档为准。

## 适用范围与强制边界

| Runner | 回答的问题 | 运行要点 |
|---|---|---|
| `aisbench-acc` 3.0.4 | “这个模型在这批题上答对了多少”（精度） | JSONL，每行独立实验组；按 `datasets` 逐个串行评测；只报告精度指标，不判断是否达标；`on_failure: continue`；`endpoint_exclusive: false` |
| `aisbench-perf` 3.0.4 | “这套服务在这个负载下性能/吞吐/前缀缓存命中率是多少” | JSONL，每行可选 `mode: perf`（默认）或 `prefix`；`perf` 用 `datasets`，`prefix` 用 `rounds`；只报告指标，不判断是否达标；`endpoint_exclusive: true` |
| `aisbench-sla` 0.8.6 | “给定负载形态与延迟约束，最多能扛几并发、最高吞吐是多少” | JSONL，每行独立实验组且自带 `sla` 与 `work_path`；Runner 不替你判断业务目标是否“好”，SLA 约束只用于搜索可行边界；`endpoint_exclusive: true` |

- 三者都**不部署服务**：被测服务必须已经在线（Task 里先 `genet-deploy` / `mock-deploy`，或使用已有服务）。三个 Runner 都是 `role: test`，单个数据集/组失败不会中止其余组；测试执行成功与业务达标是两件事。
- 公共参数由平台注入：`AG_SERVED_URL`、`AG_SERVED_MODEL_NAME`、`AG_MODEL_PATH`。**不要写进业务 JSONL**。`AG_MODEL_PATH` 是硬要求：ais_bench 要用它加载 tokenizer；缺失或不可访问时三个 Runner 都会在开跑前报 `VALIDATION_ERROR`（退出 2）。`ENDPOINT_API_KEY` 是可选的 Task 级 secret，只经环境变量注入，不进输入、不进 argv。
- 平台只校验类型与 `required` 字段；取值范围、枚举、`mode` 条件必填等由 Runner 在提交预检时执行。输入是**多行 JSONL 时先整体解析、校验全部记录，任一行非法则退出 2 且一组都不执行**；不要用坏行做“跳过这一组”。`on_failure: continue` 只覆盖运行期单组/单数据集失败。

## 三者怎么选与组合

- 选 **acc**：要回答题目正确性、比较模型/权重、验证评测数据与判分链路。选 **perf**：要延迟/吞吐数据，或 `mode: prefix` 的前缀缓存命中率。选 **sla**：要 SLA 约束下的最大可行并发/吞吐边界，而不是单点性能数字。
- 推荐顺序：先保证服务可用并做小流量冒烟；用 `aisbench-acc` 确认结果正确性；用 `aisbench-perf` 在固定负载下量性能和前缀命中；需要容量结论时再用 `aisbench-sla` 搜索边界。精度异常时，单独的 perf/sla 数字不能证明服务可用。
- **perf/sla 必须以独占方式测量**：它们会压满目标服务；与其它测量并行会让吞吐被摊薄、延迟被抬高，prefix 命中率还会被邻居的 KV cache 状态污染。`acc` 声明非独占（分数主要受模型输出影响），但耗时可能被并行流量拉长。
- 同一 Task 的多行输入可以按组做参数扫描或阈值对比（组之间顺序执行、产物隔离）；每组独立套默认值，不继承上一行。公共的 URL、模型名、`AG_MODEL_PATH` 仍是全局的。

## 公共前置与数据集/路径约定

- **数据集名是配置名，不是目录名**：`datasets` 的元素必须对应 `<datasets_dir>/**/<名字>.py`。例如 `gsm8k_gen_0_shot_cot_str` 是完整配置名；只写 `gsm8k` 会报 `UTILS-MATCH-001 match config file failed`。
- **后缀的含义**：`_gen_0_shot_cot_str` 等后缀表示具体的数据集配置变体（生成方式、shot、CoT 等由配置文件定义），不是题目目录名。对 perf 而言，`_perf` 后缀**不是必要条件**：runner.yaml/README 实测 `gsm8k_gen_0_shot_cot_str` 和带 `_perf` 的变体都能用 `--mode perf`；最终以 `<datasets_dir>` 下实际存在的配置名为准，不要凭后缀猜。
- **配置目录与数据根目录分开**：`datasets_dir` 默认 `/mnt/private/dataset/aisbench_configs/datasets`（共享存储挂载，目录里要有 `*.py` 配置）；`datasets_root` 是真实数据根，默认 `/mnt/private/dataset`。ais_bench 会在数据根下拼接 `ais_bench/datasets/<数据集>`（例如默认布局下的 `<root>/ais_bench/datasets/gsm8k`）。配置目录与数据目录不是同一父级布局时，显式给 `datasets_root`；没找到 `<root>/ais_bench/datasets` 时 Runner 会告警。旧的 `/data/...`、`/benchmark/...` 只在旧挂载布局下显式指定；`/benchmark` 是镜像内空目录，不是默认值。
- **SLA 不使用 `datasets` / `datasets_dir`**：它用 `dataset_type`（默认 `prefix_cache`，可选 `normal`）生成数据，或用 `dataset` 给现成 JSONL（gsm8k 格式，每行 `{"question":...}`）并跳过生成；生成目录由 `dataset_path` 控制，默认在输出目录的 `sla_out/datasets` 下。给了 `dataset` 时 Runner 会关闭“每点换 seed”，各点复用同一份数据集，命中率会逐点饱和，工具会告警并写进 notes；即使给了 `dataset`，当前 Runner 仍按公共前置校验 `AG_MODEL_PATH`。
- **可写目录**：平台容器根文件系统只读，只有 `/tmp` 与 `$AG_OUTPUT_DIR` 一带可写；不要把 `work_path` 指向 `/benchmark`。acc 默认 `work_path=/tmp/aisbench-ws`；perf 的 `work_path` 默认为空（落到输出目录的 `prefix_out/work`）；SLA 的 `work_path` 每行必填，推荐 `/tmp/aisbench-ws`，工具实际使用 `<work_path>/argus-g<组>`。多组时 acc 在 `acc_out/g<组>/`、perf 在 `perf_out/g<组>/` 或 `prefix_out/g<组>/` 隔离。
- 多行输入的空行与 `#` 开头注释行跳过；**组号是有效记录的 1-based 序号，错误同时报原文件行号与组名**。调试时以错误里的“第 N 行（第 M 组）”为准，不要把 `g<组>` 与原文件行号混用。

## 取舍：样本量、并发、输出长度、超时

### aisbench-acc

- `num_prompts` 默认 `0`＝跑完整数据集；先用小样本（如 runner placeholder 的 200）验证链路，正式评测改回 `0`。抽样分数与全量分数不能直接比较，报告必须写明样本量；`sample_size` 可在结果里核对。
- `batch_size` 默认 `64`，精度测试不追求压满服务，取中小值并保持对比组一致即可。`request_rate` 默认 `0`（按 `batch_size` 突发）；除非要模拟特定到达率，不要随意改。
- `temperature` 默认 `0`（贪心解码，可复现）；`ignore_eos` 必须保持 `false`，否则输出被硬截到 `max_out_len`，推理链被截断会让分数不可复现地偏低。`max_out_len` 默认 `1024`，要保证输入长度 + `max_out_len` 小于服务端 `max_model_len`，否则服务端截断导致判错。`summarizer` 默认 `example`。
- `run_timeout` 是**单个数据集**的超时秒数（默认 `0` 不限）；多数据集的总预算是各自耗时与超时之和。按“样本数 × 单请求耗时 + 加载/判分余量”设置；超时按进程组终止并记该数据集失败，其余继续。

### aisbench-perf（perf 与 prefix）

- `mode: perf`：`datasets` 必填；`ignore_eos` 默认 `false`，性能测试建议 `true`（否则早出 EOS，实际输出长度不可比）；`summarizer` 默认 `default_perf`（README 另列出 `stable_stage` 取稳态结果）；性能结论通常用 `default_perf` 口径，换成不匹配的汇总器可能拿不到 `performances/` 下的分位数表；`temperature` 默认 `0.01`；`batch_size` 默认 `64` 是客户端同时挂起的请求数，`request_rate` 默认 `0`（按 batch_size 突发）。做对比时固定 batch/输出长度/`ignore_eos`/max_out_len，只变一个因素。`num_prompts=0` 跑完整集，小值只做冒烟。
- `mode: perf` 的 `run_timeout` 按数据集计时，`prefix` 按整轮计时；默认 `0` 不限。`max_out_len` 默认 `1024`，同样受服务端 `max_model_len` 约束。`no_stream: true` 可减少长跑时的实时日志量（仍完整落盘）。
- `mode: prefix`：`rounds` 必填，每项可覆盖 `input_len`、`output_len`、`data_num`、`concurrency`、`request_rate`、`prefix_num`、`repeat_rate`、`dp`、`seed`、`test_name`；未写字段继承 Runner 默认值（具体数值以当前 runner.yaml/README 为准）。`seed=0` 表示纯随机、不可复现；`repeat_rate` 可写 `0.5` 或 `"50%"`。`pods` 是抓 `/metrics` 的地址数组，留空从 `AG_SERVED_URL` 推导；PD 分离要显式给各 DP 域地址。`npu_num` 默认 `1`，用于单卡吞吐换算。
- prefix 的命中率依赖 `/metrics` 暴露 `vllm:prefix_cache_queries_total` / `vllm:prefix_cache_hits_total`（External 命中率还需外部缓存计数器）。没有这些计数或抓取失败时命中率**整条不出**并记入 notes/日志，不是 0%；也不要为了“凑出”命中率而改 `request_rate`。

### aisbench-sla

- 约束语法：每条 `<指标>.<统计量>:<阈值>`，指标为 `ttft` / `tpot` / `e2e` / `output_throughput`，统计量为 `avg` / `min` / `max` / `median` / `p50` / `p75` / `p90` / `p99`；延迟单位 ms，吞吐单位 tok/s（吞吐是下限语义）。多条约束按 AND 生效；每行必须自带 `sla`。指标名和单位写错不是“阈值调优”，会直接变成参数错误或错误的搜索结论。
- 缺省值（runner.yaml）：`input_len=2048`、`output_len=32`、`data_num=64`、`start=1`、`max=256`、`max_probes=20`、`tolerance=1`、`max_bisect=5`、`request_rate=3`、`dataset_type=prefix_cache`、`prefix_num=1`、`repeat_rate=90%`、`seed=1`、`dp=1`、`prefix_warmup=per-point`、`point_timeout=0`。这些是缺省值，不是推荐值；其中 `request_rate=3` 尤其不适合测并发上限。
- **要测最大并发，必须 `request_rate: 0` 且 `data_num >= 4 × max`**（建议值，不是硬校验；data_num 少于 max 时最高并发点压不满，会被判 degraded）。否则在飞请求数被到达速率封顶，`measured_concurrency` 低于目标并发 80% 的点不会计入 `sla_max_concurrency`；所有 PASS 点都降级时该指标直接不输出，notes 写“并发未被真正测出，结论不可用”。
- 预算：搜索是“预检（并发 1）→ 指数阶梯（×2）→ 二分”。`start` 小、`max` 取你怀疑上限的约 2 倍；`max_probes` 限制总探测点（建议至少 8），用尽即停止并取已跑点里的最大可行并发（应视为下界/未完全收敛）；`max_bisect` 默认 5，设 `0` 只跑阶梯（更粗更快）；`tolerance` 默认 1，放宽到 4~8 可更快。`point_timeout` 是单点（含预热）超时，默认 0 不限；长上下文建议设 1800 秒等明确预算，避免一个点拖住全部。
- `output_len` 默认 32，压吞吐时通常取 128~1024（runner.yaml 说明）；`input_len` 默认 2048，越长越贵且更占内存。长上下文还要看 Runner 容器内存：经验公式约 `memory ≥ 1.5Gi + input_len × data_num × 150B`；当前 runner.yaml 的 memory/shm 是固定资源，**提交参数不能调它**，超限需缩小负载或由维护者升级 Runner 资源配置。`/dev/shm` 是内存型卷，不是额外内存。
- 若只想测某个固定频率下的延迟，可以使用非 0 的 `request_rate`，但要把结论表述为“该频率场景”，不要当并发上限。`metrics_info` 是命中率采集端点（完整 URL 或 host:port）；PD 分离填各 P 节点，缺省只抓被测服务 host:port，常抓不到。`hit_rate` 只作证据，不参与 SLA 判定。

### 跨 Runner 的测试设计原则

- 先定问题和验收指标，再定负载：acc 关心样本量与解码配置；perf 关心 batch/请求速率/输出长度；sla 先定 SLA 指标与统计量，再设 `max`、`data_num` 与探测预算。不要同时改多个因素后对比结论。
- 对比实验固定 Runner 版本、数据集配置、样本量、输入/输出长度、并发/请求速率、`ignore_eos`、温度、超时、硬件和邻居负载；报告里带齐 `workload` 与结果标签。`num_prompts`、`batch_size`、`max_out_len` 等差异会让分数或性能数字不可比。
- 超时是安全垫而不是结论：比较时保持超时口径一致，别让慢点被裁掉制造“更快”的假象。

## 提交前检查清单

- [ ] 问题与 Runner 匹配：正确性用 acc，单点性能/前缀命中用 perf，SLA 约束下的容量边界用 sla；已确认没有把“精度达标”或“业务达标”当成 Runner 会自动判断的结论。
- [ ] 被测服务已在线；`AG_SERVED_URL`、`AG_SERVED_MODEL_NAME` 由平台注入；`AG_MODEL_PATH` 是可访问的 tokenizer 目录；需要鉴权时只通过 Task secret 提供 `ENDPOINT_API_KEY`，不写进输入、不贴进日志。
- [ ] acc/perf 的每个 `datasets` 元素都是 `<datasets_dir>/**/<名字>.py` 的真实配置名（不是 `gsm8k` 这类目录名）；已核对配置目录与数据根目录，默认路径不适用时显式给 `datasets_dir` / `datasets_root`。
- [ ] SLA 没有误用 `datasets` / `datasets_dir`；已选 `dataset_type` 或 `dataset`，知道 `dataset` 会关闭每点换 seed；`work_path` 每行必填且位于 `/tmp` 或 `$AG_OUTPUT_DIR` 下，不指向 `/benchmark`。
- [ ] 输入是合法 JSONL：每行一条完整对象、注释与空行已确认；需要条件必填的字段（perf 的 `datasets`、prefix 的 `rounds`、sla 的 `sla`/`work_path`）每行都补齐；没有指望坏行被跳过。
- [ ] 规模与预算已定：`num_prompts`/`data_num`、`batch_size`/并发、`max_out_len`/`output_len`、`run_timeout`/`point_timeout` 与目标负载一致；冒烟用小样本，正式结论不用冒烟值。
- [ ] acc 已设 `temperature: 0`、`ignore_eos: false`，并确认 `max_out_len` + 输入长度小于服务 `max_model_len`；perf 已设 `ignore_eos: true`、`summarizer: default_perf`（或确认用 stable_stage 的口径）。
- [ ] sla 要测最大并发时已设 `request_rate: 0`、`data_num >= 4 × max`，并评估了 `start`、`max`、`max_probes`、`max_bisect`、`tolerance` 的精度/预算；SLA 指标名、统计量、单位正确；长上下文已按内存公式评估 `input_len × data_num`。
- [ ] prefix 的 `rounds` 每项独立写全或确认继承默认值；`seed=0` 的不可复现性已接受；PD 分离已配置 `pods`，SLA 的 PD/多端点已配置 `metrics_info`；知道无 `/metrics` 时命中率是不输出而不是 0。
- [ ] 产物与日志检查计划已定：会看 `result.json` 的 `status/error.code/notes/groups`、根 `result.csv` 与对应 `g<组>` 日志；不只用退出码，也不拿 mock/stub 指标当真实能力结论。

## 最小输入示例

以下均为 JSONL；每行是一条独立实验组。不要把这四行拼成一次提交，公共参数由平台注入。

`aisbench-acc`：

```jsonl
{"datasets":["gsm8k_gen_0_shot_cot_str"]}
```

`aisbench-perf`（perf 模式）：

```jsonl
{"mode":"perf","datasets":["gsm8k_gen_0_shot_cot_str"],"ignore_eos":true}
```

`aisbench-perf`（prefix 模式，单轮示例）：

```jsonl
{"mode":"prefix","rounds":[{"input_len":8192,"output_len":512,"data_num":12,"concurrency":200,"repeat_rate":0.9,"prefix_num":1,"seed":67000}]}
```

`aisbench-sla`：

```jsonl
{"sla":["ttft.avg:1200","tpot.avg:30"],"input_len":2048,"output_len":32,"data_num":256,"start":1,"max":64,"max_probes":12,"request_rate":0,"work_path":"/tmp/aisbench-ws"}
```

SLA 的阈值（1200/30）、`max=64` 等数字只是示例，不是默认值或推荐验收线；这里取 `data_num=256=4×max`，按你的 SLO 与上一节预算替换。任何一组要用不同的 `sla`、`datasets`、`mode` 或参数，就另写一行并写全该组字段。

## 如何判断结果有效（不只看退出码）

| Runner | 退出 0 的含义 | 退出 1 / 2 |
|---|---|---|
| acc | 至少一个数据集出分（任意组），`status=succeeded`；失败组/数据集写进 `notes` | 退出 1：所有组所有数据集都没出分；退出 2：参数或输入错误 |
| perf | 正常完成且至少一组有指标，`status=succeeded`；失败进 `notes` | 退出 1：业务失败（ais_bench 非零、超时、全部无指标）；退出 2：参数或输入错误 |
| sla | 至少一组工具退出 0 且摘要有效（含 `max_unbounded`） | 退出 1：全部组失败或没有可用结论（`SLA_PRECHECK_FAILED` / `SLA_NO_FEASIBLE_CONCURRENCY` / `RUNNER_NONZERO_EXIT` / `RESULT_INVALID` 等）；退出 2：输入预检错误 |

- **先看 `result.json`，不只看退出码**：核对 `status`、`error.code`、`notes`、`workload`（实际生效参数与各组摘要）以及根目录 `result.csv`。确认期望的每个组、每个数据集、每个指标都出现；`status=succeeded` 可能伴随部分失败组，失败原因在 notes 与 CSV 的 `status/reason` 列。CSV 的 `group` 是输入记录组号（单组也是 1），不是文件名或轮次。
- **acc 有效性**：指标单位 `score`、统计量 `mean`，labels 带 `dataset` / `metric` / `summarizer` / `group`；用 `sample_size` 核对实际样本量。若分数异常低，先查 `ignore_eos` 是否误开、`max_out_len` 是否导致截断、数据集配置/样本量是否选对、失败数据集是否被 notes 吞掉。错误码 `RUNNER_NONZERO_EXIT` 且零分数时看 `logs/acc.log` 中该数据集的完整 ais_bench 输出。
- **perf 有效性**：确认出现的是你要的指标而不是只有 `benchmark_duration`——如 `ttft` / `tpot` / `e2e_latency` / `inter_token_latency`（ms，多统计量）、`output_throughput` / `input_throughput` / `total_throughput` / `prefill_throughput`（tok/s）、`request_throughput`（req/s）、`request_count` / `input_tokens` / `output_tokens`。缺 `e2e_latency` 时看 `logs/perf_ds*.log` 是否有 E2EL 行；perf 模式应确认 `ignore_eos=true`，并使用与结论口径匹配的 `summarizer`（常规 `default_perf`，稳态口径按 `stable_stage` 说明）。prefix 的 `prefix_cache_hit_rate` / `external_prefix_cache_hit_rate` 单位 `ratio`，按 `labels.cache`、`labels.round`、`labels.point`（warmup/full）区分；命中率缺失时看 notes/log 是否 `/metrics` 抓取失败。同一 `(name, statistic, labels)` 只保留一条。
- **sla 有效性**：`sla_max_concurrency` 只取 PASS 且实测/目标并发 ≥0.8 的点；`degraded` 点不参与，全部 PASS 点降级时该指标**不输出**，即使退出 0 也要读 notes 的“并发未被真正测出，结论不可用”。工具配置口径的 `max_ok_concurrency` 可能包含压不满的点，不能当实测能力；以 `sla_max_concurrency` 为准。`max_unbounded` 表示到 `max` 仍 PASS，是“未找到上界”，加 `max` 再搜。
- **sla 的其他指标口径**：`output_throughput` 取峰值（可能出现在未达标点），先看 `labels.concurrency`，不要直接称为“SLA 内最高吞吐”；`ttft` 是选中点的 mean，`tpot` 是选中点的 p90，`hit_rate` 是选中点的命中率百分比（仅 `/metrics` 有 counters 时给），`probes_total` 不计 warmup。`result.html` 适合人读阶梯与阈值，`sla_out/g<组>/sla_points.csv` 是全列原生排查入口。
- `SLA_PRECHECK_FAILED`（并发 1 就不达标）和 `SLA_NO_FEASIBLE_CONCURRENCY`（没有任何点达标）是“这些约束与该服务当前能力没有可行结论”，`error.retryable=false`；先检查阈值、统计量、单位，再看服务健康与负载参数，不要原样重试。
- 所有 Runner 的独立证据：`result.json.metrics` / `result.csv` 与各组原始日志相互印证；不要引用容器 stdout 之外不存在的结果，也不要只看某个单点数值。真实业务结论必须来自真实推理服务，而不是 mock/stub。

## mock 服务下的预期结果

- 平台常驻 **mock-llm**（当前实现为 GPT-Zero；`mock-deploy` 可接内置 mock 或别的 OpenAI 兼容服务）不是待测模型。**acc 不要用 mock 出精度**：返回固定/随机文本会让判分失败或分数全空，这是预期，不是 Runner 坏了；mock 只适合验证“能起、能跑、能产出”的链路，精度分数没有意义。
- perf 在 mock 上可以验证能否出 TTFT/TPOT/吞吐和产物，但数字只反映 mock 实现与本次负载，不能代表真实模型性能；stub 的 TTFT/TPOT 还是确定性公式，更不能当结论。prefix 在 mock 上只有目标服务暴露 `vllm:prefix_cache_*` counters 时才有命中率；没有时该指标不输出（不是 0%），notes/log 会说明，这是预期。测试用的 mock `/metrics` 与 stub 能验证代码路径，不能验证模型能力。
- sla 在 mock 上只用于验证搜索流程、产物与阈值逻辑：PASS/FAIL 只说明阈值与 mock 延迟/吞吐的关系，不说明真实模型能力。stub 的延迟是脚本公式，mock-llm 也非真实权重服务。要验证完整链路，可先用宽松阈值和小 `max` 跑通；正式 SLA 结论必须换成真实 ais_bench、真实服务、真实负载。

## 常见失败 → 先看哪里 / 怎么处理

| 现象 | 先看哪里 | 怎么处理 |
|---|---|---|
| `VALIDATION_ERROR: 数据集配置目录不存在` | `datasets_dir` 与共享挂载；默认 `/mnt/private/dataset/aisbench_configs/datasets` | 共享卷没挂到 `/mnt/private` 或路径不对；按实际挂载显式指定。`/benchmark` 是镜像内空目录，不是默认值 |
| `VALIDATION_ERROR: 以下数据集配置不存在` / `UTILS-MATCH-001` | 报错列出的可用配置名；`<datasets_dir>/**/<名字>.py` | 把数据集目录名换成完整配置名；按实际 `*.py` 选变体，不要只凭后缀 `_perf` 猜；acc 中同名 `*.py` 警告不拦截但要人工确认 |
| 警告 `datasets_root=... 下没有 ais_bench/datasets` | 数据根与配置目录的父子关系 | 配置与数据不同父时显式给 `datasets_root`（默认布局是 `/mnt/private/dataset`）；不要只依赖自动推导 |
| 退出 2：缺 `AG_MODEL_PATH` / 目录不存在 / tokenizer 不可用（`UTILS-CFG-002`、`UTILS-FILE-003`） | 公共参数注入与共享挂载；不要改业务 JSONL | 从平台注入或共享挂载提供可用 tokenizer 目录；不要把 url/model_name/model_path 写进 input；SLA 即使给了 `dataset` 仍会校验该公共前置 |
| 退出 2：`VALIDATION_ERROR: 输入第 N 行（第 M 组）...` | 错误里的原文件行号、组号与字段 | 任一记录非法都会使整次提交不执行；修对应记录的字段/类型/条件必填（如 perf 的 `datasets`、prefix 的 `rounds`、SLA 的 `sla`/`work_path`） |
| `work_path` 不可写 / 被指向 `/benchmark` | 参数里的 `work_path`，或默认值 | 用 `/tmp/...` 或 `$AG_OUTPUT_DIR` 下的路径；SLA 每行必填，多组会用到 `<work_path>/argus-g<组>`；根文件系统只读 |
| `RUNNER_NONZERO_EXIT` / `RESULT_MISSING` / `RUNNER_TIMEOUT` / 部分失败 | `logs/acc.log`、`logs/perf_ds*.log`、`logs/prefix.log`、`logs/sla.log`、`logs/stdout.log` 以及 notes/CSV | 先定位失败的数据集/轮次/探测点；是 `aisbench_cmd` 起不来、进程非零、没解析到指标还是超时。只有确认是预算不足才加 `run_timeout`/`point_timeout`；退出 0 也可能有失败组，要逐组核对 |
| 精度分数偏低 / 空分数 | acc 的 `ignore_eos`、`max_out_len`、数据集配置、`sample_size`、notes、`logs/acc.log` | 精度场景改回 `ignore_eos: false`、温度 0；保证 `max_out_len + 输入长度 < 服务 max_model_len`；确认配置/样本量和真实服务，mock 不用于精度 |
| perf 指标不全或没有 `e2e_latency` | `result.csv`/`result.json` 指标与 labels，`logs/perf_ds*.log` | 确认 `summarizer=default_perf`、数据集配置存在、`ignore_eos=true` 且输出长度可比；看 ais_bench 原始输出是否有 E2EL 行。prefix 命中率缺失先查服务 `/metrics` counters 与 `pods` 端点，缺失不是 0% |
| SLA 点降级 / 没有 `sla_max_concurrency` | `notes`、`sla_points.csv` 的 `degraded`、`measured_concurrency`、`request_rate`、`data_num` | 测上限要 `request_rate: 0`、`data_num >= 4 × max`，并按提示放大 `max_probes`；预算用尽或 `max_unbounded` 时结论只是下界/未到上界，调整预算或 `max` 再搜 |
| SLA 报 `SLA_PRECHECK_FAILED` / `SLA_NO_FEASIBLE_CONCURRENCY` | `sla` 的指标/统计量/单位，并发 1 的预检结果，服务端日志 | 先确认延迟用 ms、吞吐用 tok/s 且指标名在允许列表；放宽或修正阈值，或先修复服务。不要用提高 `start` 绕过并发 1 的预检；该错误重试无意义 |
| SLA 容器 OOMKilled、日志出现 `Killed`、`SUMM-FILE-001 can't find detail perf data file` | 容器内存与 `/dev/shm`、`input_len × data_num`、Runner 版本 | 根因可能是压测端内存不足而非被测服务：减少 `input_len × data_num` 并按经验公式估算，或由维护者升级 Runner 内存；`/dev/shm` 不足通常是 SIGBUS 而非 OOMKilled，调 `memory` 不是调 `shm` |
| mock/GPT-Zero 上 acc 判分失败或分数全空 | `logs/acc.log`、notes、是否真实服务 | 这是预期链路验证结果，不要当精度缺陷；换真实推理服务后再做正式精度评测 |

## 产物位置速查

- **acc**：`$AG_OUTPUT_DIR/result.json`、`result.csv`、`accuracy_result.csv`、`logs/acc.log`、`acc_out/`（`models/`、`ds<i>_<dataset>/`；多组在 `acc_out/g<组>/`，各含模型配置与 ais_bench 原始输出）。平台采集的容器输出在 `logs/stdout.log`。
- **perf**：`result.json`、`result.csv`（全组/全模式长表，带 `group`）、`aisbench_result.csv`（perf）、`prefix_bench_result.csv` / `.jsonl`（prefix）、`perf_out/` 或 `prefix_out/`、`logs/perf_ds*.log` / `logs/prefix.log`；多组在对应目录的 `g<N>/` 下，日志也在 `logs/g<N>/`。
- **sla**：`result.json`、`result.html`、`result.csv`（开头固定 `group` 列）；`logs/sla.log`；每组 `sla_out/g<组>/group.json`、`sla_summary.json`（工具结论与全部点）、`sla_points.csv`、`run.log`、`aisbench_all.log`、`points/c<N>/`，以及按需的 `datasets/`。`result.json.artifacts` 给出产物清单；单文件超过 50MB 只保留末尾 50MB 并标 `truncated`。
- 排查顺序：先看 `result.json` 的 `status/error.code/notes` 与 `result.csv`，再看对应组/数据集的运行日志，最后看 `sla_out/g<组>/sla_summary.json` 或 `acc_out`/`perf_out` 原始产物。多组时不要只查 `g1`。

## 维护提示

本 Skill 按 `aisbench-acc@3.0.4`、`aisbench-perf@3.0.4`、`aisbench-sla@0.8.6` 编写；Runner 的 `runner.yaml`、README 与 CHANGELOG 是权威来源，升级版本后请复核参数默认值、输入条件必填与产物路径。Skill 是建议性知识，不是拦截点；若某条规则必须强制，应上移到 `runner.yaml`、提交校验或后端逻辑并补回归测试。

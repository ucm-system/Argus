# aisbench-prefix 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 0.4.2（2026-12-30）

- 修复 Python 3.12 + `mmengine 0.10.7` 配置加载报 `RuntimeError`（issue #2）：`tool/default_api.py` 移除顶层 `import os`，改用 `__import__("os").environ.get(...)` 规避 `LazyObject` 误改写；Dockerfile 新增 `mmengine.config.Config.fromfile` 自检。

## 0.4.1（2026-12-30）

- 精简 `runner.yaml` `description` 至 1600 字符上限内，并递增版本号避开已存在的 `0.4.0` 镜像 tag（`RUNNER_VERSION_PINNED`）。

## 0.4.0（2026-12-30）

- 镜像基础环境升级至 Python 3.12 与 AISBench `v3.1-20261217-master`（commit `df22552cc9e5981b036d8af267c09f6fb7c53c50`），`setuptools<=80.10.2`。
- 修复 `prefix_num` 大于默认 GSM8K 题库行数（约 1300）时数据集生成失败：`DataPicker` 新增 `allow_reuse`，前缀池先把题库各行各挑一次，挑完后从全题库随机复用（seeded，可复现）。
- 复用行不会产生重复前缀：`_salted_prefixes()` 为每个前缀使用不同的 `(seed, prefix 序号, 重试)` 盐，并做 token 级去重校验；极小 `prefix_len` 下盐被截断碰撞时自动换重试盐，仍无法唯一时明确报数据集失败。
- 变长前缀路径同样允许 `prefix_num > 题库行数`；空题库（0 行）仍以退出码 3 失败。
- 默认题库扩展为 `tool/GSM8K-10k.jsonl`（10,000 行 = 1,319 条原始 GSM8K + 8,681 条 GSM8K 风格合成题；`build_gsm8k_pool.py` 可按固定 seed 重新生成）；`prefix_env.gsm8k_pool()` 优先用它，旧镜像缺少该文件时回退原始 `GSM8K.jsonl`。原始 `GSM8K.jsonl` 保持逐字节不变。
- `DataPicker` 改为内存缓存题库/未挑集合、批量挑题结束后一次写 picked_ids.txt（生成 10k 前缀不再每次重读重写文件）。

## 0.3.7（2026-12-30）

- 新增 MemCache / Mooncake 存储层命中率采集（vLLM-Ascend `AscendStoreConnector` 场景）：
  - 标准 vLLM `vllm:external_prefix_cache_*` 已覆盖 Connector 外部（含 MemCache / Mooncake）的 token 级命中率，沿用 `hit_rate{scope="external"}`；
  - 把 MemCache MetaService `/metrics` 或 Mooncake master `/metrics` 加入 `metrics_info` 后，自动识别存储侧计数器并输出独立指标 `store_hit_rate`（labels.store=memcache|mooncake，labels.tier=memory|ssd|total|miss）：
    - MemCache：`memcache_get_hits_dram_total`（HBM/DRAM 内存层）/ `memcache_get_hits_ssd_total` 除以 `memcache_get_requests_total`；有聚合序列时不叠加 per-rank 明细；
    - Mooncake：`mem_cache_hit_nums_`（内存池）/ `file_cache_hit_nums_`（SSD）除以 `total_get_nums_`，兼容实际导出名的尾下划线。
  - 这是 Get key/调用级存储侧观测，不是 token 级，不与 `hit_rate` 相加；缺失计数器/端点不伪造 0；独立 store 端点不会被当作 vLLM POD。
- `result.csv` 追加 `store_hit_rate_*` 列；`result.html` 在有数据时新增「存储层命中率（MemCache / Mooncake）」章节。
- 新增 `tests/test_store_layers.py` 与同端口/独立端点的采集、差分、报告单测；mock 与离线冒烟新增 MemCache MetaService、Mooncake master 两个 mock 端点。

## 0.3.6（2026-12-30）

- 命中率采集新增 UCM 分层统计（与 vLLM 同端口，无需新增参数）：同一 `/metrics` 出现 `ucm:*` 计数器时，`result.json` 追加 `hit_rate` 的 UCM scopes：
  - Connector 查询 token 构成（`ucm_hbm` / `ucm` / `miss`）：`ucm:gpu_hbm_hit_tokens_total`、`ucm:ucm_hit_tokens_total`、`ucm:total_prefix_query_tokens_total` 前后差分；`ucm` 分母包含 HBM 已覆盖 token。
  - 分层命中率（`total` / `cache` / `posix` / `yuanrong_dram` / `yuanrong_ssd`）：按 Grafana KV Cache Hit Rate Breakdown 口径，由 vLLM HBM/external 计数器与 UCM `cache_load_shards_total` / `cache_load_wait_shards_total`、YuanRong 来源计数器计算。
- `result.csv` 追加对应 `hit_rate_*` 列；`result.html` 新增「UCM 分层命中率」章节（Connector 构成 + 分层两张表）；缺失计数器或无增量不上报，不伪造 0%。
- 新增离线单测（同端口采集、计数器差分/重置/缺失、公式与 CSV/HTML）与冒烟断言。

## 0.3.5（2026-12-25）

- 每个实验组（JSONL 每行）新增可选 `headers` 对象：`{"X-data-parallel-rank":"0"}`，附加到该组所有推理请求；不写则不加。可与 `prefix_cache_warmup` / `prefix_cache_hit` 与分离式 seed 组合（先分别用 header 预热 DP0/DP1，再不带 header 压测）。
- AISBench 3.1.20260630 的 `BaseAPIModel` 没有自定义 header 构造参数；新增 `tool/argus_api_model.py` 包装类（`ArgusVLLMCustomAPIChat` / `ArgusVLLMCustomAPIChatStream`）在模型构建后把 `AGP_REQUEST_HEADERS` 合并进 `self.headers`，不修改上游代码。
- `run.sh` 在拆组预检中校验 header 名/值（合法 HTTP token、拒绝大小写重复、拒绝 CR/LF/NUL），以 JSON 经 `AGP_REQUEST_HEADERS` 环境变量传给工具与 ais_bench 子进程；header 值不写入 `temp_api.py` / result.json。
- 新增 `headers` 解析/校验单测、模型包装单测（本机有 ais_bench 时）与离线冒烟断言。

## 0.3.4（2026-12-25）

- 命中率采集新增 SGLang 支持并自动探测后端（无需新增参数）：
  - vLLM：继续使用 `vllm:prefix_cache_{queries,hits}_total`（以及 external 计数器）前后差分；
  - SGLang 新版本：使用累计计数器 `sglang:prompt_tokens_total` / `sglang:cached_tokens_total` 前后差分（`cached_tokens_total` 的 `cache_source` 等 label 序列自动求和）；
  - SGLang 老版本：只有 `sglang:cache_hit_rate` gauge 时自动回退到该值（最近一次 prefill 批次的命中率，结果 notes 会说明其不是区间加权命中率）。
- `result.json` 新增 `workload.metrics_backend`（`vllm` / `sglang` / `sglang_gauge` / `mixed`），SGLang 命中率来源写入 `notes`；gauge 模式不伪造 `sample_size`。
- 离线测试新增 vLLM / SGLang 计数器 / SGLang gauge 自动探测单测与 SGLang 全链路冒烟用例。

## 0.3.3（2026-12-22）

- 新增分离式运行：`dataset_type: "prefix_cache_warmup"` 只跑预热阶段（发送前缀数据集），`dataset_type: "prefix_cache_hit"` 只跑第二阶段（发送完整数据集）。两次运行使用相同 `seed` / `seed_per_point` / 负载口径与 `concurrency` 顺序时，对应并发点的数据集逐字节相同，第二阶段可命中第一阶段的预热前缀。
- 分离式模式按**组内并发点序号**派生点 seed（`seed + 点序号`），因此两个独立 runner 条目、或同一 JSONL 的 warmup/hit 两行都能配对；原有 `prefix_cache` / `normal` 仍按全局点序号，保持多组之间不重号。
- 数据集强化 seed 隔离：每个公共前缀最前面插入由 `(seed, prefix 序号)` 决定的随机盐。同 seed 前缀一致（可命中），不同 seed 从首字符起就不同（不会跨 seed 命中）；同 seed 下不同 prefix 序号也不会互相命中。
- 每个请求前缀后的 3-token 标记现在保证行间唯一（跳过解码为空/纯空白的 token，并校验编码后不重复），避免同 seed 内命中其他请求的非前缀部分。
- `summarize.py` / `report.py`：只有 `prefix_cache_warmup` 阶段的任务会正确展示 `prefix` 阶段指标与说明，不再误报「没有 full 阶段数据」。
- README 重写为面向使用者的结构（分离式运行、seed 命中原理、参数、产物与排障）；`runner.yaml` 的 placeholder 改为分离式 warmup + hit 示例，版本与镜像 tag 升到 0.3.3。

## 0.3.2（2026-12-17）

- `run_aisbench()` 统一走共享进度适配器 `argus_progress.py`：AISBench 的 tqdm 当前行写 `$AG_OUTPUT_DIR/.argus-progress.json`，stdout 不再被每个 `\r` revision 刷屏；`aisbench.log` / `aisbench_all.log` 仍由内层 `tee` 保留原始输出。
- 超时仍按进程组终止（适配器与子进程同组）；`version` / `image` tag 同步升到 0.3.2。

## 0.3.1（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 0.3.0 升到 0.3.1；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 0.3.0）

用 AISBench（ais_bench）压被测推理服务，量**前缀缓存场景**下的延迟与吞吐，并按目标服务
/metrics 的 vllm:prefix_cache_* 计数器差分给出命中率。封装外部仓库
aisbench_auto_tools_prefix（vendored 在 tool/，来源 commit 与逐条本地改动见 tool/VENDORED.md）。

0.2.9 资源重估（同 aisbench-sla 0.8.3 的口径，真机 OOM 实证）：memory 4Gi→8Gi、
shm 8Gi→2Gi。本 Runner 的 placeholder 示例就有 input_len=131072 × data_num=128（约
1700 万 token）：ais_bench 在**进程内** tokenize 整个数据集（Python list[int] ≈36B/token、
原文 ≈4B/token，多进程分发再放大），加镜像基线（torch+transformers+tokenizer）~1.5Gi，
4Gi 会 OOMKilled——容器被杀后主进程继续走完、汇总器报 SUMM-FILE-001，表象是「汇总失败」
而不是内存不足。shm 是 memory-backed 卷，tmpfs 用量**计入容器内存 limit**（不进
requests/limits），不是「额外内存」。负载口径本身无默认值（0.2.6 起），大 input_len 组合
先按 resources 注释里的公式自查内存。

0.2.8 修 `hard_fail()` 形参错位（issue #237）：函数体声明 (message, note, code,
retryable) 而带码调用点按 (message, code, note, retryable) 传参，error.code 落成
中文提示语（ENDPOINT_UNREACHABLE / VALIDATION_ERROR 被平台拒收后吞成
RUNNER_NONZERO_EXIT）。冒烟新增两断言：服务不可达 → ENDPOINT_UNREACHABLE、
工具 exit 2 → VALIDATION_ERROR。配合服务端 #236（失败码贯通）一起生效。

0.2.7 修 `repeat_rate` 的口径与坏参数的报错方式（issue #233）：裸百分数 `90` 现在合法
（= `90%`——比率 >1 没有别的含义，此前会在**每个并发点**各炸一次裸 traceback、全部跑完
才下结论）；`concurrency` 缺失/空数组与 `repeat_rate` 超界的校验**前置到解析期**（带行号、
exit 2 + VALIDATION_ERROR，不用再白等 3 分钟可达性预检）；`input_len/output_len/data_num/
prefix_num/dp` 等声明「正整数」的字段真正拒绝 0（`prefix_num=0` 此前会在工具里除零）。
工具侧同步：参数错误按退出码 2（EXIT_USAGE）给一句话报错，不再裸 ValueError。

0.2.6 收紧负载口径 + 修 work_path 默认值（用户反馈）：`input_len/output_len/data_num/
request_rate/repeat_rate/prefix_num/prefix_test` 改为**每行必填、不再有默认值**——默认值会把
「忘了填」掩盖成一次口径错误的实验（input_len 静默按 2048 跑完，结果里看不出口径不对）。
`seed` 默认改为 0 = 纯随机（不播种、不可复现，留给「每次都要新数据」；>0 才承诺可复现）。
`work_path` 的默认 `/tmp/prefix-ws` 这次在 run.sh 里**真正生效**：0.2.5 只写在参数表里、
代码忘了应用，缺省会带着空路径失败（「work_path 不可用：（不存在且建不出来）」——路径位置
是空的），逼着用户每次手填；显式给 `/tmp/prefix-ws` 又能跑，就是这个问题。

0.2.5 新增 `metrics_info`（metrics 端点列表，完整 URL）：PD 分离时各 P 节点的 metrics
常在不同端口/路径，默认抓被测服务 host:port 往往一个也拿不到。给了就按这些端点做
前后快照差分，并**逐端点 + 合计**都上报（result.json 的 hit_rate 带 labels.endpoint，
result.html 出「按 metrics 端点」表）。旧的 `pods`（host:port）仍兼容，同时给时以
`metrics_info` 为准。

0.2.4 重写人读报告（用户反馈「result.html 根本看不清结果」）：多组实验的对比视图只留
**结论速览 + 阶梯对比**——每组的并发阶梯本来就可以不同，所以不做「行 = 并发、列 = 组」
的并集对齐（那会造出一半空格子），也不再有透视表/并集趋势图。组行带上写明该组的
参数口径（输入/输出长度、预埋率 repeat_rate、前缀数、dp、形态），阶梯表带 HBM 与
外部命中率两列（External 没采集到就是 —）。18 列全量折叠进每组明细。同一份阶梯表
同时以 `result.csv` 产出（平台 CSV 页直读）——多组实验下它才是最好横比的形态，由原来的
聚合 `aisbench_result.csv` **升格**而来（上游每点的原始 CSV 仍原样留在
`prefix_out/points/g*-c*/`）。另修一处报告缺陷：按阶段循环追加组条目导致同组表重复渲染。

0.2.1 修复（#159）：每组只给 1 个并发点时 result.html 的趋势图除零，连带 result.json 落盘
失败、跑完的指标全部丢失。现在单点组按散点呈现，且 result.html 出任何问题都不影响
result.json（图表异常只记进 notes）。

输入文件（JSONL）的语义是**每行 = 一个独立实验组**（0.2.0 起）：每组有自己的负载口径
（输入/输出长度、前缀重复率、数据条数、seed）与自己的 `concurrency` 阶梯，在同一 Job 内
按组顺序执行——比如 4 行分别给 input_len=2k/8k/16k/128k、各配 [8,16,32]，一次 Task 就得到
「输入长度对前缀缓存收益的影响」全表。组内逐点压（点与点之间不重新部署服务），默认
seed=0（纯随机）：每点各自随机生成数据集并预热前缀，各点的前缀互不相同、命中率可比；
给了 seed>0 则每点用 seed+全局序号，且同输入可复现。
结果**按组聚合进同一份产物**：result.csv 带 group 列（一行 = 组 × 并发 × 阶段）、
result.html 出结论速览 + 阶梯对比（组行带写明该组参数口径，含 HBM/外部命中率）、
result.json 的 metrics 用 labels.group + labels.point 区分组。
本 Runner 只回答「这个负载形态下，各并发的 TTFT/TPOT/E2E/吞吐/命中率是多少」，
不判定达标与否——是否合格由下游消费指标。

上游用法是「编辑 config.py → 跑 python aisbench_test.py」。Runner 的根文件系统只读，
所以 tool/config.py 被改写成**每一项都可被 AGP_* 环境变量覆盖**：站点信息
（被测地址、模型名、权重路径、数据集目录、aisbench 源码根、鉴权）全部走环境变量，
负载信息走命令行，调用方**不需要也不应该改任何配置文件**。
被测服务与模型是公共参数（§5.4.1）：AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH
由平台注入，不进输入文件。**AG_MODEL_PATH 是硬要求**（kind 真跑实测）：ais_bench 的
default_perf 汇总器自己会 `load_tokenizer(模型配置的 path)` 来算每条请求的 token 数，
缺了或路径不存在会在压测跑完之后才报 UTILS-CFG-002 / UTILS-FILE-003，白烧几分钟——
所以本 Runner 提前拦下并给 VALIDATION_ERROR。部署模式由 service-deploy 导出；
外接模式（`service:` 块）平台目前不注入，可在 Task 里给 `env: {AG_MODEL_PATH: /models/<模型名>}`
或按 D-63 配统一共享挂载。
另外 work_path 别写 /benchmark：平台 Job 根文件系统只读，run.sh 用
AIS_BENCH_DATASETS_CACHE + --config-dir 把 /tmp 下的影子源码根接给 ais_bench。

相对上游的四处行为修正（前三条是这轮反馈，第四条来自 kind 真跑）：
1. **picked_ids.txt 自动清理**：上游把挑题记录写在 CWD 且只增不减，攒够次数就报
   `ERROR 生成数据集失败，请清空picked ids`（要人工删文件）。现在记录走 AGP_STATE_DIR，
   默认每次运行前清掉（keep_pick_state=true 可保留），并且失败时**不再 exit(0)**
   ——上游那种「报错但退出码 0」会让 Task 变成 succeeded + 零结论。
2. **seed 真的可复现**：上游 `--seed` 只喂给「前缀后插入的 3 个随机 token」，
   GSM8K 挑题走的是未播种的全局 random → 同参数两次跑出的数据集不同。现在在数据集生成
   入口先 `random.seed(seed)`，配合默认清理挑题记录，同一份输入两次跑得到同一份数据集。
3. **ais_bench 失败不再被 tee 吞掉**：上游用 `shell=True` 跑
   `ais_bench … | tee … | tee …`，取的是最后一个 tee 的退出码，ais_bench 崩了也返回 0。
   现在走 `bash -o pipefail`，并按进程组支持单点超时（run_timeout）。
4. **命中率与指标键**（kind 真跑发现）：上游要求 vllm 与 external 两组计数器齐全，而
   vLLM 默认只暴露 `vllm:prefix_cache_*` → 真跑时整张命中率表被丢掉；现在 hbm 齐就出
   hbm 命中率，external 缺失写进 notes（不编 0）。每个指标带 `labels.point`：平台硬规则
   是 `name+statistic+labels` 必须唯一，两点阶梯的预热阶段并发相同（都= prefix_num），
   少了这个维度整个 Task 会被判 RESULT_INVALID。

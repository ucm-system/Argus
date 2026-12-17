# agentx 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.25（2026-12-17）

- agentx-harness 1.0.14 的 AIperf UI 支持 `--ui simple`（tqdm 进度条）。Runner 现在通过统一进度适配器 `argus_progress.py` 在 PTY 下运行并传 `--ui simple`，将当前 `Profiling` / `Processing Records` 等进度帧写入 `$AG_OUTPUT_DIR/.argus-progress.json`；stdout 只保留普通日志与最终行，不把每次 `\r` 拆成日志行。
- 原始 CR/ANSI 输出仍落 `logs/agentx*.log`；取消时按进程树终止适配器与 agentx（POSIX 进程组 / Windows `taskkill /T`）。`version` / `image` tag 升到 1.0.25。

## 1.0.24（2026-12-17）

- 跟随平台 `argus-dataset` 卷的新挂载布局：卷由 NFS 导出根 `/private` 挂到容器内 `/mnt/private`，原先 `/data` 下的语料位于卷内 `dataset/` 子目录，即 `/mnt/private/dataset`。
- `dataset_dir` 的相对数据集名改为相对 `/mnt/private/dataset` 解析（如 `"cc-traces"` → `/mnt/private/dataset/cc-traces`）；以 `/` 开头的绝对路径仍原样使用，旧的 `/data/...` 绝对路径需改成新路径。
- `runner.yaml` 参数说明、README 与 `run-local.sh` 的示例同步；版本升至 1.0.24，新镜像由下一次 Runner 发布流水线构建。

## 1.0.23（2026-12-17）

- 多行 JSONL 改为**每行一条独立实验记录**（组号从 1 开始，按输入顺序逐组执行），不再用后行覆盖/合并前行。
- 每条记录独立套默认值并校验必填项：后续行缺必填不会借用前一行，任一记录非法在开跑前以 `VALIDATION_ERROR`（exit 2）拒绝并给出行号/组号。
- 每组产物与原始日志隔离：单记录仍写 `agentx/`、`logs/agentx.log`；多记录写 `agentx/g<N>/`、`logs/agentx-g<N>.log`。
- 聚合所有成功组的指标并统一加 `labels.group`（单组也带）；某组运行失败不中止其余组，全部失败才整体失败，部分失败写入 notes。
- 新增根目录 `result.csv`（`group,status,concurrency,metric,statistic,value,unit,sample_size,reason`），平台结果页可直接预览；`workload` 多组时带 `groups` 摘要，`metadata` 记录每组状态与命令。
- 版本同步升至 1.0.23；新镜像由下一次 Runner 发布流水线构建。

## 1.0.22（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.21 升到 1.0.22；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.21）

用 SemiAnalysis InferenceX 的真实 agentic coding trace 语料（393 条 Claude Code 会话，含
subagent 分支，约 1.85GB）回放压测被测服务：按录制的时间间隔重放每一轮请求、保留会话前缀以
复用服务端 KV cache，输出 TTFT / ITL / 端到端时延 / token 吞吐与前缀缓存命中率。

**1.0.20 起 `concurrency` 与 `benchmark_duration_seconds` 每行必填、无缺省值**（用户反馈）：
缺省会静默按 8/1800 跑完，结果里根本看不出口径不是你想测的那个——缺了在解析期就拒绝，
开跑前直接失败。其余参数仍有缺省。

**1.0.21 起 `max_context_length` 也必填，且最小可用值 44048**：低于该阈值的过滤会把语料全部
丢掉，agentx 跑不出可用负载；原来的 `0 = 不过滤` 不再支持，缺省 0 也不再兜底——请填被测服务
真实的最大上下文（例如 128000）。

**被测服务硬要求（1.0.17 明示，#160）**：服务端必须暴露 profiling 指标（Configure Profiling
阶段要等它上报）。mock LLM 不报这些指标，agentx 在 mock 上只会等到超时——不是时限配置的
问题，加 timeout_seconds 只是延长等待；验证请接带 NPU / metrics exporter 的真实服务。

高级参数不在本文件声明：**直接写进输入 JSONL 就会生效**（平台对未声明字段放行，缺省值由
Runner 兜底）。可用字段：scenario、public_dataset、num_dataset_entries、
warmup_requests_per_lane、agentic_cache_warmup_duration、allow_short_run、offline、
hf_cache_dir、mmap_cache_dir、keep_cache、use_server_token_count。
例：{"concurrency":8,"benchmark_duration_seconds":1800,"max_context_length":128000,"dataset_dir":"cc-traces","offline":true,"num_dataset_entries":100}

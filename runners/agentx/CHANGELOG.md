# agentx 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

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

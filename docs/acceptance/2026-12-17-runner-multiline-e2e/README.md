# Runner 多行 JSONL / input_cardinality — 端到端验收记录（2026-12-17）

基线：`origin/main` `e6c4bb6`（v0.15.1）之上的工作树改动（未提交）。
运行环境：WSL Ubuntu、Python 3.12.3、bash/jq/curl；**离线 mock / stub**，不需要 Docker、GPU、真实模型或外网。

## 一句话结论

- **30 / 30 用例通过**：9 个改动 Runner 的 30 个端到端用例全部符合预期（0 失败）。
- 测量类 Runner（agentx / aisbench-acc / aisbench-perf / aisbench-sla）单组与多组输入均跑通：每组独立执行、产物隔离、`result.json` 按 `labels.group` 聚合，`result.csv`/`result.html` 可横向查看。
- 单条 Runner（exist-deploy / mock-deploy / genet-clean）单条输入正常；**第二条有效记录在提交前被拒绝**（Runner 独立运行同样 `exit 2`、无部署/清理副作用）。
- 预检失败路径均在任何执行/网络请求之前返回 `exit 2` + `VALIDATION_ERROR`，并给出行号/组号。

## 人类可读报表（直接打开）

| 文件 | 内容 |
|---|---|
| [`acceptance-report.html`](acceptance-report.html) | **自包含 HTML 总报告**：30 个用例总览、各 Runner 汇总、逐用例产物链接、按 Runner 展开的指标明细（无脚本/外链，可直接用浏览器打开） |
| [`acceptance-results.csv`](acceptance-results.csv) | 30 个用例的验收总览（UTF-8 BOM，Excel 可直接打开）：结果、说明、输入、exit、status/error、metrics 数、group、产物路径 |
| [`acceptance-metrics.csv`](acceptance-metrics.csv) | 所有用例的指标长表（397 行）：runner / case / group / metric / statistic / value / unit / sample_size / labels |

> Runner 原生产物：`aisbench-sla` 产出 `result.json` + `result.csv` + `result.html`；`agentx` / `aisbench-acc` / `aisbench-perf` 产出 `result.json` + `result.csv`；`endpoint-probe` / `sleep` 按其契约产出 `result.json`；`exist-deploy` / `mock-deploy` 产出 `deploy-state.json` + `exports.env`；`genet-clean` 产出日志。每个用例的具体文件见 `evidence/` 与总报告里的链接。

## 本次改动的 Runner 汇总

| Runner | 版本（旧 → 新） | `input_cardinality` | 本次改造内容 | 本次 mock 端到端 |
|---|---|---|---|---|
| `agentx` | 1.0.22 → **1.0.23** | 默认 `multi` | 每行独立运行；产物 `agentx/g<N>/`、日志 `logs/agentx-g<N>.log`；`labels.group`；`result.csv`；部分失败继续 | stub agentx CLI |
| `aisbench-acc` | 3.0.1 → **3.0.2** | 默认 `multi` | 逐行独立 normalize/执行；`acc_out/g<N>/` 隔离；`labels.group`；根 `result.csv` + `accuracy_result.csv` 带 group | stub ais_bench |
| `aisbench-perf` | 3.0.1 → **3.0.2** | 默认 `multi` | perf / prefix / 混合多组独立执行；`labels.group` + prefix 轮次改 `labels.round`；`result.csv` 与旧 CSV 带 group | stub ais_bench + mock `/metrics` HTTP 服务 |
| `aisbench-sla` | 0.8.4 → **0.8.5** | 默认 `multi` | 从“合并覆盖”改为每行一组；`sla_out/g<N>/`、`<work_path>/argus-g<N>` 隔离；多组 `result.json` / `result.csv` / 自包含 `result.html` | mock vLLM HTTP 服务 + stub ais_bench |
| `endpoint-probe` | 1.0.8 → **1.0.9** | 默认 `multi` | 逐组独立探测；全就绪才成功；可重试失败继续其余组、不可重试失败跳过后续组；三项指标带 `labels.group` | 真实 HTTP mock OpenAI（支持 SSE / 故障注入） |
| `sleep` | 1.0.1 → **1.0.2** | 默认 `multi` | 每条记录独立校验，累计等待各组 `duration_seconds`；`workload.groups` 摘要 | 无服务（纯等待） |
| `exist-deploy` | 1.0.8 → **1.0.9** | **`single`** | 仅接受一条有效 JSON 记录；多条 `exit 2` + `deploy-state` 失败，不探测 `/models`、不写 exports | mock `/models` HTTP 服务 |
| `mock-deploy` | 1.2.10 → **1.2.11** | **`single`** | 仅接受一条有效 JSON 记录；多条 `exit 2` + `deploy-state` 失败，不探测 `/models`、不写 exports | mock `/models` HTTP 服务 |
| `genet-clean` | 1.0.7 → **1.0.8** | **`single`** | 仅接受一条有效 JSON 记录；多条 `exit 2` + VALIDATION_ERROR，零 Genet 请求 | stub Genet HTTP 服务 |

> 平台侧同批改动：新增可选字段 `input_cardinality`（仅 `input_format: jsonl`，缺省 `multi`），`single` 在多记录时返回 `TOO_MANY_RECORDS`；Web 提交页单条模式隐藏“添加记录”并改为单条 JSON 文案；数据库迁移 `0013_runner_input_cardinality.sql`。详见仓库改动与 `summary.json`。

## Mock 服务说明（重要）

| 用途 | 使用的 mock / stub | 实际覆盖 |
|---|---|---|
| endpoint-probe | `runners/endpoint-probe/tests/mock_openai.py` | 真实 HTTP：`GET /v1/models`、流式/非流式 `POST /v1/chat/completions`，故障注入（`--fail-mt/--fail-status`） |
| aisbench-perf prefix | `runners/aisbench-perf/tests/mock_endpoint.py` + `runners/aisbench-prefix/tests/fakepkgs`（无真 transformers 时） | 真实 HTTP `GET /metrics` 推进前缀计数器；`/v1/models` |
| aisbench-sla | `runners/aisbench-sla/tool/tests/mock_vllm.py` + `stub_aisbench.py` | 真实 HTTP mock vLLM（`/v1/*`、`/metrics`） |
| exist-deploy / mock-deploy | `runners/exist-deploy/tests/stub_models.py` | 真实 HTTP `GET /v1/models`（2048 模型，带请求计数 `/__requests`） |
| genet-clean | `runners/genet-clean/tests/stub_genet.py` | 真实 HTTP stub Genet（release/pods/DELETE，计数器 `/__counters`） |
| agentx | `runners/agentx/tests/stub_agentx.py`（经 `agentx_cmd`） | 模拟 agentx CLI 产出标准导出文件；**不发起真实模型请求** |
| aisbench-acc | `runners/aisbench-acc/tests/stub_aisbench.py` | 模拟 ais_bench 写出 summary/results 文件；**不发起真实模型请求** |
| aisbench-perf perf 模式 | `runners/aisbench-perf/tests/stub_aisbench.py` | 模拟 ais_bench 汇总表；**不发起真实模型请求** |

> 说明：acc、perf 的 perf 模式、agentx 没有真实模型推理入口（仓库本身以其 stub 作为离线回归接缝），因此这三处的“服务”是工具级 stub，不是 HTTP mock。其余涉及网络链路的 Runner 均通过真实本机 HTTP mock 服务完成端到端。

## 用例矩阵（30 个全部 PASS）

图例：`OK` = 断言全通过；`exit` = Runner 退出码；`groups` = `result.json` metrics 的 `labels.group` 集合。
逐用例的完整断言、输入原文、stdout/stderr、产物均在 `evidence/<runner>/<case>/`，机器可读清单见 `summary.json`。

### 1. agentx（stub agentx CLI）

| 用例 | 输入 | exit | groups | 关键观察 |
|---|---|---:|---|---|
| `single` | 1 条：concurrency=4 / duration=1800 / max_context=128000 | 0 | 1 | 23 metrics；产物在 `agentx/`；日志 `logs/agentx.log`；`labels.group=1` |
| `multi` | 2 条：4/1800/128000/entries=8 与 2/1800/64000/entries=4（中间有注释/空行） | 0 | 1,2 | 46 metrics；`agentx/g1` + `agentx/g2`；`logs/agentx-g1.log`/`g2.log`；`result.csv` 两组；`workload.groups` 保留两组参数 |
| `multi-partial-fail` | 同上，第 2 组注入失败（`STUB_FAIL_CONCURRENCY=2`） | 0 | 1 | 整体 succeeded、error=null；仅第 1 组 23 metrics；notes 写明第 2 组失败；`result.csv` 保留第 2 组 failed 行 |
| `multi-invalid-precheck` | 第 1 行合法；第 2 行缺必填 `{"concurrency":2}` | 2 | — | VALIDATION_ERROR，消息含“第 2 行/第 2 组/缺少必填参数”；未产生任何 `agentx/` 产物 |

证据示例：[multi result.json](evidence/agentx/multi/out/result.json)、[multi result.csv](evidence/agentx/multi/out/result.csv)、[partial-fail result.json](evidence/agentx/multi-partial-fail/out/result.json)。

### 2. aisbench-acc（stub ais_bench）

| 用例 | 输入 | exit | groups | 关键观察 |
|---|---|---:|---|---|
| `single` | 1 条：gsm8k，默认 max_out_len/batch_size | 0 | 1 | 2 metrics（accuracy/score）；旧布局 `acc_out/ds1_gsm8k.../model_config.py`；`result.csv` 与 `accuracy_result.csv` 一致且带 group |
| `multi` | 2 条同一数据集：max_out_len 128/256，batch_size 8/32；注入组分数 0.1111 / 0.2222 | 0 | 1,2 | 4 metrics；accuracy 分别 0.1111 / 0.2222；`acc_out/g1`、`g2` 配置各自生效；`workload.groups` 保留两组参数 |
| `multi-partial-fail` | 第 1 组 gsm8k 失败；第 2 组 aime2024 得 0.3333 | 0 | 2 | 整体 succeeded、error=null；仅第 2 组 metrics；notes 记录失败组；`result.csv` 含第 1 组 failed 行与第 2 组成绩；两组目录均存在（第 2 组未被中止） |
| `multi-invalid-precheck` | 第 1 行合法；第 2 行（原文件第 4 行）max_out_len=0 | 2 | — | VALIDATION_ERROR，消息含“第 4 行/第 2 组/max_out_len”；`acc_out/g1` 不存在 |

证据示例：[multi result.csv](evidence/aisbench-acc/multi/out/result.csv)、[multi result.json](evidence/aisbench-acc/multi/out/result.json)、[partial-fail result.json](evidence/aisbench-acc/multi-partial-fail/out/result.json)。

### 3. aisbench-perf（stub ais_bench；prefix 走 mock `/metrics` HTTP 服务）

| 用例 | 输入 | exit | groups | 关键观察 |
|---|---|---:|---|---|
| `single-perf` | 1 条 perf：batch_size=16 / max_out_len=192 | 0 | 1 | 37 metrics；旧目录 `perf_out/ds01_gsm8k.../aisbench_args.phase.json`；`result.csv` 仅第 1 组 perf |
| `multi-perf` | 2 条 perf：batch_size 8/32、max_out_len 128/256（含注释行） | 0 | 1,2 | 74 metrics；`perf_out/g1`、`g2` 模型配置各自生效；日志 `logs/g1`、`g2`；`result.csv` + `aisbench_result.csv` 均带 group 1/2 |
| `multi-prefix` | 2 条 prefix：input_len 256/320，seed 7/11 | 0 | 1,2 | 64 metrics；prefix 指标 `labels.group`=记录组、`labels.round`=轮次；命中率非 0；`prefix_out/g1`、`g2` 各自数据集/JSONL；`result.csv` 与 `prefix_bench_result.csv` 均带 group |
| `mixed-perf-prefix` | 第 1 条 perf，第 2 条 prefix | 0 | 1,2 | 69 metrics；组 1 有 `ttft`、组 2 有 `prefix_cache_hit_rate`；`perf_out/g1` 且 `prefix_out/g2`，不串目录；`workload.mode=mixed`、`groups[].mode=perf/prefix` |
| `multi-invalid-precheck` | 第 1 行合法；第 2 行 batch_size=0 | 2 | — | VALIDATION_ERROR，消息含“第 2 行/第 2 组/batch_size”；未创建 `perf_out` |

证据示例：[multi-perf result.json](evidence/aisbench-perf/multi-perf/out/result.json)、[multi-prefix result.json](evidence/aisbench-perf/multi-prefix/out/result.json)、[mixed result.csv](evidence/aisbench-perf/mixed-perf-prefix/out/result.csv)。

### 4. aisbench-sla（mock vLLM HTTP + stub ais_bench）

| 用例 | 输入 | exit | groups | 关键观察 |
|---|---|---:|---|---|
| `single` | 1 条：sla `ttft.avg:100000`, max=2, max_probes=2 | 0 | 1 | 8 metrics；`result.json/html/csv` 与 `sla_out/g1/sla_summary.json` 齐全；`labels.group=1` |
| `multi` | 2 条：组 1 `ttft.avg:100000`, max=2, dataset_type=normal, repeat_rate=0%`；组 2 `ttft.avg:300`+`tpot.avg:1000`，省略 max/dataset_type/repeat_rate | 0 | 1,2 | 16 metrics；`sla_max_concurrency` 组 1=2、组 2=4；`sla_out/g1`、`g2` 分别有摘要与 `group.json`；实际 work_path 为 `argus-g1/g2`；`result.html` 含“实验组 1/2”及各组 SLA 且无 `<script>`；组 2 未继承组 1 参数（dataset_type=prefix_cache、repeat_rate=0.9、max=256） |
| `multi-partial-fail` | 组 1 达标；组 2 `ttft.avg:1` 无可行并发 | 0 | 1 | 整体 succeeded、error=null；仅组 1 有 metrics；notes 含 `g=2` 与 `SLA_NO_FEASIBLE_CONCURRENCY`；`group.json` 记录 rc=3；`result.csv/html` 仍呈现两组 |
| `multi-invalid-precheck` | 组 1 合法；组 2 `repeat_rate:"150%"` | 2 | — | VALIDATION_ERROR，消息含“第 2 行/组 2/repeat_rate”；预检失败未运行任何组（无 `sla_out/g1`） |

证据示例：[multi result.json](evidence/aisbench-sla/multi/out/result.json)、[multi result.html](evidence/aisbench-sla/multi/out/result.html)、[multi result.csv](evidence/aisbench-sla/multi/out/result.csv)。

### 5. endpoint-probe（真实 HTTP mock OpenAI）

| 用例 | 输入 | exit | groups | 关键观察 |
|---|---|---:|---|---|
| `single` | 1 条：wait_timeout_seconds=5 | 0 | 1 | 3 metrics 全带数字 `group=1`；workload 为旧键（无 groups/group_count）；实际 1 次 chat、0 次 `/models`；最后 HTTP=200 |
| `multi` | 组 1：wait=5/interval=1/max_tokens=2/stream=false；组 2：`{}`（默认 600/15/1/true）；未给 model_name | 0 | 1,2 | 6 metrics；workload.groups 两组参数各自独立（组 2 默认值正确）；实际 `/models` 只 1 次、chat 2 次（首请求 max_tokens=2 且无 stream / 次请求 max_tokens=1、stream=true）；`raw/group-1`、`group-2` 分别保留响应 |
| `multi-partial-retryable` | 组 1 正常；组 2 wait=1/max_tokens=2 遇 mock 500；组 3 正常 | 1 | 1,2,3 | 整体 failed、`PRECHECK_FAILED`、retryable=true；error.detail.group=2；三组各有 3 metrics；workload.groups 状态 `succeeded/failed/succeeded`；chat 请求至少 3 次且最后一次属第 3 组（校验“可重试失败继续后续组”）；notes 标注成功/失败组 |
| `multi-invalid-precheck` | 组 1 合法；组 2 max_tokens=0 | 2 | — | VALIDATION_ERROR，消息含“第 2 行/第 2 组/max_tokens”；对 mock 服务 **零 HTTP 请求**（含 `/models`） |

说明：该预检失败用例的 `result.json` 仍可能包含已解析组的 skipped/全 0 指标（未执行任何探测），属现有失败结果结构，不影响零请求断言。

证据示例：[multi result.json](evidence/endpoint-probe/multi/out/result.json)、[multi requests.jsonl](evidence/endpoint-probe/multi/requests.jsonl)、[partial result.json](evidence/endpoint-probe/multi-partial-retryable/out/result.json)。

### 6. sleep（无外部服务）

| 用例 | 输入 | exit | 关键观察 |
|---|---|---:|---|
| `single` | 1 条 duration_seconds=1 | 0 | 实际耗时约 1s；`workload.duration_seconds=1`、`group_count=1`、`groups=[{group:1,duration_seconds:1}]` |
| `multi` | 3 条：1 / 0 / 1（中间空行 + 注释行） | 0 | 实际耗时约 2s（1+0+1）；`duration_seconds=2`、`group_count=3`、groups 时长 `[1,0,1]`；notes 说明三组累计 |
| `multi-invalid-precheck` | 第 1 行 duration=1；第 2 行 -1 | 2 | VALIDATION_ERROR，消息含“第 2 行/第 2 组”；耗时 <1s，证明未先睡第 1 组 |

证据示例：[multi result.json](evidence/sleep/multi/out/result.json)、[multi logs/sleep.log](evidence/sleep/multi/out/logs/sleep.log)。

### 7. deploy / clean：单条约束（`input_cardinality: single`）

| Runner | 用例 | 输入 | exit | 关键观察 |
|---|---|---|---:|---|
| `exist-deploy` | `single` | 1 条 `{"url": mock/v1}`（未给 model_name） | 0 | phase=ready；从 mock `/models` 取首项 `stub-first-model` 并写 `exports.env`；mock `/models` 请求计数 1 |
| `exist-deploy` | `multi-rejected` | 2 条有效 `{"url": ...}` | 2 | deploy-state phase=blocked、failure.code=VALIDATION_ERROR、reason=input_cardinality_single、消息含“第 2 行/仅接受单条记录”；无 `exports.env`；mock `/models` 请求计数 **0** |
| `mock-deploy` | `single` | 1 条 `{}`（url 来自 env） | 0 | phase=ready；mock `/models` 首项导出；mock 请求计数 1 |
| `mock-deploy` | `multi-rejected` | 2 条 `{}`（中间有注释行） | 2 | phase=blocked、VALIDATION_ERROR/input_cardinality_single、消息含“第 3 行/仅接受单条记录”；无 `exports.env`；mock 请求计数 **0** |
| `genet-clean` | `single` | 1 条 `{}`（前后注释/空行） | 0 | 访问 stub Genet 完成幂等清理（delete/get_release/get_pods 有计数）；日志有结论 |
| `genet-clean` | `multi-rejected` | 2 条 `{}`（注释/空行分隔） | 2 | 日志含“第 4 行/仅接受单条记录/VALIDATION_ERROR”；stub Genet 的 delete/get_release/get_pods 计数全 0 |

说明：`deploy-state.json` 中 `failure.code=VALIDATION_ERROR` 是本次 runner 侧写入；平台任务由提交期 `TOO_MANY_RECORDS` 拦截，独立运行不进入平台调度。

证据示例：[exist-deploy multi state](evidence/exist-deploy/multi-rejected/out/deploy-state.json)、[mock-deploy multi state](evidence/mock-deploy/multi-rejected/out/deploy-state.json)、[genet-clean multi log](evidence/genet-clean/multi-rejected/out/logs/clean.log)。

## 平台 / 前端回归（同批改动）

- `server`：`go test ./... -count=1` 全量通过（含 `input_cardinality` 解析/默认/拒绝、`ValidateInputCardinality` 的 `TOO_MANY_RECORDS`、orchestrator/assemble、store/API DTO 测试）。
- `tools/contract`：`go test ./... -count=1` 通过（OpenAPI 与稳定 issue code 文档一致性）。
- Web：`tsc -b` + `vite build` 通过；目标 Playwright 21 条通过（JSONL 基数校验 + 单条 Runner 编辑器文案/禁止添加记录 + 已有多条保留/删除）。
- Runner 现有测试补充：aisbench-acc smoke/单测、aisbench-perf 49 unittest + 10 节 smoke、aisbench-sla 宿主单测 + Docker stub 冒烟、sleep 17 项、endpoint-probe 28 项、三个 deploy/clean Runner 75/75/31 项均通过；`runnerlint` 11/11 通过。

## 复现方式

```bash
# WSL / Linux（依赖 bash、jq、curl、python3）
python3 docs/acceptance/2026-12-17-runner-multiline-e2e/harness.py
```

- `harness.py`：本次验收脚本（起 mock 服务、逐用例运行、断言、落证据、生成 `summary.json`）。
- `build_report.py`：从 `summary.json` 与 `evidence/` 生成上面的 HTML + 两份 CSV。
- `harness-run.log`：本次完整运行输出（30 行 PASS + 总计）。
- `summary.json`：30 个用例的机器可读清单（exit、断言、指标数、分组、notes、部署状态等）。
- `evidence/`：每个用例的 `params.jsonl`、`command.json`、`runner.stdout.log`、`runner.stderr.log`、`meta.json` 与 `out/` 产物（约 0.9 MB）。prefix 模式的运行时临时工作树 `work/`、`.cwd/`（含指向 `/tmp` 的符号链接与临时模型配置）只在本机运行时存在，不随仓库快照提交；隔离后的 `prefix_out/g<N>/` 结果 CSV/JSONL/日志仍保留。

## 未覆盖 / 限制

- 所有验证均基于仓库自带 **stub / mock**，未在真实 AISBench、真实 vLLM/模型权重、真实 Genet 集群上运行；真实发布镜像仍需按 Runner 发布流水线构建。
- `agentx` 的 stub 不发起 HTTP 到被测服务；`aisbench-acc` 与 `aisbench-perf` 的 perf stub 同样不发起真实推理请求（仓库既有离线测试口径）。
- deploy/clean 的多条拒绝在独立运行时写入的状态码为 runner 侧 `VALIDATION_ERROR`；平台侧提交拦截由 `TOO_MANY_RECORDS` 负责，二者路径不同已在上面说明。
- 本记录是工作树未提交改动的验收快照，不是已发布版本。

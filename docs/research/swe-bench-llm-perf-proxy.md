# SWE-bench 的 LLM API 性能观测：内置服务与透明代理设计

> 设计日期：2026-12-21  
> 关联：[`swe-bench-service-design.md`](swe-bench-service-design.md)（独立执行服务）、[`swe-bench-runner-feasibility.md`](swe-bench-runner-feasibility.md)（初版调研）。  
> 本文回答两件事：① `swe-bench-service` 能否像 `mock-llm` 一样做成 Argus chart 的内置服务；② 如何记录 SWE-bench 解题阶段**所有 LLM API 请求**的 TTFT、TPOT 等性能指标。**2026-12-21 追加实现：** chart 已加入可选的 `sweBenchService` / `sweBenchPerfProxy` 模板；性能代理已落地到 `tools/swe-bench-perf-proxy/`（OpenAI Chat/Completions/Responses、Anthropic、真流式转发、JSONL、Prometheus、summaries、本地 tokenizer 回退）；rollout Runner `runners/swe-bench-agent/` 已接入 mini-swe-agent 并通过本地 mock streaming LLM + 真实代理 E2E 验证。

## 0. 先澄清两个阶段

SWE-bench 的完整链路有两个性质完全不同的阶段：

| 阶段 | 做什么 | 是否调用 LLM API | 现有 PoC 是否覆盖 |
|---|---|---|---|
| **推理 / rollout（解题）** | SWE agent 读 issue、反复调用模型、执行工具，最终产出 `model_patch` | **是**，每个实例有几十到几百个流式请求 | **是**（`swe-bench-agent` + mini-swe-agent + perf proxy；本地 mock 已验证，真实 SWE-bench Docker 环境未验证） |
| **评测（evaluation）** | 把已有 `model_patch` 应用到实例环境、跑测试、判 resolved | **否**（测试代码通常不发 LLM 请求） | 是：`swe-bench-service` + `swe-bench-eval` |

因此：

- 之前设计的 `/metrics`、Pod CPU/内存、`resolved_rate` 等是**评测执行性能/质量**；它们不是 LLM 的 TTFT/TPOT。
- 要记录“SWE Bench 所用到的所有 API 请求的 TTFT、TPOT”，必须在**解题阶段的 agent 与模型服务之间**加观测点。最通用的办法是一个**透明流式代理（swe-bench-perf-proxy）**：SWE agent 的模型 base URL 指向它，它原样转发到真正的模型网关/负载均衡（包括已有的 PD 分离 router），同时在转发路径上解析 SSE 并计时。
- 如果某些 agent 不走 HTTP SDK、或硬编码了模型地址，则代理无法自动覆盖；需要在 agent Pod 启动时注入 `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL`（或对应的自定义 endpoint 配置），必要时用 per-instance 代理路由或 sidecar 透明转发。**“所有请求”= 所有经过被配置的模型入口的 HTTP 请求**，这一点要在验收中明确。

## 1. `swe-bench-service` 能否作为 Argus 内置服务

**可以，推荐做成 Argus Helm chart 的可选内置组件**，类似现有 [`deploy/charts/argus/templates/mock-llm.yaml`](../../deploy/charts/argus/templates/mock-llm.yaml) 的 `mockLlm`：

- 在 `values.yaml` 增加 `sweBenchService.enabled`、`image`、`existingSecret`、`datasetPvc`、`statePvc`、`imagePrefix`、worker 资源/节点池/并发等配置；
- 新增 `templates/swe-bench-service.yaml` 渲染 Deployment/Service/ServiceAccount/Role/RoleBinding（以及可选的 worker namespace/PVC 说明）；
- `swe-bench-eval` Runner 仍作为 `runners/swe-bench-eval/` 的固定镜像 Runner，由现有 runner 发布流水线构建；它调用的服务地址由 chart 注入；
- 默认建议 `enabled: false`（需要额外数据集、镜像、worker 资源与 RBAC；与默认开启的 `mockLlm` 不同），部署时显式开启。

### 1.1 与 `mockLlm` 的关键区别

| 点 | `mockLlm` | `sweBenchService` |
|---|---|---|
| 权限 | `automountServiceAccountToken: false`，不访问 K8s API | 必须挂载专用 ServiceAccount，只在 worker namespace 有创建/删除 Job、读取 Pod 日志、管理 ConfigMap 的有限权限 |
| 运行负载 | 只跑一个推理 mock 容器 | 控制面服务本身；另在专用 namespace 启动**每实例一个 Job/Pod**，运行不可信模型补丁与测试 |
| 隔离 | 在 Argus release namespace 内 | **绝不能与 Argus 控制面共用 namespace**；实例 Pod 在独立 `argus-swe`（或可配置 worker namespace），最好专用节点池/RuntimeClass |
| 数据/状态 | 无状态 | 需要 dataset parquet（PVC/只读挂载）与 state 目录（SQLite/PVC，生产 PostgreSQL） |
| 生命周期 | 随 Argus chart 升级 | 服务可随 chart；实例 Pod 由服务管理，**不是** Argus Executor 的 Job；uninstall 时不要误删 dataset PVC |

建议 chart 结构：

```text
release namespace: argus
  Deployment argusd, Runner, mock-llm, ...（已有）
  ServiceAccount swe-bench-service? 或直接部署在 argus-swe
worker namespace: argus-swe（独立 PSA/配额/节点池）
  ServiceAccount swe-bench-service
  Role swe-bench-workload-manager（仅本 namespace）
  Deployment swe-bench-service + Service swe-bench-service:8080
  Job/Pod sweb-*（每实例，实例 Pod 不挂 SA token）
```

推荐把 `swe-bench-service` 本身也部署在 `argus-swe` namespace，使用该 namespace 的 SA/Role；不要复用 `argusd` 的 ServiceAccount，也不要给 Argus 控制面已有的 Role 顺手加上 `pods/log`、`configmaps` 写等权限。跨 namespace 的 Helm 资源（Namespace/Role/Deployment）可以放在同一个 chart 的模板里，也可以拆成 `deploy/charts/swe-bench-service` 子 chart；前者更像“内置”，后者权限边界更清晰。无论哪种，chart 只引用**已有 PVC/Secret**（或要求 operator 预创建），并给 dataset PVC 加 `helm.sh/resource-policy: keep` 语义，避免卸载误删。

### 1.2 需要新增的 chart values（建议）

```yaml
sweBenchService:
  enabled: false
  namespace: argus-swe            # worker 专用；不要用 argus
  image: {repository: harbor.internal/ucm-system/argus-swe-bench-service, tag: "0.1.0", digest: ""}
  existingSecret: swe-bench-service-secret
  dataset: {existingClaim: swe-bench-dataset, path: /data/swe-bench-verified.parquet}
  state: {existingClaim: swe-bench-state}
  imagePrefix: harbor.internal/dockerhub-proxy/
  maxConcurrentPods: 8
  worker:
    cpuRequest: 500m; cpuLimit: "2"
    memoryRequest: 1Gi; memoryLimit: 4Gi
    ephemeralRequest: 5Gi; ephemeralLimit: 20Gi
    nodeSelector: {}; tolerations: []; runtimeClassName: ""
  networkPolicy:
    enabled: true
```

`swe-bench-perf-proxy`（见 §2）可作为同一 chart 的另一个可选组件（`sweBenchPerfProxy.enabled`），或独立 Deployment；不要把它塞进 `argusd` 进程或 `swe-bench-service` 的数据面。若把服务地址固定为 `<release>-swe-bench-service.<namespace>.svc:8080`，在 `runner.yaml` 的 env default 和 NetworkPolicy 中统一该 DNS；runner 镜像发布仍走 `ghcr.io/.../argus-runner-swe-bench-eval:<version>` 或内网覆盖。

## 2. LLM API 性能观测：透明流式代理

### 2.1 拓扑

```text
SWE agent Pod（解题阶段）
   │  OPENAI_BASE_URL / ANTHROPIC_BASE_URL
   ▼
swe-bench-perf-proxy（ClusterIP，多副本无状态）
   │  原样转发 HTTP + SSE；只旁路解析计时
   ▼
已有模型网关 / PD 分离 router（prefill/decode 负载均衡）
   ▼
LLM 推理实例

旁路：
  proxy -> 每请求 JSONL/DB（task_id / instance_id / request_id / 指标）
  proxy -> Prometheus /metrics（有界 labels 的直方图/计数器）
  评测服务 swe-bench-service -> 独立的评测 Pod 指标/质量（互不混淆）
```

性能代理**只做观测与转发**，不实现 PD 调度、不选择 prefill/decode 实例、不改写模型请求语义。若已有 PD router，代理放在 agent 与 PD router 之间；若想让 PD router 自己产指标，则需要在 router 中嵌入同样的 SSE 计时器，但这会把观测耦合到特定 vLLM-Ascend 示例。

### 2.2 协议、流式转发与身份关联

- 支持至少 OpenAI `/v1/chat/completions`（SWE agent 最常见）、`/v1/completions`、`/v1/responses`、Anthropic `/v1/messages`；未知 `/v1/*` 路径透明转发并记录基础 HTTP 时延/状态码。协议解析器按 `Content-Type`、SSE `event:`/`data:` 与 JSON 形状选择。
- **必须真流式**：使用 FastAPI `StreamingResponse` + `httpx.AsyncClient.stream(...).aiter_bytes()`，每个上游 chunk 立刻 `yield` 给客户端，不等待完整响应。使用增量 UTF-8 解码/SSE 边界解析（能处理跨 chunk 的半个多字节字符、多行 `data:`、`[DONE]`、注释心跳）。客户端断开时关闭上游连接；上游在首 chunk 前失败时返回真实 HTTP 状态/错误体；已开始流式后不再重试。
- **不要改写响应字节**（不做 OpenAI↔Anthropic 翻译、不注入/删改 chunk），否则会改变 agent 观察到的模型行为。只旁路解析副本。是否为了拿到 usage 而给 OpenAI 请求补 `stream_options.include_usage` 需要单独开关并验证所有上游/代理兼容；默认不改请求。
- 身份关联：在 agent Pod 上注入 `OPENAI_BASE_URL=http://swe-bench-perf-proxy.<release-namespace>.svc:8080/r/<route-token>/v1`（默认 chart 在 release namespace，即 `argus`；或等价的 `ANTHROPIC_BASE_URL`）；代理把 `<route-token>` 映射到 `(task_id, attempt_no, runner_seq, instance_id, agent_run_id)`，转发上游时剥离路由前缀。这样不要求任意 agent 发送自定义 header。也可支持 `X-SWE-Task-Id`、`X-SWE-Instance-Id` 等可选 header 作为更直接的关联；不要把 API key 放 URL。
- 记录 `request_id`（代理生成）、`trace_id`、`parent_id`（可选 agent turn/step 由请求头或路径传入）、`api`、`model`、`stream`、开始/首 token/结束时间。请求体默认不落盘（避免泄漏 prompt/代码/凭据）；如需调试录制，设置开关、脱敏并限制大小。

### 2.3 指标定义（与 EvalScope / ClawPerf 对齐）

以 **流式响应** 为主；时间用单调时钟（`time.perf_counter`），单位毫秒输出：

| 指标 | 定义/公式 | 备注 |
|---|---|---|
| `ttft_ms` | 请求发送（或代理收到请求并开始转发）到**第一个 token-bearing 输出 chunk** 的时间 | 要明确“首个语义输出”范围；见下方协议口径 |
| `ttft_reasoning_ms` / `ttft_visible_ms` | 分别到首个 reasoning token / 首个可见内容（content 或 tool call） | 参考 ClawPerf `AgentClient` 对 thinking/visible 的区分；SWE agent 常先出 tool call，不能只把 `delta.content` 当首 token |
| `e2e_ms` | 请求开始到响应完整结束 | 包含 TTFT 与 decode |
| `tpot_ms` | `(e2e_s - ttft_s) / (completion_tokens - 1)`，仅 `stream=true` 且 `completion_tokens > 1` | **EvalScope `BenchmarkData.finalize()` 的公式**（见下）；token 数 <=1、非流式、usage 缺失时写 `null`，不要造 0 |
| `inter_chunk_ms` / `itl_ms` | 相邻 token-bearing chunk 的时间差；报告 mean/p50/p95 | chunk 可能包含多个 token（vLLM 批处理），与按 token 定义的 ITL 有差异；EvalScope 叫 `inter_chunk_latency`，应保留这个口径注释 |
| `decode_ms` / `output_tps` | `e2e - ttft`；`(completion_tokens - 1) / decode_s` 或 `completion_tokens / e2e_s` | 明确分子，避免与端到端吞吐混淆 |
| `input_tokens` / `output_tokens` / `cached_tokens` | 从响应 `usage` 解析；OpenAI `usage.prompt_tokens`、`completion_tokens`、`prompt_tokens_details.cached_tokens`；Anthropic `usage.input_tokens` / `output_tokens` / `cache_read_input_tokens`（按协议适配） | usage 可能只在最后一个 chunk（需 `stream_options.include_usage` 或上游默认提供） |
| `status` / `error_type` / `finish_reason` / `tool_call_count` | HTTP 状态/网络错误分类、结束原因、工具调用数 | 失败请求也计数（TTFT/TPOT 不可计算时为 null） |
| `upstream_ttfb_ms` / `proxy_overhead_ms` | 可选：上游首字节时间、代理转发首 chunk 的额外时间 | 用于判断代理自身是否影响性能 |

**协议口径注意：**

- EvalScope 1.12.0 的 `_parse_chat_delta()` 把 `content` 与 `reasoning_content`/`reasoning` 视为可观测输出，**不把纯 `tool_calls`/`function_call` delta 当首 token**。对 SWE agent 这会把“首个输出是工具调用”的请求 TTFT 记成后续 content 才出现的时间（甚至没有 content 时漏计）。因此性能代理应至少分别记录 `ttft_any_ms`（首个任意 token-bearing delta，包括 tool_calls/function_call）和 `ttft_visible_ms`/`ttft_content_ms`；比较 EvalScope/ClawPerf 数字时要注明口径，不能直接混用。
- 非流式请求（`stream=false`）：没有“首 token 到达”的线上观测，`ttft_ms`、`tpot_ms`、`inter_chunk_ms` 必须为 `null`，只记录 `e2e_ms` 与 usage；不要用 `e2e/output_tokens` 冒充 TPOT。若 SWE agent 使用非流式，建议在 agent 配置允许时强制流式。
- usage 缺失：已实现可选的本地 tokenizer 回退（`PERF_PROXY_TOKENIZER_PATH`，`tokenizers` 读取模型目录/tokenizer.json；记录 `token_count_source=tokenizer`）；未配置或输出为空时把输出 token/TPOT 标 null（`missing`）。如果上游只返回 `usage` 不含 `stream_options`，不能为了计数擅自改变请求语义；应和推理服务配置方确认。
- 多 choice/多并发流：按请求主 choice 计 TTFT/TPOT；额外 choice 单独记录或标注，不混入默认统计。多轮工具调用按**每个 HTTP 请求**记录，同时可汇总到每 turn/每实例/每任务。

### 2.4 聚合、存储与看板

- **逐请求明细**：JSONL 或 SQLite/ClickHouse（PoC 可用 JSONL），字段：`task_id`、`attempt_no`、`runner_seq`、`instance_id`、`agent_run_id`、`turn`、`request_id`、`api`、`model`、`stream`、`status`、`error_type`、`ttft_ms`、`ttft_reasoning_ms`、`ttft_visible_ms`、`tpot_ms`、`e2e_ms`、`inter_chunk_ms[]`（或 p50/p95）、`input_tokens`、`output_tokens`、`cached_tokens`、`finish_reason`、`tool_call_count`、`started_at`、`finished_at`。默认不存 prompt/response 正文。
- **Prometheus**：只放有界 label（`api`, `model`, `status`, `stream`, `agent`），**不要把 task_id/instance_id/request_id 放进 label**。建议：

```text
swebench_llm_requests_total{api,model,status,stream}
swebench_llm_ttft_seconds_bucket{api,model}        # histogram
swebench_llm_tpot_seconds_bucket{api,model}
swebench_llm_e2e_seconds_bucket{api,model}
swebench_llm_inter_chunk_seconds_bucket{api,model}
swebench_llm_tokens_total{api,model,kind}           # input/output/cached
swebench_llm_in_flight{api,model}
```

- **聚合维度**：按请求、agent turn、实例、task/attempt、模型、API 类型；p50/p90/p95/p99、均值、样本量 N、错误率、输入/输出 token、缓存命中率、吞吐、每个任务总 LLM 时间与 API 调用数。SWE-bench 质量指标（resolved）与性能指标分开呈现，避免把模型质量与推理性能混为一个结论。
- **与 Argus 的衔接**：
- 解题阶段的 Runner [`swe-bench-agent`](../../runners/swe-bench-agent/README.md) 已实现：用 mini-swe-agent 跑 SWE-bench，流式适配后的模型请求经 perf proxy 发出，结束时读取 `GET /v1/summaries?task_id=...&attempt_no=...&runner_seq=...` 和 `GET /v1/requests`，把 `llm_ttft`、`llm_tpot`、`llm_e2e`、`llm_requests`、`llm_*_tokens` 等写入自己的 Argus `result.json.metrics[]`（labels 带 model/source），原始明细放 `raw/llm-requests.jsonl`，并生成 `predictions.jsonl` 给 `swe-bench-eval`。
  - 当前 `swe-bench-eval` 只做 patch 评测，不调用 LLM；它不应被要求产出 TTFT/TPOT。若把 rollout 与 eval 放在同一个 Task，则仍应分两个 Runner（agent Runner -> eval Runner），各自输出自己的指标，并共享 predictions 文件。
  - 如果现有 PD router 已经暴露 vLLM/SGLang 的 `/metrics`，可额外采集 prefix-cache 命中、running/waiting 队列等（ClawPerf `system_metrics.py` 的 backend 映射可参考）；API 级 TTFT/TPOT 与这些服务端指标按 task/time window 关联，但不能互相替代。

### 2.5 代理自身开销与部署

- 无状态、可水平扩容；不要在代理里落大请求体同步写盘（异步批量写 JSONL/DB）。记录 `proxy_overhead_ms`，PoC 要测 P50/P95；高并发下代理 CPU/内存不足会人为增加 TTFT。
- 代理的 SSE 超时应大于 agent 最长等待（含慢首 token），但必须支持客户端断开时立刻取消上游；注意 FastAPI/uvicorn worker 数量、keep-alive、`proxy_buffering`（Ingress 侧若存在需关闭缓冲）与 TCP Nagle 等。
- 认证：代理转发上游 `Authorization`/API key 时不落日志；若使用独立代理 key，按 route-token 映射。代理与 agent 的流量走集群内 NetworkPolicy；如暴露给集群外 agent，需 TLS/Ingress 鉴权。
- 对“所有 API 请求”的验收需覆盖：并发实例、流式/非流式、工具调用、错误/超时/取消、客户端断开、usage 有无、Anthropic/OpenAI、代理重启/多副本；每个请求必须能从记录关联回 `task_id/instance_id`。

## 3. 复用 EvalScope / ClawPerf / router 代理的具体判断

### 3.1 EvalScope：复用公式/解析器/聚合器，不复用其客户端作为反向代理

在 ClawPerf 的 venv 中核对的是 **EvalScope 1.12.0**（Apache-2.0，ModelScope 团队）。ClawPerf `runner.py:204-221` 直接复用：

```python
from evalscope.perf.core.http_client import AioHttpClient
from evalscope.perf.plugin.api.openai_api import OpenaiPlugin
from evalscope.perf.utils.benchmark_util import MetricsAccumulator
```

并在请求结束后调用 `BenchmarkData.finalize(api_plugin)`（`runner.py` 约 L594-600 转成 `ttft_ms` / `e2e_latency_ms` / `tpot_ms`）。关键实现：

- `evalscope/perf/utils/benchmark_util.py` 的 `BenchmarkData.finalize()`：  
  `time_per_output_token = (query_latency - first_chunk_latency) / (completion_tokens - 1)`（仅 `completion_tokens > 1`）；`inter_chunk_latency` 来自 `chunk_times` 相邻差。  
- `evalscope/perf/plugin/api/default_api.py` 的 `StreamedResponseHandler` + `DefaultApiPlugin.process_request()`：增量 UTF-8/SSE 解析、`first_chunk_latency`、`inter_chunk_latency`、usage 解析；`_parse_chat_delta` 将 `content + reasoning_content/reasoning` 视作输出（纯 tool_calls 不计，前面已说明口径差异）。
- `OpenaiPlugin.parse_responses()`：有 usage 时优先 usage，无 usage 时可回退到 tokenizer；`MetricsAccumulator` 聚合平均值/分位数所需原始统计。
- **不可直接当服务端反向代理的原因**：`AioHttpClient`/`DefaultApiPlugin` 是**出站压测客户端**（aiohttp 发请求、收集 `BenchmarkData`），没有 FastAPI 入站转发/流式回传/取消传播。正确做法是：从 EvalScope 复用/适配纯 SSE 解析、timing 字段与聚合公式（或直接依赖其小模块），服务端转发层自己用 FastAPI + httpx 实现；许可证为 Apache-2.0，保留出处/版权声明。

### 3.2 ClawPerf：复用观测模型与经验，不直接复用其 RecordingProxy

- **可复用/借鉴**：
  - `clawperf/agent.py` 的 `AgentClient`：流式 TTFT 的测量思路，区分 `ttft_ms`（可见内容）、`ttft_thinking_ms`、`ttft_visible_ms`，记录每 turn `e2e_ms`、tokens、工具调用；`runner.py` 约 L1219-1228 用 `(e2e_ms - ttft_ms) / (output_tokens - 1)` 估算 turn 的 TPOT（与 EvalScope 公式一致）。
  - `clawperf/recorder.py` 的 `RecordedEntry` 数据字段、OpenAI/Anthropic 协议适配/translator 思路、`/benchmark/summary` 的汇总接口；`clawperf/system_metrics.py` 的 vLLM/SGLang/MindIE Prometheus 指标映射与轮询（用于服务端侧补充）。
  - ClawPerf 的 `Runner` 对 `MetricsAccumulator` 的使用与测试样例可作为口径参照。
- **不要直接复用 `RecordingProxy` 作为性能代理的原因**：
  - `recorder.py` 的 `forward_streaming()` 在返回前用 `async for line in resp.aiter_lines()` 收集完整 `chunks`，`create_app()` 的 `chat_completions` 在 `await proxy.forward_streaming(...)` 全部完成后才返回 `StreamingResponse(gen())`。也就是说它**先缓冲完整上游响应再重放**；对客户端来说 TTFT 被拖到上游结束，不能用于真实流式性能观测，也会改变 SWE agent 的交互行为。
  - 它把 Anthropic `/v1/messages` 翻译成 OpenAI 再转发（协议转换），不是透明代理；会改变模型/请求语义与 usage 字段。性能代理应旁路解析，保持原协议和字节。
  - `RecordedEntry` 只有 `ttft_ms`、`e2e_ms`、input/output tokens，没有 `tpot_ms`、分位数聚合或 Prometheus 指标；需要按 §2.3 补齐。
- 结论：**复用 ClawPerf/EvalScope 的 timing/解析/聚合模型与测试思想，重新写一个真流式转发层**；不要直接把 `RecordingProxy` 部署到 SWE agent 前面。

### 3.3 router 的 PD 分离代理：复用流式/取消模式，不复用 PD 调度逻辑

本地参考 checkout（用户提供）`D:\Project\router\vllm-ascend\examples\disaggregated_prefill_v1\load_balance_proxy_server_example.py` 中值得借鉴的是：

- `stream_service_response()`（约 L864-900）：`httpx.AsyncClient.stream` + `response.aiter_bytes()` 逐块 `yield`，首 chunk 前失败才重试；已开始输出后失败不重试，保留真实错误语义；
- `handle_completions_impl()`（约 L1023-1217）及 `generate_stream()`：`StreamingResponse`、客户端取消/断开时清理上游请求与资源、首 chunk 预读后回放；
- `with_cancellation` / `listen_for_disconnect` 的取消传播方式、首 chunk 之前的状态码/错误体处理。

不要复制它的 prefill/decode 调度、KV 传输、`stream_options` 处理、worker 多进程共享调度器或 `vllm` 依赖；这些是 PD router 的职责。性能代理只做协议感知的 pass-through 计时；若模型网关/PD router 需要选路，性能代理放在其前面即可。若团队希望减少一跳，也可把本设计的 SSE 计时器作为可选插件嵌入现有 router，但这会与特定 router 实现绑定，作为第二阶段优化。

## 4. 分期实施建议

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 性能代理 PoC**（独立于 Argus） | FastAPI+httpx 真流式 pass-through；支持 OpenAI Chat Completions（先做）与可扩展协议解析；按 §2.3 记录逐请求 JSONL 与 `/metrics`；用本地 mock SSE 上游做确定性测试 | 首 token 延迟/TPOT/ITL/E2E 与 mock 注入值一致（误差容限明确）；SSE 字节原样、分片跨 UTF-8/事件边界、非流式/缺 usage 为 null、客户端断开取消上游、上游错误透传；并发下无缓冲 |
| **P1 协议/身份/存储** | OpenAI Responses/Completions、Anthropic Messages 解析；route-token/headers 关联 task/instance；JSONL 落盘或 DB；Prometheus 直方图；Grafana 看板 | 任意并发 SWE agent 请求可按 task/instance/run 关联；不泄漏 API key/prompt；代理开销与吞吐实测 |
| **P2 Argus 集成** | chart 增加 `sweBenchService` 与 `sweBenchPerfProxy` 可选组件；agent Runner（rollout）注入 proxy base URL；rollout Runner 汇总并写 Argus metrics；eval Runner 独立不变 | `swe-bench-service` 作为 chart 可选内置组件可安装/升级/卸载（不误删数据集）；一个 Task 的 agent 指标与 eval 指标分别可见；NetworkPolicy/RBAC/PSA 通过 |
| **P3 生产化** | 多副本/HPA、PostgreSQL/ClickHouse、鉴权/TLS、与 PD router 的可选合并、负载与成本报告 | 故障/取消/重启不丢/不重复；性能回归基线 |

## 5. 待确认的设计选择

1. **首 token 口径**：SWE agent 大量使用 tool calls；默认主指标是否采用 `ttft_any`（content/reasoning/tool_calls 任一），同时保留 `ttft_visible` / `ttft_reasoning`？建议报告两者并固定对照口径。
2. **非流式 agent**：是否要求 SWE agent 强制 `stream=true`（否则无法测 TTFT/TPOT）；如果必须支持非流式，指标表中明确 null 与 E2E 口径。
3. **usage 来源**：模型网关是否支持 `stream_options.include_usage`/返回 usage；无 usage 时是否提供模型 tokenizer（EvalScope/ClawPerf 的 tokenizer 方案）或允许 null。
4. **代理部署位置**：放在现有 PD router 之前（推荐，少改动）还是把计时器嵌入 router；是否需要 sidecar 以覆盖硬编码 endpoint 的 agent。
5. **内置 chart 归属**：作为 Argus chart 的可选模板（更像内置）还是独立子 chart（权限更清晰）；`swe-bench-service` 是否允许在 chart 中创建专用 worker namespace/PVC，以及卸载时 dataset PVC 的保留策略。

## 6. 参考

- Argus chart 内置 mock 服务模式：[`deploy/charts/argus/templates/mock-llm.yaml`](../../deploy/charts/argus/templates/mock-llm.yaml)、[`deploy/charts/argus/values.yaml`](../../deploy/charts/argus/values.yaml) `mockLlm` 块、[`deploy/charts/argus/templates/rbac.yaml`](../../deploy/charts/argus/templates/rbac.yaml)。
- 当前独立服务与 Runner：[`tools/swe-bench-service/README.md`](../../tools/swe-bench-service/README.md)、[`runners/swe-bench-eval/README.md`](../../runners/swe-bench-eval/README.md)。
- ClawPerf：`D:/Project/ClawPerf/src/clawperf/runner.py`（EvalScope 复用、TTFT/TPOT 汇总）、`agent.py`（流式 TTFT/thinking 区分）、`recorder.py`（录制代理及缓冲行为）、`system_metrics.py`（后端 Prometheus 指标）。
- EvalScope 1.12.0（ClawPerf venv）：`evalscope/perf/utils/benchmark_util.py`（`BenchmarkData.finalize` TPOT 公式、`MetricsAccumulator`）、`evalscope/perf/plugin/api/default_api.py`（`StreamedResponseHandler`、`DefaultApiPlugin`、`_parse_chat_delta`）、`evalscope/perf/plugin/api/openai_api.py`（usage/tokenizer fallback）；Apache-2.0。
- PD 分离负载均衡代理示例：`D:/Project/router/vllm-ascend/examples/disaggregated_prefill_v1/load_balance_proxy_server_example.py`（`stream_service_response`、`generate_stream`、`handle_completions_impl`）。

## 7. 实现记录（2026-12-21）

- **内置服务**：`deploy/charts/argus/templates/swe-bench-service.yaml` + `values.yaml` 的 `sweBenchService` 块（默认关闭）。包含可选 Namespace、ServiceAccount、Role/RoleBinding、ConfigMap、Deployment、Service、可选 NetworkPolicy；渲染期校验独立 namespace、dataset/state claim、token secret。`helm template` 已验证默认不渲染、enabled 完整渲染。
- **内置性能代理**：`deploy/charts/argus/templates/swe-bench-perf-proxy.yaml` + `values.yaml` 的 `sweBenchPerfProxy` 块（默认关闭）；支持 upstream、route map、可选代理/上游鉴权 Secret、PVC/emptyDir、extraEnv；`automountServiceAccountToken: false`。`helm template` 已验证 enabled 渲染、缺失 upstreamURL 渲染失败。
- **性能代理 PoC**：`tools/swe-bench-perf-proxy/` 已实现 FastAPI+httpx 真流式 pass-through、增量 SSE 解析、OpenAI Chat/Completions/Responses + Anthropic observer、TTFT/TPOT/ITL/E2E、usage、JSONL、`/v1/summaries`、Prometheus `/metrics`、可选代理 token、route token/身份 header 关联；`tests/test_proxy.py` 覆盖解析分片、工具调用首 token、三协议/缺 usage/非流式、字节透传、路由、错误与鉴权（2026-12-21 本地全部通过）。
- **追加实现（同日）**：性能代理加入 `PERF_PROXY_TOKENIZER_PATH`（`tokenizers` 加载本地 `tokenizer.json`/模型目录），usage 缺失时回退计数并标 `token_count_source=tokenizer`；新增 `GET /v1/requests`；chart 代理模板支持 `tokenizerPath`/`tokenizer.existingClaim`。新增 [`runners/swe-bench-agent/`](../../runners/swe-bench-agent/README.md)：mini-swe-agent 2.4.6 的流式适配器、task/attempt/runner/instance 关联头、predictions、代理明细/汇总读取、Argus `llm_*` 指标与自包含 `result.html`；本地 mock streaming LLM + 真实代理 + 本地 tokenizer 的 E2E 通过（2 个流式 tool-call 请求、usage 缺失回退、token 脱敏）。
- **全容器化验证（同日）**：实际 build `swe-bench-agent:local`（镜像内 `mini-swe-agent 2.4.6`）与 `swe-bench-perf-proxy:local`，用私有 Docker 网络启动 mock LLM 容器 + 真实 proxy 容器（挂载本地 tokenizer）+ Runner 容器；`container_e2e.py` 验证 1 实例 submitted、2 个 streaming tool-call、`token_count_source=tokenizer`、`result.json` 14 个 `llm_*` 指标名、`result.html` 生成。本地构建使用缓存 Python 3.11 基础镜像与内网 PyPI 镜像（通过 `BASE_IMAGE`/`PIP_INDEX_URL`/`INSTALL_OS_PACKAGES` build args），默认 `python:3.11-slim-bookworm` 基础镜像未在本机成功拉取。
- **仍未做**： 真实 vLLM/PD router 的性能对拍；真实 SWE-bench Docker/SWE 环境里的 agent 求解（本次 local 环境只做 mock 验证，Argus Runner 标准 Pod 没有 Docker socket）；生产多副本/外部 trace 存储/TLS/限流；chart 的真实集群 E2E。`AG_MODEL_PATH` 在 Runner 侧只校验/记录，实际 tokenizer 回退必须配置在代理的 `PERF_PROXY_TOKENIZER_PATH`。

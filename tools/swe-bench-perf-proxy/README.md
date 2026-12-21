# swe-bench-perf-proxy（PoC）

SWE agent 解题阶段的透明流式 LLM API 性能代理。它位于 agent 与真实模型网关/PD 分离 router 之间，**原样转发请求与 SSE 响应**，旁路解析每个请求的 TTFT、TPOT、ITL/块间隔、E2E、token 用量，并写入逐请求 JSONL 与 Prometheus 指标。

> 它不运行补丁、不调度 Pod、不实现 PD 路由/负载均衡；这些仍是 `swe-bench-service` 与现有 PD router 的职责。单一 `swe-bench-agent` Runner 负责 rollout，并在同一 Runner 内调用 `swe-bench-service` 完成评测；本代理服务于其 rollout 阶段的 LLM 性能观测。

## 1. 链路

```text
SWE agent (未来 rollout Runner)
   │ OPENAI_BASE_URL / ANTHROPIC_BASE_URL
   ▼
swe-bench-perf-proxy
   │ 原样转发 + SSE 旁路解析
   ▼
现有模型网关 / PD 分离 router（上游）
   ▼
LLM 实例
```

客户端 base URL 推荐带 route token：

```text
http://swe-bench-perf-proxy.argus.svc:8080/r/<route-token>/v1
http://swe-bench-perf-proxy.argus.svc:8080/r/<route-token>      # Anthropic，SDK 自己拼 /v1/messages
```

（`argus` 是默认 release namespace；若 chart 的 `sweBenchPerfProxy.namespace` 设成别的 namespace，改为对应 Service DNS，或在部署时注入实际 `AG_*`/Task env。）

代理剥离 `/r/<route-token>` 后，把 `/v1/...` 原路径转发到 `PERF_PROXY_UPSTREAM_URL`。`route-token -> 上下文` 由 `PERF_PROXY_ROUTES_JSON`（或 `..._FILE`）配置：

```json
{"tok-abc":{"task_id":"t-123","attempt_no":"1","runner_seq":"2","instance_id":"astropy__astropy-12907","agent_run_id":"run-1"}}
```

也支持请求头覆盖/补充（代理消费后不转发给上游）：`X-Swe-Task-Id`、`X-Swe-Attempt-No`、`X-Swe-Runner-Seq`、`X-Swe-Instance-Id`、`X-Swe-Agent-Run-Id`、`X-Swe-Turn`。这样无需把真实 API key 放进 URL；`Authorization` 原样传上游（或由 `PERF_PROXY_UPSTREAM_AUTHORIZATION` 覆盖）。

## 2. 协议与计时口径

当前支持：

- OpenAI `/v1/chat/completions`、`/v1/completions`、`/v1/responses`（SSE 与 JSON）；
- Anthropic `/v1/messages`（SSE 与 JSON）；
- 其他路径透明转发并记录基础 HTTP 时间/状态（`api=other`）。

记录字段（逐请求 JSONL `requests.jsonl`）：

| 字段 | 含义 |
|---|---|
| `ttft_ms` | **headline TTFT**：从代理开始处理请求到第一个 token-bearing 输出事件的毫秒数（content、reasoning、tool_calls 任一）。对 SWE agent 首选，因为首个输出常为工具调用 |
| `ttft_visible_ms` / `ttft_content_ms` / `ttft_reasoning_ms` | 首个可见（content 或 tool call）/纯文本 content / reasoning 的 TTFT |
| `tpot_ms` | `(e2e_s - ttft_s) / (output_tokens - 1)`，仅实际 SSE 流式且 `output_tokens > 1`；公式与 EvalScope 1.12.0 `BenchmarkData.finalize()` 一致 |
| `e2e_ms` / `decode_ms` / `output_tps` | 端到端、`e2e - ttft`、按 decode 的每秒输出 token |
| `inter_chunk_ms` / `inter_chunk_avg_ms` / `inter_chunk_count` | 相邻 token-bearing SSE 事件间隔（毫秒）；EvalScope 的 `inter_chunk_latency` 口径。vLLM 一个 chunk 可能包含多个 token，不能把它当严格 per-token ITL |
| `input_tokens` / `output_tokens` / `cached_tokens` / `reasoning_tokens` | 来自模型 `usage`；没有 usage 且配置了 `PERF_PROXY_TOKENIZER_PATH` 时对输出文本做 tokenizer 计数（`token_count_source=tokenizer`）；否则 output 为 `null`、`missing` |
| `status` / `error_type` / `finish_reason` / `tool_call_count` | HTTP 状态与错误分类（`http_4xx`/`http_5xx`/`timeout`/`network`/`client_disconnected` 等）、结束原因、工具调用数 |
| `request_id`、`route_id`、`task_id` 等 | 请求/路由关联；**不记录 route token 原文、API key、prompt/response 正文** |

**不能造数的情况：**

- 非流式（上游返回 JSON）没有线上首 token 时刻：`ttft_ms`、`tpot_ms`、`inter_chunk_ms` 均为 `null`，只记录 `e2e_ms` 和 usage。
- 流式但上游没返回 usage：配置本地 tokenizer 时对 content/reasoning/tool_call name+arguments 拼接文本回退计数，`tpot_ms` 可计算（`token_count_source=tokenizer`，是近似口径，不保证等于服务端隐藏 usage）；未配置时为 `null`、`missing`。
- 首 token 口径与 EvalScope 有差异：EvalScope 的 `DefaultApiPlugin` 把 content 与 reasoning 视作输出，不把纯 `tool_calls` 当首 token；本代理的四组字段显式区分，报告对比时需注明口径。

## 3. 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PERF_PROXY_UPSTREAM_URL` | 必填 | 真实模型网关/PD router 基地址，如 `http://model-gateway.argus.svc:8000`；不要带 `/v1` 后缀 |
| `PERF_PROXY_DATA_DIR` | `/var/lib/swe-bench-perf-proxy` | `requests.jsonl` 写入目录 |
| `PERF_PROXY_HOST` / `PERF_PROXY_PORT` | `0.0.0.0` / `8080` | 监听地址 |
| `PERF_PROXY_CONNECT_TIMEOUT_SECONDS` | `10` | 上游连接超时 |
| `PERF_PROXY_READ_TIMEOUT_SECONDS` | `1800` | 上游读/长流超时（应大于 agent 最长响应时间） |
| `PERF_PROXY_WRITE_TIMEOUT_SECONDS` | `60` | 上游写超时 |
| `PERF_PROXY_POOL_TIMEOUT_SECONDS` | `10` | 连接池等待超时 |
| `PERF_PROXY_MAX_CONNECTIONS` | `200` | 上游连接池上限 |
| `PERF_PROXY_MAX_REQUEST_BYTES` | `16777216` | 请求体上限（超过返回 413） |
| `PERF_PROXY_MAX_NONSTREAM_RESPONSE_BYTES` | `8388608` | 解析非流式 JSON usage 时最多缓存字节数（转发本身不缓冲） |
| `PERF_PROXY_AUTH_TOKEN` | 空 | 可选；非空时转发请求须带 `X-Swe-Proxy-Token`（不占用上游 `Authorization`） |
| `PERF_PROXY_UPSTREAM_AUTHORIZATION` | 空 | 可选；覆盖转发给上游的 `Authorization` |
| `PERF_PROXY_ROUTES_JSON` / `PERF_PROXY_ROUTES_FILE` | 空 | route token 上下文映射（JSON 对象；两种方式二选一） |
| `PERF_PROXY_TOKENIZER_PATH` | 空 | 可选；本地 `tokenizer.json` 或模型目录；配置后 usage 缺失可回退计数（镜像已装 `tokenizers`） |

## 4. HTTP 接口与输出

| 方法与路径 | 说明 |
|---|---|
| `GET /healthz`、`GET /readyz` | 健康/就绪 |
| `GET /metrics` | Prometheus 文本指标（无需代理 token；部署侧按需 restrict） |
| `GET /v1/summaries` | 按 `task_id`、`attempt_no`、`runner_seq`、`instance_id`、`agent_run_id`、`turn`、`model`、`api`、`route_id` 过滤，返回请求数、错误率、各指标分位数、token 汇总和 `by_model` |
| `GET /v1/requests` | 同过滤条件返回逐请求明细（字段同 `requests.jsonl`）；rollout Runner 用于归档 `raw/llm-requests.jsonl`；若配置 `X-Swe-Proxy-Token` 则同样鉴权 |
| `/{path:path}` | 透明转发；可用 `/r/<token>/...` 前缀 |

Prometheus 指标（单位秒/计数）：

```text
swebench_llm_requests_total{api,model,stream,status}
swebench_llm_errors_total{api,error_type}
swebench_llm_in_flight{api}
swebench_llm_tokens_total{api,model,kind}            # input/output/cached/reasoning
swebench_llm_ttft_seconds{api,model}                 # histogram: ttft_ms/1000
swebench_llm_ttft_visible_seconds{api,model}
swebench_llm_ttft_reasoning_seconds{api,model}
swebench_llm_tpot_seconds{api,model}
swebench_llm_e2e_seconds{api,model}
swebench_llm_inter_chunk_seconds{api,model}
```

不把 `task_id`/`instance_id`/`request_id` 放进 Prometheus label（高基数）；它们只在 JSONL 明细和 summaries 过滤里。

### 汇总 API 示例

```bash
curl -s 'http://127.0.0.1:8080/v1/summaries?task_id=t-123&attempt_no=1'
# 若配置了 PERF_PROXY_AUTH_TOKEN：
curl -s -H 'X-Swe-Proxy-Token: <token>' 'http://127.0.0.1:8080/v1/summaries?task_id=t-123'
```

`swe-bench-agent` Runner 会把汇总写进自己的 Argus `result.json.metrics[]`（例如 `llm_ttft` / `llm_tpot` / `llm_e2e` / `llm_requests`），并把明细保存为 `raw/llm-requests.jsonl`；同一份 result 还包含内嵌评测的 `resolved_rate` 等质量指标。

## 5. 本地运行与测试

```bash
export PERF_PROXY_UPSTREAM_URL=http://127.0.0.1:8000
export PERF_PROXY_DATA_DIR=$PWD/.local/perf-proxy
export PYTHONPATH=$PWD/tools/swe-bench-perf-proxy
python -m perf_proxy
```

测试（不访问真实模型，不依赖集群）：

```bash
python tools/swe-bench-perf-proxy/tests/test_proxy.py -v
```

测试覆盖：增量 SSE 解析（跨 chunk 多字节字符、CRLF、多行 data）、OpenAI chat/completions 流式计时与工具调用首 token、Anthropic thinking/text、OpenAI Responses 事件、非流式/缺 usage 不造数、请求/响应字节原样透传、route 前缀剥离与上下文、代理鉴权、HTTP 错误透传、JSONL/summaries/Prometheus 指标，以及真实 uvicorn 双进程套接字下的首块增量到达（避免被 httpx ASGITransport 的整包缓冲误判）。

构建镜像：

```bash
docker build -t harbor.internal/ucm-system/argus-swe-bench-perf-proxy:0.1.0 tools/swe-bench-perf-proxy
```

## 6. Argus chart 内置方式

在 Argus chart values 中启用（默认关闭）：

```yaml
sweBenchPerfProxy:
  enabled: true
  namespace: ""                    # 空 = release namespace；可设为专用数据面 namespace
  upstreamURL: http://model-gateway.argus.svc:8000
  routes:
    route-abc: {task_id: "t-123", attempt_no: "1", runner_seq: "1", instance_id: "astropy__astropy-12907"}
  proxyAuthTokenSecret: {name: perf-proxy-secret, key: token}
  upstreamAuthorizationSecret: {name: upstream-secret, key: authorization}
  data: {existingClaim: perf-proxy-data}   # 空 = emptyDir
  tokenizer:
    existingClaim: models-pvc              # 可选：挂载本地 tokenizer/模型目录 PVC
    mountPath: /models
  tokenizerPath: /models/Qwen3-0.6B        # 容器内模型目录（含 tokenizer.json）；提供 usage 回退
  image:
    repository: harbor.internal/ucm-system/argus-swe-bench-perf-proxy
    tag: "0.1.0"
    digest: ""
```

chart 渲染的 Service 名为 `swe-bench-perf-proxy`（端口 8080）。它使用 `automountServiceAccountToken: false`、非 root UID 10001、只读根文件系统；不需要任何 K8s API RBAC。**不要**把它与 `swe-bench-service` 合并：前者是模型数据面代理，后者持有 K8s RBAC 并运行不可信实例 Pod。

## 7. 设计取舍与限制

- **真流式**：FastAPI `StreamingResponse` + `httpx.AsyncClient.send(stream=True)` + `aiter_bytes()`，逐 chunk 转发，不等待完整响应；客户端断开时记录 `client_disconnected` 并关闭上游。参考了 `load_balance_proxy_server_example.py` 的 streaming/cancel 模式，但**不包含 PD 调度**。
- 不复用 ClawPerf `RecordingProxy` 作为转发层：它会等完整上游响应收集完所有 chunk 后再返回 `StreamingResponse`，且会把 Anthropic 翻成 OpenAI；本代理只旁路解析，不改写协议/字节。
- EvalScope 复用的是计时/usage 口径与聚合思想（`BenchmarkData.finalize` 的 TPOT 公式、`inter_chunk_latency`、`MetricsAccumulator`）；EvalScope 的 `AioHttpClient`/`OpenaiPlugin` 是压测客户端，不是反向代理。详见 [`docs/research/swe-bench-llm-perf-proxy.md`](../../docs/research/swe-bench-llm-perf-proxy.md)。
- tokenizer 回退是可选的（默认关闭；未配置/无 usage 时 TPOT 为 null）；没有动态 route 管理 API（启动时读 env 文件/JSON）；没有 TLS 终止/限流/多租户；没有把请求/响应正文写入 trace（默认隐私优先）；`/v1/summaries` 汇总从 JSONL 恢复，适合 PoC 单副本；多副本需要共享存储/外部 DB 和按 task 路由。
- 代理会增加少量转发延迟；高并发时需实测 `swebench_llm_e2e` 与代理自身 CPU/网络开销，部署多副本并关闭任何上游 Ingress 的 response buffering。

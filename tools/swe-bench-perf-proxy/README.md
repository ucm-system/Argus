# swe-bench-perf-proxy（内嵌在 swe-bench Runner）

透明流式 LLM API 性能代理库。现在它**不是独立部署的服务/镜像**：`swe-bench` Runner 启动时在自己的容器进程内以仅监听 `127.0.0.1` 的随机端口启动该代理，上游是该 Runner 的 `AG_SERVED_URL`（真实模型网关），下游是 Runner 自己的 mini-swe-agent 模型客户端。每个 Runner 只拥有自己的代理实例、trace 与汇总，不再需要 chart 里的 `sweBenchPerfProxy`、独立 Deployment/Service、单独 tokenizer PVC 或 `SWE_BENCH_PERF_PROXY_TOKEN`/`SWE_BENCH_PERF_SUMMARY_URL`。

Runner 镜像构建上下文是仓库根目录，Dockerfile 把本目录的 `perf_proxy/` 复制到 `/runner/perf_proxy`；`runners/swe-bench/embedded_proxy.py` 负责在线程里启动 uvicorn 并暴露 `api_base`，`run_swe_bench_agent.py` 把 litellm 的 `api_base` 指向该回环地址。代理 trace 写入 `AG_OUTPUT_DIR/raw/perf-proxy/requests.jsonl`，Runner 再写 `raw/llm-summary.json` 与 `raw/llm-requests.jsonl`。代理只旁路计时，不实现 PD 调度或负载均衡；上游仍是已有模型网关/PD router。

## 功能

- 位于 agent 模型客户端与上游模型网关之间，原样转发请求与 SSE 响应；
- 记录 TTFT/可见 TTFT/首 content TTFT/首 reasoning TTFT、TPOT、E2E、decode、输出 TPS、块间隔、usage/token 回退；
- 支持 OpenAI `/chat/completions`、`/completions`、`/responses`、Anthropic `/messages` 等路径；其他路径透明转发并记录基础 HTTP 耗时/状态；
- 用 `X-Swe-Task-Id`/`X-Swe-Attempt-No`/`X-Swe-Runner-Seq`/`X-Swe-Instance-Id`/`X-Swe-Agent-Run-Id` 关联请求；这些内部头只被代理消费，不转发上游；不记录 API key/prompt 正文/响应正文；
- `token_count_source`：模型返回 usage 时用 usage；缺失时若 Runner 的 `AG_MODEL_PATH` 提供 tokenizer 则回退 tokenizer 计数（`tokenizers` 库）；否则 `output_tokens=null`、`missing`，不造数；
- `client_disconnected` 只表示响应尚未出现 `finish_reason`/`[DONE]` 时客户端提前断开（真实未完成）。若已收到上游 `finish_reason` 或 `[DONE]` 后 litellm 正常关闭连接，记录按正常完成处理（`error_type=null`，不计入 `error_requests`/`llm_error_rate`，#418）。
- Runner 内嵌代理会把 upstream base URL 末尾的 `/v1` 规范化掉（#416），因此 `AG_SERVED_URL` 填 `http://model:port/v1` 或 `http://model:port` 都会正确转发到上游 `/v1/chat/completions`，不会出现 `/v1/v1/...`。

## 配置入口

Runner 内部构造 `ProxyConfig`（不通过环境变量 `PERF_PROXY_*` 启动独立进程）：

| 参数 | Runner 传值 |
|---|---|
| `upstream_url` | `AG_SERVED_URL`（真实模型网关，如 `https://host/v1`） |
| `data_dir` | `AG_OUTPUT_DIR/raw/perf-proxy` |
| `tokenizer_path` | `AG_MODEL_PATH`（需含 `tokenizer.json` 或指向该文件） |
| `host` / `port` | `127.0.0.1` / 随机空闲端口（只监听回环） |
| `proxy_auth_token` | 空（回环，无外部访问）；不使用独立 token |
| `upstream_authorization` | 空（模型客户端通过 `ENDPOINT_API_KEY` 发来的 Authorization 原样转发） |

`perf_proxy/app.py` 仍可 `create_app(config)` 用于单元测试或嵌入其他 Runner；`tools/swe-bench-perf-proxy/tests/test_proxy.py` 验证代理协议与计时。

## 验证

```bash
python tools/swe-bench-perf-proxy/tests/test_proxy.py
```

真实 Runner 验证见 `runners/swe-bench/tests/test_runner.py`（内嵌代理 + tokenizer 回退 + stub service）以及 `runners/swe-bench/tests/container_e2e.py`（全容器）。

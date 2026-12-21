# Argus v0.19.1

主题：**修复 issue #415–#419（SWE-bench Runner/service/平台补丁版本）。**

## 镜像

完整镜像清单由 release.yml 自动生成，见 GitHub Release v0.19.1 的「镜像清单」段，digest 不手改。

- 平台镜像（server、web、mock-llm、swe-bench-service）tag 跟随 `0.19.1`；`swe-bench-service:0.19.1` 含并发/就绪修复。
- Runner `swe-bench` **0.5.1**：`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.1`（内嵌代理 `/v1` 规范化、错误统计与轮询重试修复、runner.yaml 必填 env 声明）。
- 仍不构建独立的 `swe-bench-perf-proxy` 镜像。

## 修复内容

### #415 提交期必填校验（不再运行到一半才 VALIDATION_ERROR）
- `runners/swe-bench/runner.yaml`：`AG_SWE_BENCH_SERVICE_URL` 改为 `required: true`；`SWE_BENCH_SERVICE_TOKEN` 改为 `required: true, secret: true`。描述中给出默认 Chart 服务 URL 示例（`http://swe-bench-service.argus-swe.svc:8080`）和凭据登记方式。
- 平台提交校验：缺 URL → `ENV_MISSING`；缺 token 且未登记同名凭据引用 → `SECRET_REQUIRED`（在 deploy/precheck 之前返回）。管理员可在 Runner namespace 用 `POST /api/v1/admin/secrets` 登记 `name=SWE_BENCH_SERVICE_TOKEN` 的引用（只登记 namespace/secret_name/key，不接收值），之后平台默认绑定；Task 里显式提供始终优先。
- 新增 Go 回归测试 `TestAssembleSweBenchRequiredEnvAtSubmit`：缺两者时同时报错；补齐 Task env URL + 登记 token 后提交通过并自动绑定。

### #416 内嵌性能代理 upstream `/v1` 兼容
- `runners/swe-bench/embedded_proxy.py` 新增 `normalize_upstream_url`：`AG_SERVED_URL` 以 `/v1` 或 `/v1/` 结尾时去掉该后缀，转发 `/v1/...` 时不再产生 `/v1/v1/...`；根地址（`http://host:port`）与带 `/v1` 的 deploy runner 输出都兼容。
- 新增 `runners/swe-bench/tests/test_embedded_proxy.py`，用真实本地代理 + HTTP upstream 对根地址、`/v1`、`/v1/` 三种 `AG_SERVED_URL` 验证 `/v1/chat/completions` 均只转发一次 `/v1`。

### #417 平台 Runner 日志运行中可见
- 新增 `server/internal/orchestrator/runner_logs.go`：Job 启动后即启动运行期日志 follower（`Executor.FollowLogs`，live 首行嗅探），把合法 stdout 持续写入 `<runner>/logs/stdout.log`；API/UI 轮询读取同一文件，运行中即可看到已有内容，offset 随文件增长保持稳定。
- 终态 `captureRunnerLogs` 先等待运行期 follower 排空；若 follower 已成功写完（`wroteAny && err==nil`），不再打开第二条 `Logs` 流、不 rename 覆盖，只回填 log_ref。follower 失败/无能力时保留原终态 `captureRunnerLogs` 兜底（`writeRunnerLogStream` 临时文件校验/原子替换保持不变）。
- follower 使用独立 context（dispatch ctx 结束不会截断日志），关闭时由 `stopRunnerLogFollowers` 取消；错误响应文本仍被 guard 拒绝，不污染 stdout.log。
- 新增 Go 回归测试 `TestRuntimeRunnerLogFollowerWritesLiveLogAndTerminalCaptureSkipsDuplicate`：运行中文件可读，终态后内容完整，成功 follower 不触发第二次 `Logs`。

### #418 正常完成的流式请求不再计为 `client_disconnected`
- `tools/swe-bench-perf-proxy/perf_proxy/app.py`：SSE 观察器记录 `[DONE]`/`finish_reason`；客户端在已收到上游完成信号后关闭（litellm 正常行为）以 `finish(None)` 记录，不计错误；只有在没有终态信号时断开的流才记为 `client_disconnected`（HTTP >=400、超时、网络/代理异常逻辑不变）。
- 新增真实 uvicorn socket 回归测试 `test_client_close_after_finish_reason_is_not_error`：客户端收到 `finish_reason=tool_calls` 后主动关闭、未读 `[DONE]`，记录 `error_type=null`、`error_requests=0`、`error_rate=0`。

### #419 并发日志流下服务就绪/线程池争用
- `swe-bench-service` 日志流改为异步生成器 `stream_instance_logs_async`：K8s `read_logs` 在**独立 4 线程日志读取线程池**执行，流间隔使用 `asyncio.sleep`，不再占用 FastAPI/AnyIO 请求线程池；`/readyz`/`/healthz` 改为 async，`/readyz` 的轻量 SQLite 查询不再排队在日志流后面。
- Chart `swe-bench-service` 探针增加 `timeoutSeconds: 5`（liveness/readiness）与 `failureThreshold: 6`，降低 1s 默认超时导致的瞬时就绪抖动。
- Runner `evaluation.py`：轮询 `get_evaluation` 遇到 `ServiceUnavailable` 时不再立即失败，在宽限窗口（`min(600, max(60, eval_timeout_seconds))` 秒）内继续轮询并在服务恢复后记录日志；超过窗口才返回失败。
- 新增 `AsyncLogStreamTests.test_async_log_streams_do_not_block_event_loop`：2 条并发流 × 慢日志读取时事件循环 heartbeat 持续运行、内容按实例隔离；`test_evaluation_retry.py` 验证 Runner 首次轮询失败后恢复成功。

## 验证

- `python tools/swe-bench-perf-proxy/tests/test_proxy.py`：16 tests OK（1 tokenizer test 在未设置环境变量时 skipped；设置后通过）
- `python runners/swe-bench/tests/test_embedded_proxy.py`：2 tests OK
- `python runners/swe-bench/tests/test_evaluation_retry.py`：1 test OK
- 服务单测：22 tests OK（2 真实数据集 skipped），含异步日志流非阻塞/隔离
- Go：`go test ./internal/orchestrator -run 'TestRuntimeRunnerLogFollower|TestCaptureRunnerLogs|TestAssembleSweBenchRequiredEnvAtSubmit'`、全量 `go test ./...` 与 `go vet`（CI 同口径）
- Runner host E2E / 其他既有测试、`runnerlint` 13、image tag 0.5.1、Helm lint/render、`git diff --check`
- 真实 kind + 真实 service/Runner/真实模型验证沿用 0.19.0 已通过链路；本补丁另以回归单测覆盖 `/v1`、错误统计、实时日志与并发就绪。

## 升级注意

- **先升级 `swe-bench-service` 到 `0.19.1`**（并发与就绪修复），再把 `swe-bench` Runner 升级到 **0.5.1**（内嵌代理修复 + 必填声明 + 重试）。
- `sweBenchService` 仍按 Chart 启用；Runner Task 现在必须在提交时提供：
  - `AG_SWE_BENCH_SERVICE_URL`（Task env；默认 Chart 服务示例 `http://swe-bench-service.argus-swe.svc:8080`）
  - `SWE_BENCH_SERVICE_TOKEN`（Task secrets 指向 Runner namespace 的 Secret `<secret>/<key>`，或管理员先登记 `name=SWE_BENCH_SERVICE_TOKEN` 的凭据引用由平台自动绑定）
- 不再需要 `sweBenchPerfProxy`，Runner `AG_SERVED_URL` 可填带或不带 `/v1` 的真实模型地址；删除旧的 `SWE_BENCH_PERF_PROXY_TOKEN`/`SWE_BENCH_PERF_SUMMARY_URL`。
- Runner 版本号：`swe-bench` 0.5.0 → **0.5.1**；平台/Chart 0.19.0 → **0.19.1**；数据库无迁移；500 个实例镜像全集仍需内网同步。

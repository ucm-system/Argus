# Argus v0.19.5

主题：**#419 探针 503 收敛；#425 残留 rollout Pod 自动 GC；#426 大报告分区块折叠；#427 报告内产物链接可用。**

## 镜像

- 平台/Chart **0.19.5**；`swe-bench-service:0.19.5`；Runner `swe-bench` **0.5.5**（`ghcr.io/ucm-system/argus-runner-swe-bench:0.5.5`）。
- 完整镜像清单以 GitHub Release v0.19.5 的「镜像清单」段为准，digest 不手改。

## 修复内容

### #419 reopen：评测期间 `/readyz` 偶发 503
- 0.19.4 已消除探针超时；剩余 503 来自 `readyz` 的有界 SQLite 检查在 reconciler 写库期间偶尔超时/busy，被主动返回 503。
- 现在 `/readyz` 仍走独立探针线程池 + `asyncio.wait_for(3s)`，但对 **SQLite busy/lock/timeout** 视为瞬时状态：返回 **200**，响应体 `{"status":"ready","db":"busy",...}`；仅真实数据库/其他异常返回 503。`/healthz` 不变（纯异步 200）。
- 新增单测：模拟 `list_evaluations` 抛 `sqlite3.OperationalError("database is locked")` 时 `/readyz` 返回 200 + `db=busy`；原有 writer 锁下 1.5s 内 200 的回归保持通过。K8s probe 不再因正常评测写入失败/抖动。

### #425 未回收的 `swe-rollout-*` Pod
- `KubernetesJobBackend.list_managed_rollout_pods()` 按标签 `app.kubernetes.io/managed-by=swe-bench-service,swebench.io/role=rollout` 列出 Pod（含 `creation_timestamp`）。
- `RolloutManager` 记录本进程活跃 session 的最后活动时间（create/get/exec 更新，delete 成功移除；JobNotFound 移除）。`reap_stale()` 删除：
  - 本进程活跃但超过 stale TTL 的 session Pod（Runner 崩溃/未调用 DELETE/DELETE 失败）；
  - 未知 session（服务重启后无内存状态）且 `creationTimestamp` 超过 TTL 的 Pod（兼容旧版本遗留，不含正在运行的新 Pod）。
- stale TTL = `max(1800s, SWEBENCH_MAX_TIMEOUT_SECONDS + 300s)`，默认约 **2 小时 5 分**（比单次最长 exec 长，避免误删正在执行的命令）；个别删除失败仅告警并下轮重试。
- 后台 worker 在服务启动时立即 sweep 一次，之后按 `SWEBENCH_GC_INTERVAL_SECONDS`（默认 60s）执行；现有 Role pods `get/list/delete` 权限已覆盖。
- 新增单测：旧 orphan Pod 被删、活跃/新 Pod 保留、Runner 异常后活跃 session 过 TTL 被删、服务重启（新 Manager）清理历史遗留 Pod。
- 现有的 5 个历史残留 Pod 在升级重启 service 后会被自动回收（TTL 已超过）；也可确认无活跃任务后手工删除。

### #426 SWE-bench 500 实例报告过长
- `runners/swe-bench/report.py` 主要区块改用独立 `<details>/<summary>`，无 JS、保持自包含：
  - `实例（N）`
  - `SWE-bench 质量评测（N 个实例）`（含指标摘要 + 逐实例表）
  - `LLM API 性能（N 个被代理请求）`（含指标 + 按模型）
  - `逐请求明细（N 条；显示前 min(200,N) 条）`
  - `负载口径与运行信息`
  - `说明`（有内容时）
- 大列表（实例/质量评测/逐请求数 >20）默认折叠；≤20 小报告默认展开；顶部 KPI 始终直接可见。
- 新增 `runners/swe-bench/tests/test_report.py`：120 实例/130 请求报告验证区块默认折叠、summary 数量、展开后行数（实例 120 行、质量 120 行、请求 130 行）及无 `<script>`；3 实例小报告默认展开。

### #427 result.html 在 iframe srcDoc 中相对链接失效
- 根因：iframe `sandbox=""` + `srcDoc`，相对 href 无正确 base，且浏览器普通链接不带平台 API Authorization。
- 平台方案（无需放开 iframe 脚本）：
  - `GET /api/v1/tasks/{task_id}/files?path=...` 提供 `result.html` 时，服务端把报告内相对 `href`（如 `raw/agent/<instance>.traj.json`、`raw/llm-requests.jsonl`）按报告目录解析为 Task 相对路径；
  - 改写为 `/artifact-links/<token>` 绝对 URL：token = base64url(claims{task,path,exp}) + HMAC-SHA256（密钥取 `AG_SESSION_KEY`，dev/空密钥进程启动随机生成；有效期 15 分钟），只授权单个文件；
  - 新增根路由 `GET /artifact-links/{token}`（无需 Bearer/Cookie，自校验、过期 403，`safeJoin` 校验路径，仍返回原文件类型并支持 Range/inline）；外部链接、anchor、绝对路径、`data:` 等不改写；拒绝 `../` 越权链接；>10MiB 或 Range 请求不重写。
  - stored `result.html` 保持自包含原始相对链接；只有平台 API 响应预览/下载副本被改写，下载的报告内链接指向平台（15 分钟有效）。
- 新增 Go 单测：相对链接改写/claims 正确、外部/anchor 不变、tamper token/错密钥/格式错误拒绝、路径穿越不签名。
- 效果：在平台报告 iframe 点击“轨迹”/`raw/llm-requests.jsonl` 等，会直接导航/打开对应 JSON/JSONL（可保存下载），不再无响应；无需浏览器额外带 Bearer。

## 验证

- service：30 tests OK（2 skipped，新增 readyz BUSY、rollout GC 等）
- Runner：`test_report.py` 2 OK；`test_parallel_defaults.py` 2 OK；`test_streaming_model.py` 1 OK；host E2E OK
- proxy：16 OK；embedded proxy 2 OK；evaluation retry 1 OK
- Go：`internal/api` signed link 单测通过；全量 CI
- runnerlint 13；image tag 0.5.5；Helm lint/render；`git diff --check`；CI 全量
- 真实内网验证由运维环境完成；#419/#425 仍需真实 K8s 复测确认（#419 关注 503 消失；#425 关注遗留 rollout Pod 被清理）

## 升级注意

- 平台/Chart 0.19.4 → **0.19.5**；service 0.19.5；Runner 0.5.4 → **0.5.5**（含报告折叠；链接改写由平台 0.19.5 提供，升级 service/server 后生效）。
- 无数据库迁移；管理员默认 env/token 配置保持不变；并发默认值 500/500（0.19.4）保持不变。
- #427 签名链接 15 分钟有效；页面重新加载即可刷新；如果平台反向代理改写了 `/artifact-links/` 前缀，请确保根路径透传到 argusd（与 `/api/v1` 同源）。
- 真实内网 K8s 上线后复测：单任务/多并发评测期间 `/readyz` 不再 503；旧 rollout Pod 自动清理；点击 500 实例报告的“轨迹”/raw 链接可打开；报告区块可独立折叠展开。


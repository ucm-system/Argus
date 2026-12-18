# genet-deploy：服务部署（内置 deploy Runner）

对 Genet 说"把这个部署描述装起来，直到服务地址可解析为止"。它是部署模式管道的第一环：
读部署描述 → 幂等拉起 Helm release → 轮询并周期改写 `deploy-state.json` → ready 后导出
服务信息四件套，交给平台收割注入下游（pre_check / test）。

- 角色 `deploy`：**仅内置**，用户目录声明 `role: deploy` 一律拒绝注册（§5.1）
- 失败扩散 `on_failure: abort_task`：部署不成功，后面所有 runner 都没有意义（§7.3）
- 入口 `/runner/run.sh`（由 `runner.yaml` 的 `entry: ["/runner/run.sh"]` 声明，§5.2）
- 契约：[ARCHITECTURE.md](../../design/ARCHITECTURE.md) §5.3、§5.8、§9.1、§5.12、附录 C；
  [execution.md §9](../../design/impl/execution.md)（§9.2 Genet 事实基线、§9.3 行为契约）；
  `server/internal/deploystate/deploystate.go`（deploy-state.json 的解析 schema）

## 目录结构

```text
genet-deploy/
├── runner.yaml               # 唯一权威：元数据 + entry + input_format: yaml + exports + env 声明
├── run.sh                    # 唯一执行入口（平台调它，独立运行也跑它）
├── build/
│   └── Dockerfile            # 构建定义（bash+curl+jq 精简镜像，非 root，上下文 = 本目录）
├── run-local.sh              # 本地便捷脚本（只 run，不 build）
├── tests/
│   ├── run_tests.sh          # 冒烟入口（stub Genet，不需要集群；native/docker 自动选择）
│   ├── stub_genet.py         # 假 Genet OpenAPI（形状对齐 tools/fake-genet 与调研接口表）
│   └── validate_deploystate.py  # deploy-state.json 的 deploystate.Parse 等价校验器
└── README.md
```

**这里没有、也不该有**：`deployment.yaml` / `job.yaml`（部署由本 Runner 经 Genet 负责，
特殊运行时需求走 `runner.yaml.k8s` 受限字段，§6.8）；`results/`（容器内固定写
`/workspace/output`，§5.3）。

## 调用契约（v2：输入文件 + env，argv 恒空）

| 通道 | 内容 |
|---|---|
| 输入文件 | 部署描述原文（`input_format: yaml`）。读取优先级：`--params-file` > `$AG_PARAMS_FILE` > `/workspace/input/params.yaml`（§5.3）。**语义原样透传 Genet**（作为 `UcStackInstallRequest.values`），本 Runner 只解析少量展示/路由字段：`package_type`（stack\|pd，缺省 stack，D-53）、`template_path`、`model`、`model_path`；**roles 模板启发式**（新版 unified-cache-stack，§9.3）：顶层键缺省时从 `roles[].files` 脚本体提取——`MODEL_PATH="…"` 赋值（可带 export 前缀）→ `vllm serve` 首参回退（引号包裹的 `"$MODEL_PATH"` 同样识别，其它变量宁缺勿错）与 `--served-model-name`（仅当 Genet 的 `callInfo.model` 只是 release 兜底时采用）。脚本体常是 YAML 双引号标量（换行写成字面量 `\n`），启发式先折行再按行匹配（issue #306）。全部 best-effort：找不到保持空值/回退链，解析失败不影响部署；**解析不到模型路径时不导出空 `AG_MODEL_PATH`**（空值会覆盖下游 Runner 缺省与用户 env，issue #306） |
| env（必需） | `AG_GENET_BASE_URL`（Genet OpenAPI 基地址）、`GENET_API_KEY`（Bearer；Task 级 secrets 或平台默认绑定注入，§12.4） |
| env（可选） | `AG_DEPLOY_TIMEOUT`（部署总窗口秒，缺省 259200=72h）、`AG_DEPLOY_POST_QUEUE_TIMEOUT`（排完队后的就绪等待上限秒，缺省 3600=1h，设 0/off 关闭；issue #394）、`AG_DEPLOY_WARN_MEMORY_LIMIT`（资源上限体检阈值，缺省 200Gi，设 0/off 关闭；issue #310）、`AG_DEPLOY_POLL_FAST_INTERVAL=2` / `AG_DEPLOY_POLL_FAST_WINDOW=30` / `AG_DEPLOY_POLL_SLOW_INTERVAL=15` / `AG_DEPLOY_POLL_NOTFOUND_GRACE=180`（`AG_DEPLOY_PRECHECK` 已废弃：1.0.12 起预检恒为 warn-only，设置被忽略并打一条废弃告警，issue #306） |
| env（元信息） | `AG_TASK_ID` / `AG_ATTEMPT` / `AG_RUNNER_SEQ`（缺省 `local`/`1`/`1`）、`AG_TASK_SUBMITTED_BY`（提交者原文，审计用）/ `AG_TASK_USER_LABEL`（脱敏 K8s label value，issue #310） |
| 输出目录 | `$AG_OUTPUT_DIR`（缺省 `/workspace/output`）：`deploy-state.json`、`exports.env`、`logs/`、`raw/` |

部署描述为**必要业务输入**：三通道皆无、或 values/templatePath 全空（Genet 实测会 400，
§9.2）、或超 100KB（R11）→ 参数预检期退出码 2，不发任何请求。

**values 预检（issue #244 / #303 / #306）**：stack 缺 `service.role` 或 roles 没有任何
`ports/http.ports` 时只打 WARN 并继续部署——1.0.12 起预检**恒为 warn-only**（预检没有拦截权；
`AG_DEPLOY_PRECHECK` 废弃并被忽略），由「deployed 但 endpoint 持续 pending」的节流告警与
部署超窗兜底。预检由镜像内的 `values-check`（受限 YAML 子集解析器）做精确解析：支持与父键
同列的无缩进块序列；锚点/别名、非常规缩进等不支持形态返回 `ok:false` 并回退行级启发式，
**不会静默截断后误杀合法 values**（1.0.11 修复）。启发式回退路径显式 `return 0` 收尾 +
调用点 `|| true`，杜绝 1.0.11 的「函数尾部 && 链 + `set -e` → 静默 exit 1」（1.0.12 修复）。

**资源上限体检（issue #310，恒 warn-only）**：`limits.memory` 超过
`AG_DEPLOY_WARN_MEMORY_LIMIT`（缺省 200Gi，≈现场 252Gi 单 NUMA 的 8 成）或 `/dev/shm`
的 emptyDir `sizeLimit` 超过 `limits.memory` 一半时 WARN——Guaranteed Pod 受 kubelet
保护（oom_score_adj≈-997），上限远超单 NUMA 容量时节点 global OOM 只能杀系统守护进程。
硬拦请用外部准入，预检保持无拦截权（与 #306B 同口径）。

**审计 identity（issue #310）**：`deploy-state.json` 带 `identity` 块
（`task_id` / `attempt` / `runner` / `submitted_by` 原文 / `user_label` 脱敏）。Pod 名
前缀 = release_name（`arg-<hash>`），集群侧事故（OOM / 异常 Pod）凭 Pod 名反查任务与
提交者——映射随 deploy-state 落盘 NFS，不再依赖「用户自己报」。

**model_path 回显（issue #315B）**：**终极约定（优先级最高）**是 values 顶层显式写
`model_path:`——纯结构化、不依赖任何启发式；不写也不会出错，runner 按下面顺序降级：

1. 顶层 `model_path:` 键（`spec_top_key`，终极约定）；
2. values-check 简易解析器（`script_parse`，issue #315 增强）：解析 roles[].files 脚本体
   的赋值表（含 `${VAR}` 链式展开）与 serve 命令行引用，沿「实际被加载的路径」命中，
   **变量名无关**（WEIGHTS/CKPT/… 都行）；
3. 行级启发式（`script_body`=MODEL_PATH= 赋值、`serve_first`=serve 首参；native 模式
   没有 values-check 二进制时走这层）；
4. 挂载目录推断（`mount_infer`）：`/mnt/model` 下恰好一个子目录时采用（多目录宁缺勿错）。

解析结果（含来源）**任何 phase** 都写 `deploy-state.json`：`model_path` /
`model_path_source` / `served_model_name`，日志同步带值——旧版只打来源不打值，失败终态
看不到「当时解析成了什么」。Genet 侧没有 model path 字段（`callInfo.model` 只是
`--served-model-name`），回显只能平台自己走。

## 行为要点

**releaseName（D-44，确定性）**：**平台权威值优先**——0.14.1+ server 注入
`AG_DEPLOY_RELEASE_NAME`（冻结自 tasks.deploy，assemble 时派生），runner 直接用它做
幂等键与恢复/重试的 release 名，杜绝「平台冻结值 ≠ runner 自算值」的重试漂移
（issue #334）。缺失（独立运行/老 server）才自算：`"arg-" + sha256("${AG_TASK_ID}:${AG_ATTEMPT}")[:12]`，
平台注入了提交者时追加 `-<片段>`（issue #310：**userName 合法进 podName**——Genet 由
release 派生工作负载名，Pod 名前缀自带提交者；片段 = `AG_TASK_USER_SLUG`（邮箱前缀，
issue #334）优先，回落 `AG_TASK_USER_LABEL` 再压到 release 字符集（`. _` → `-`）并截 16，
hash 前缀不变）。

**幂等拉起（§9.3 第 2 步）**：

1. `GET /api/open/helm/releases/{name}`：200 → 恢复场景，直接进轮询；
2. 404 → `POST /api/open/helm/uc-packages/{stack|pd}/releases`，body =
   `{releaseName, noWait: true, values: <params.yaml 原文>}`（`noWait=true` 恒真：
   `timeoutSec` 是 helm `--wait` deadline，排队超时会误判 failed，§9.2）；
   **Genet namespace identity fence 类 5xx 会退避重试**（5 次/~60s，issue #315A：
   同 namespace 并发提交时栅栏只放一个 fresh reservation，~1s 即释放，重试即可成功；
   旧版只轮询必变 `release_not_visible` 且真因被掩盖）。其它 5xx/超时仍
   **不断定"未创建"**（Genet 202 后台异步 apply），按受理处理进轮询；
3. POST 202 → 轮询；POST 400/409 → GET 复核当幂等成功（文案含 `already has protected
   metadata` 即同名已存在——Genet 同名再 POST 是 400，不是幂等成功）；复核仍 404 = 请求被真拒
   → `DEPLOY_FAILED`；POST 401 / 响应体明确为凭据错误的 403 → `genet_auth_failed` → 退出码 2；
   POST 其它 403（资源池策略/配额/节点等，如 `fullPool policy has no effective nodes in pool
   exclusive`）→ `DEPLOY_FAILED/genet_rejected` → 退出码 1，`failure.message` 保留 Genet 可读
   原文，`next_action` 指向检查队列/节点/资源池策略（issue #377）；
4. 其余 POST 5xx/超时 → **不断定"未创建"**（Genet 202 后台异步 apply），按受理处理进轮询；
   轮询期 GET 404 在宽限窗（缺省 180s）内 → `phase=accepted`，超出 → `DEPLOY_FAILED`。
   **failure.message 带 POST 失败上下文**（issue #315A：POST 被栅栏/5xx 拒过时，
   `404 beyond grace` 只是表象——旧版真因只在日志里，极易误判成「Genet 没收到请求」）。

**轮询与状态写出**：前 30s 每 2s、之后指数退避至上限 15s；单请求 connect 5s / 总 10s；
每轮把状态**原子写** `$AG_OUTPUT_DIR/deploy-state.json`（mktemp + mv，temp+rename）。
5xx / 连接失败 / 超时一律视为瞬态，**不得断定失败**，窗口内继续轮询。队列观测低频查询
（每 5 轮，best-effort，失败保留旧值）：`GET /api/open/queue` 取全局水位，
`GET /api/open/queue/services` 取任务级队列项（按 `releaseName == RELEASE_NAME`，且
`NAMESPACE` 非空时同时要求 `namespace == NAMESPACE`，不跨 release/租户）。
新接口提供 `queuePosition`（>0）时写入真实位次；旧 Genet 没有该接口（404）或 5xx/超时/
不可解析/响应里没有本任务 item 时，只保留全局水位与全局 `queueName`/`poolType`，
`position: null`、不写任务级 `status` 等字段，**绝不判部署失败**。
D-46 的"只承诺水位"仍是旧 Genet 的兼容基线；新接口是增强来源。

**日志（面向提交者，#360）**：

- 用户日志（stdout + `logs/deploy.log`）只写简洁中文：`genet-deploy v<version> 开始部署`、
  当前阶段（提交申请/等待调度/启动 Pod/等待服务端点）、`已等待 N 分 M 秒`、`Pod 已就绪 x/y`
  与未就绪原因、端点状态，以及失败结论 + **下一步建议**；成功日志给服务地址、模型名、模型路径。
- 状态变化立即输出 `进度：…（已等待 …）`；同一状态每 `AG_DEPLOY_PROGRESS_INTERVAL` 秒
  （缺省 30）输出一条 `仍在等待：…` 心跳。轮询/提交重试期间都不会长时间静默。
- 队列摘要只在队列信息变化时输出一条（`observed_at` 刷新不触发重复），例如
  `队列 genet-exclusive：排队中（第 3 位，已等 42 秒）；队列水位：待入队 3 / 排队中 1 / 运行中 2；阻塞原因：…`；
  无任务项/旧 Genet 时保持原有 `队列水位：等待 X / 排队 Y / 运行 Z` 文案。任务级原始响应
  与字段只写 `raw/`，不进用户日志。
- 诊断日志写 `raw/diagnostics.log`：接口路径、字段名、原始响应摘要、设计/issue 编号、
  `releaseName`、`values_digest` 等内部细节只进这里；`AG_DEPLOY_DEBUG=1` 时同步到 stderr。
  凭据仍绝不打印。
- runner 名统一为 `genet-deploy`（不再写历史名 `service-deploy`）。

**终止信号（#361）**：`trap` 捕获 SIGTERM/SIGINT 后先**原子写终态** `phase=blocked` +
`failure`（`reason_code` 为 `terminated` / `interrupted`；若已等待超过部署窗口则
`reason_code=platform_timeout`、`reason=timeout`）、保留最后阶段文案与 `waited_seconds`，
再退出 143（INT 为 130）。平台在取消/跳过/超时/OOM/SIGKILL 等收口路径会用已知终态事实
覆盖归档快照（同样保证 phase=blocked），因此任务终态后部署快照不会再停在 deploying。
SIGKILL（OOMKilled）不可捕获，由平台按 `k8s_reason` 区分归因。

**就绪判定（两根轴，D-45）**：`genet_status=deployed` **且** `callInfo.endpoint.status=ready`
**且** `endpoint.url` 非空 → 写 `exports.env`（三/四件套：模型路径解析不到时不导出空的
`AG_MODEL_PATH`，issue #306）+ `deploy-state` phase=ready，exit 0。
`ready` 只代表地址可解析，可用性由 pre_check runner 判定（R1）。

**排队完成后的就绪等待上限（issue #394）**：只有任务级队列项
`/api/open/queue/services` 命中本 release 并实际观测到 `queueStatus=running|completed`
时才记录 `deploy-state.queue_done_at`（RFC3339 UTC）并开始计时；`queued`/`blocked`、
旧 Genet 无该接口、item 缺失或接口 5xx/超时都不会启动计时，也不会重置已记录的锚点。
超过 `AG_DEPLOY_POST_QUEUE_TIMEOUT`（缺省 3600s，0/off 关闭）仍未就绪 →
`phase=blocked`、`DEPLOY_BLOCKED`、`reason_code=post_queue_not_ready`、退出码 1；
message 明确说明“排队已完成后的就绪等待超时”并保留发布/端点状态、Pod 进度/重启次数与
Genet 提示，按 1/6（10 分钟）、1/2（30 分钟）、11/12（55 分钟）比例渐进告警。
该上限只结束部署等待阶段，服务 ready 后 deploy 立即成功退出，后续 pre_check/test/clean
按各自 timeout 执行；总窗口 `AG_DEPLOY_TIMEOUT` 先耗尽时仍按 `deploy_timeout` 收口。

**失败归类（D-47）**：

| 观测 | failure | exit |
|---|---|---|
| release status ∈ {failed, superseded, uninstalling, uninstalled} 或 endpoint.status=blocked | `{code: DEPLOY_BLOCKED, reason: blocked, reason_code: release_failed/endpoint_blocked, message: 中文结论, next_action: 建议}` | 1 |
| 排完队后超过 `AG_DEPLOY_POST_QUEUE_TIMEOUT` 仍未 ready（issue #394） | `{code: DEPLOY_BLOCKED, reason: blocked, reason_code: post_queue_not_ready, message: 排队已完成后的就绪等待超时…, next_action}` | 1 |
| Genet 调不通 / 5xx 轮询耗尽 / 超窗（`AG_DEPLOY_TIMEOUT`，缺省 259200s） | `{code: DEPLOY_BLOCKED, reason: timeout, reason_code: deploy_timeout, message, next_action}`（超窗）；`{code: DEPLOY_FAILED, reason: genet_call_failed, reason_code, message, next_action}`（创建被拒/认证除外） | 1 |
| 参数/输入错误、凭据缺失或认证失败（401 / 响应体明确为凭据错误的 403） | `{code: DEPLOY_FAILED, reason: invalid_input / genet_auth_failed, reason_code: missing_* / invalid_* / genet_auth_failed, message, next_action}` | 2 |
| 非鉴权 403（资源池策略/配额/节点/队列拒绝，如 fullPool policy 无可用节点） | `{code: DEPLOY_FAILED, reason: genet_rejected, reason_code: genet_rejected, message: 保留 Genet 原文, next_action: 检查队列/节点/资源池策略}` | 1 |
| SIGTERM（取消/超时/Job 删除/外部终止） | 先原子写 `phase: blocked` + `failure{code: DEPLOY_BLOCKED, reason: timeout|blocked, reason_code: platform_timeout|terminated, message, next_action}`，保留最后阶段/waited_seconds，再 exit 143 | 143 |

> 注：超窗归类按文档三方口径（execution §9.3 / ARCHITECTURE §7.5 / deploystate fixtures）为
> `DEPLOY_BLOCKED(reason=timeout)` → Task 终态 service_unavailable；DEPLOY_FAILED 仅限 Genet 调用本身失败。
> 归类调整只需改 `deploystate.ErrorKind` 侧映射，无需改产物。

## 与 deploystate.Parse 的 schema 对齐

`server/internal/deploystate/deploystate.go` 的 `Parse`/`validate` 是唯一消费方，本 Runner
写出的每一份 `deploy-state.json` 都满足它（`tests/validate_deploystate.py` 是其等价实现，
冒烟测试逐份校验）：

| deploy-state 字段 | deploystate 侧约束 | 本 Runner 行为 |
|---|---|---|
| `phase` | 必填，∈ {queued, accepted, deploying, ready, blocked}（五值，没有 deploy failed 子态，D-47） | 全程只写这五个值；Genet 终态失败折叠为 blocked |
| `release_name` | 非空时须匹配 `^[a-z][a-z0-9-]{0,52}$` | `arg-` + 12 位小写 hex，恒匹配 |
| `genet_status` / `endpoint_status` | 原值保留（排障要能区分"Genet 说 deployed、平台说 deploying"，§9.5） | 直接取 `status` / `callInfo.endpoint.status`，不归一化 |
| `waited_seconds` | ≥ 0 | `now - start`，非负 |
| `pods[]` | `name` 非空；`restarts` ≥ 0 | 取 Genet `pods[]`（name/nodeName/ready/restarts），restarts 负值钳 0；`role` 是按名字约定的展示性提示 |
| `queue` | 计数 ≥ 0；`waiting_seconds` / `total_queued` 非负；`position` 为 `null` 或正整数；字符串单行且不超长；`conditions` 最多 16 条；`observed_at` 为 RFC3339（UTC） | 全局水位取 `/api/open/queue` 的 `queue.pending/inqueue/running`（负值钳 0）；任务级项取 `/api/open/queue/services`（`releaseName == RELEASE_NAME`，namespace 已知时匹配 `namespace`）：`position` 仅 `queuePosition>0` 时写入，`status`、`name`、`pool_type`、`waiting_seconds`、`total_queued`、`block_reason`、`pod_group_name`、`conditions`、`observed_at`、`source`（`genet:/api/open/queue+services`；仅全局水位时为 `genet:/api/open/queue`）。接口缺失/异常/无 item 时只写全局水位，`position: null`，省略任务级字段 |
| `exports` | 键 `^[A-Za-z_][A-Za-z0-9_]*$`，值不含换行 | ready 时的导出副本（`AG_MODEL_PATH` 仅在解析到模型路径时出现），写前 `tr -d '\r\n'` |
| `identity` | 可选块（issue #310）；写了则 `task_id` 非空、`user_label` 是脱敏 K8s label value | 平台注入的身份 env 原样抄录：`AG_TASK_ID` / `AG_ATTEMPT` / `genet-deploy` / `AG_TASK_SUBMITTED_BY` / `AG_TASK_USER_LABEL`（独立运行缺省 unknown） |
| `model_path` / `model_path_source` / `served_model_name` | 可选展示字段（issue #315B）；值不含换行 | 任何 phase 都写（失败终态也可见）；source ∈ {spec_top_key, script_body, serve_first, mount_infer, 空} |
| `queue_done_at` | 可选 RFC3339 时间（issue #394）；旧快照缺省兼容 | 实际观测到任务级队列 running/completed 时写一次，单调保留（后续接口失败/item 消失不重置；重启用已有快照恢复） |
| `failure` | code ∈ {DEPLOY_FAILED, DEPLOY_BLOCKED}；`reason` 为旧机器 token（`timeout` 仍用于超窗归类）；新增可选 `reason_code`（细分机器原码）/`next_action`（下一步建议）；`message` 为中文可读结论 | 见上表；旧字段 `code`/`reason`/`message` 保留，新字段前向兼容（旧平台忽略未知字段） |
| `values_digest` / 未知字段 | Parse 放行未知字段（前向兼容，§9.5） | 记 spec sha256 前 16 位（R11） |
| `namespace` / `label_selector` / `reason` | 无词法约束 | namespace 取 Genet 返回（API Key 绑定值，不自行推导，R7）；label_selector=`helm-release-name=<release>`（Pod 日志发现依据，E-7.2）；`reason` 为**中文可读**的阶段/终止说明（内部判据进诊断日志） |

## exports（§5.12）

ready 时写 `$AG_OUTPUT_DIR/exports.env`（平台仅在退出码 0 时收割，词法解析失败整体拒收）：

```text
AG_SERVED_URL=http://arg-<sha12>-unified-cache-stack.argus-svc.svc.cluster.local:18080
AG_SERVED_MODEL_NAME=Qwen3-32B      # callInfo.model → 描述里的 model → releaseName（记日志）
AG_MODEL_PATH=/models/Qwen3-32B     # 描述里的 model_path（原样；可达性由挂载决定）；
                                    # roles 模板下来自脚本体 MODEL_PATH=/ vllm serve 首参（启发式）
AG_DEPLOY_REF=argus-svc/arg-<sha12> # namespace/releaseName；genet-clean 消费
```

凭据**不会**出现在 exports 与日志（GENET_API_KEY 只进 Authorization 头，§12.4/K-5）。

## 独立运行（§5.10；deploy/clean 属豁免项，但同构可跑）

```bash
# 镜像由 CI 产出，只 pull + run（§6.2）
docker run --rm \
  -e AG_GENET_BASE_URL=http://genet-backend.genet.svc:8080 \
  -e GENET_API_KEY=... \
  -e AG_OUTPUT_DIR=/workspace/output \
  -v /tmp/out:/workspace/output \
  -v /tmp/params.yaml:/workspace/input/params.yaml:ro \
  ghcr.io/ucm-system/argus-runner-genet-deploy:<version>
# 或便捷脚本（.local/params.yaml 自动挂载）：
AG_GENET_BASE_URL=... GENET_API_KEY=... \
IMAGE=ghcr.io/ucm-system/argus-runner-genet-deploy:<version> ./run-local.sh
```

## 构建（只发生在 CI）

```bash
cd runners/genet-deploy
# <version> 与 runner.yaml.version 一致；正式推送由 .github/workflows/runner.yml 完成
docker build -f build/Dockerfile -t ghcr.io/ucm-system/argus-runner-genet-deploy:<version> .
# 本地联调 tag：docker build -f build/Dockerfile -t argus-runner-genet-deploy:dev .
# 内网/受限网络可加 --build-arg APK_MIRROR=... 换 apk 源（默认官方 CDN）
```

## 本地冒烟（不需要集群）

```bash
bash runners/genet-deploy/tests/run_tests.sh
```

自动选择执行方式：宿主机有 bash+curl+jq（≥1.6）时 native 直跑 `run.sh`；否则用
`build/Dockerfile` 构建本地联调镜像并在容器内跑，stub 经
`host.docker.internal` 可达。覆盖：ready / 幂等恢复（GET 200 不重发 POST）/ POST 400
冲突复核 / helm failed → DEPLOY_BLOCKED / endpoint blocked → DEPLOY_BLOCKED / 连接失败
超窗 → DEPLOY_FAILED / 缺描述与空描述 → exit 2。指向真 genet-local 的联调用 `run-local.sh`。

## 部署注意

- **网络**：Runner Job 必须能达 `AG_GENET_BASE_URL`；脚本 `--noproxy '*'` 直连（代理 502 会被误判成 Genet 故障）。
- **凭据**：`GENET_API_KEY` 走 Task 级 `secret_env`（D-72），Runner 不绑 ServiceAccount、不直连 K8s（§12.2）。
- **窗口**：平台按 role=deploy 用**部署总窗口**（`AG_DEPLOY_TIMEOUT`，默认 72h）判定到期——watchdog、Job
  `activeDeadlineSeconds` 与注入本 Runner 的 `AG_DEPLOY_TIMEOUT`（**秒**）三处同一个数（execution §5.1、K-6）；
  `runners[].timeout_seconds` 的 86400s 上限不适用于 deploy 行。窗口被平台终止时平台按最近快照归类
  `DEPLOY_BLOCKED(reason=timeout)`（C-5.3）；本 Runner 自己到窗口也会写终态并退出 1（兜底）。
- **排队后等待上限（issue #394）**：`AG_DEPLOY_POST_QUEUE_TIMEOUT`（默认 3600s）是独立、更早的
  判定——只在观测到任务级队列 `running/completed` 后开始计时，到期写
  `DEPLOY_BLOCKED(reason_code=post_queue_not_ready)` 并退出 1；它只提前结束部署等待阶段，
  服务就绪后的测试/清理仍按各自 timeout 执行，且总窗口先耗尽时仍按 `deploy_timeout` 收口。

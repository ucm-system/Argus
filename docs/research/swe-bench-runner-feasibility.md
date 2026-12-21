# SWE-bench Runner 可行性调研：用 K8s Pod 执行实例并观测性能

> **2026-12-21 方案更新（以 [`swe-bench-service-design.md`](swe-bench-service-design.md) 为准）**：后续讨论确定采用“独立 `swe-bench-service` + 内置薄 Runner `swe-bench-eval`”的方案——由独立服务持有 K8s API 权限并管理每实例 Pod，Runner 只调用服务（与 `genet-deploy` 调 Genet 同型），Argus 核心不改 Executor/状态机。下文 §0 第 4 点、§3.3、§3.4 的“在 Argus 内新增 batch executor”建议已被取代；§0 第 6 点与 §5 的初版网络观察也已按代理镜像站实测更新。其余上游事实、本地探针与监控分层继续有效。  
> 调研日期：2026-12-21  
> Argus 基线：`4d7451e`（v0.17.0）  
> 范围：**SWE-bench evaluation**——输入模型生成的 `predictions.jsonl`，在每个实例自己的环境里应用补丁、跑测试、给出 resolved 判定。  
> 不在范围：让 SWE agent 在环境里多轮解题（rollout）。那需要长驻沙箱、LLM 调用和完全不同的成本/时延口径；本文的每实例 Pod 思路可复用，但不能把两者混成一个 Runner。

## 0. 结论

**有条件可行，但不能把它当作一个普通 Runner 直接接入 Argus。**

1. **K8s 是合适的执行底座。** SWE-bench 的并行单位是实例，每个实例有自己的镜像；K8s 原生支持“一实例一 Pod、每 Pod 不同镜像”，配合命名空间配额、NetworkPolicy、独立节点池能做成可调度、可清理的批量执行器。Nebius 也走过这条路：agent rollout 阶段直接用 K8s 管理单个 Pod（最高 8,000 个并发 Pod），最终评测阶段改用 Podman + TractoAI；经验里列出的超时、标签归属、僵尸 Pod、重试、集中监控，正好对应我们需要补的能力。[^nebius]
2. **现有 Argus Runner 契约装不下这个负载。** 普通 Runner 是“一个注册镜像 + 一个 Job + 一个 Pod”，最多 200 个 runner 且严格串行；SWE-bench Verified 是 500 个实例、每实例一个预构建镜像。Runner Pod 还被禁止访问 K8s API、关闭 SA token、使用只读根文件系统、禁止提权。把 K8s 创建 Pod 的权限塞给 Runner 会直接破坏现有边界。
3. **单 Pod 内嵌容器（DinD / rootless Podman）不是默认安全策略下的捷径。** 本地 kind 探针已经验证：`restricted` 拒绝 privileged DinD；rootless Podman 在 `RuntimeDefault` seccomp + 非 root 下无法 re-exec；只放宽 seccomp 后，还会撞到 UID/subuid 与 `newuidmap` 的提权限制。TractoAI 的 rootless Podman 方案说明工程上能跑通，但它依赖专门配置的运行环境，不是 Argus 现有 Runner 安全上下文的即插即用替代。
4. **推荐形态（已更新）：独立 `swe-bench-service` + 内置薄 Runner `swe-bench-eval`。** 服务像 Genet 一样独立部署，是唯一持有 K8s API 权限（限定在专用 namespace）的组件，负责每实例 Job/Pod、判分、重试与 GC；`swe-bench-eval` 像 `genet-deploy` 调 Genet 一样只调服务 HTTP，不拿 K8s 权限。这样 **Argus Executor/状态机/表结构都不需要改**，只需新增内置 Runner 与配置。详见 [`swe-bench-service-design.md`](swe-bench-service-design.md)。
5. **性能监控需要单独设计。** Argus 现有 `/metrics` 不够，而且当前实现和 OpenAPI 描述已经漂移（见 §2.4）。SWE-bench 要看四层：批量进度与吞吐、Pod 等待/启动/执行时延、CPU/内存/限流/OOM/临时存储/网络、以及“resolved / unresolved / infra failure / timeout”这些质量口径。资源用量从现有 Prometheus + kubelet/cAdvisor + kube-state-metrics 取，**不要相信 metrics-server**（只有瞬时值；本机 kind 也没有 Metrics API），也不要在 Argus 内再长出一套监控系统。
6. **真实实例的 gold 评测仍未完成，但镜像站可达性已验证。** 通过 `hf-mirror.com` 已取得新 Verified 快照（500 行）与旧快照；通过 `docker.1ms.run` 已读到 500 个实例镜像中的 488 个 manifest（12 个被 429），但匿名实际拉取一个镜像时也被 429，所以没有跑成 gold。结论仍来自上游源码/文档、Argus 源码和本地 kind 探针；**“评测结果与官方 harness 等价”仍是待验证的 Go/No-Go 项**。生产应使用内网镜像仓/认证代理，不应依赖匿名镜像站。

一句话给决策者：**方向值得做，先做独立的 Pod-per-instance PoC，不要先做“单个 Runner 里跑 Docker”。**

## 1. SWE-bench 到底需要什么

### 1.1 evaluation 的真实流程

官方 harness 的三层镜像模型是 `base → environment → instance`：base 是语言/工具，environment 是仓库依赖，instance 是具体提交的代码库。[^harness-docs] 评测一个实例时：

1. 用该实例的镜像启动容器（官方本地实现是 Docker）；
2. 把 `model_patch` 拷进去，按多种 `git apply`/`patch` 策略尝试应用；
3. 写入并执行每个实例专属的 `/eval.sh`（含测试补丁、测试命令、日志解析标记）；
4. 收集测试输出，由受信任的 host 侧用官方 log parser 判 `resolved`；
5. 汇总 `results.json`：`resolved_instances`、`unresolved_instances`、`infra_failure_instances`、`ambiguous_failure_instances`、`empty_patch_instances`、`error_instances` 等。[^harness-report]  

上游当前 `main` 的 `run_evaluation.py` 明确用 `docker.from_env()`、`client.containers.create()` 和 `container.exec_run()` 完成这些步骤；评测容器以 `CONTAINER_USER = "root"` 运行，当前版本在创建容器时还加了 `cap_add=["SYS_ADMIN"]`（给浏览器沙箱类测试用）。[^harness-docker][^harness-user] 这不是一个“随便放进 restricted Pod 就能跑”的负载。

### 1.2 资源与规模基线

| 项 | 上游基线 | 来源 |
|---|---|---|
| 数据集规模 | SWE-bench Verified **500** 题；Lite 为更小子集；完整版更大（官方数据集） | [harness 文档 §Dataset Options](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/docs/reference/harness.md#L139-L147) |
| 宿主机最小建议 | 120GB 可用存储、16GB+ RAM、8+ CPU；x86_64（arm64 实验性） | [harness 文档 §Resource Requirements](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/docs/reference/harness.md#L149-L156) |
| 本地参考耗时 | Lite、16 核、`max_workers=12`：`env` 缓存约 30 分钟、`instance` 缓存约 15 分钟 | [harness 文档 §Performance Benchmarks](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/docs/reference/harness.md#L158-L164) |
| 单实例超时默认 | 1800 秒；`max_workers` 默认 4 | [SWE-bench `run_evaluation.py` 参数](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/run_evaluation.py#L820-L840) |
| 外部大规模参考 | SWE-rebench 在自建 TractoAI 集群上全量 Verified 约 18 分钟；他们的调优经验是 requests 取实测中位数、limits 取 4 CPU/16GB 这类开发环境上限 | [Nebius 工程博客](https://nebius.com/blog/posts/infrastructure-behind-swe-rebench) |

**不要把这些外部基准直接换算成 Argus 的 SLA。** 官方数字是单宿主机、Docker、给定缓存和并发下的参考；Nebius 数字依赖其镜像仓、Podman/tmpfs 与集群负载。上线前必须在目标集群自己测 p50/p95、吞吐和失败率。可以确定的是：**镜像拉取、容器解包与文件 I/O 往往比调度 API 本身更贵**，缓存/镜像仓位置是吞吐的一等变量。

### 1.3 为什么每实例一个 Pod 最自然

SWE-rebench fork 的镜像命名规则是 `sweb.eval.<arch>.<instance_id>:<tag>`，把 `__` 替换为 `_1776_` 后可放到远程 namespace；标准 SWE-bench Verified 也有 500 个对应的 `swebench/...` 预构建实例镜像可导入内网仓。[^image-names][^tracto-readme] 每个实例的 repo、base commit、依赖都不同，**镜像必须跟着实例走**。

这正是 K8s 擅长、而 Argus 当前 Runner 模型不擅长的地方：K8s Pod 的 `image` 是每个 Pod 自己的字段，并行由 controller 管理；不需要在一个 Pod 里再模拟 Docker daemon。

## 2. Argus 现状：可复用什么、卡在哪里

### 2.1 与 SWE-bench 的硬冲突

| Argus 现有约束 | 代码/设计依据 | 对 SWE-bench 的影响 |
|---|---|---|
| Runner 定义绑定**一个固定镜像**；Task 内 runner 严格串行；单 Task ≤200 个 runner | [`design/ARCHITECTURE.md`](../../design/ARCHITECTURE.md) §0.5、§7.1、§12.7；[`runners/aisbench-perf/runner.yaml`](../../runners/aisbench-perf/runner.yaml) `image:` | 不能用一个静态 `runner.yaml` 让 500 个不同实例镜像各跑一个 Pod；串行 500 个实例也不现实 |
| Runner Pod **不绑定 ServiceAccount**、不访问 K8s API；平台只有 Executor 写集群对象 | [`design/impl/execution.md`](../../design/impl/execution.md) §2.1（`automountServiceAccountToken: false`）；`server/internal/executor/render.go:276-305`；[`design/views/06-physical-view.md`](../../design/views/06-physical-view.md) §4.4 | 不能在普通 Runner 里 `kubectl create pod`。若只为 SWE-bench 给 Runner 发 K8s 凭据，会扩大所有预测容器可触达的控制面权限 |
| Pod 默认 `restricted`：非 root、禁止提权、drop ALL caps、`RuntimeDefault` seccomp、只读根文件系统 | [`design/views/06-physical-view.md`](../../design/views/06-physical-view.md) §2；[`server/internal/executor/render.go`](../../server/internal/executor/render.go) `RunAsNonRoot`、`ReadOnlyRootFilesystem`、`Capabilities.Drop` | 官方评测容器以 root 运行、要写 `/testbed` 与 `/tmp`，当前上游还加 `SYS_ADMIN`；直接复用官方镜像/脚本会与默认安全上下文冲突 |
| Pod 默认无外网出站，仅显式放行；默认禁止 `pods/exec`、`secrets` | [`design/views/06-physical-view.md`](../../design/views/06-physical-view.md) §4；[`design/views/06-physical-view.md`](../../design/views/06-physical-view.md) §4.4 | 评测应在镜像/依赖预热后断网；但“通过 K8s API exec 进实例容器复制补丁/执行 eval”与 Argus 最小权限冲突，必须换成 shared volume/initContainer 注入与 Pod 自己运行脚本 |
| 一个 runner 是最小报告单元、无 runner 级平台重试；重试是整 Task 新 attempt、全量重跑 | [`design/ARCHITECTURE.md`](../../design/ARCHITECTURE.md) §4.2、§7.8；[`design/impl/execution.md`](../../design/impl/execution.md) §2.4 | 500 个实例里某个 Pod 被节点驱逐，不应让 499 个已完成实例全部重跑。需要实例级幂等重试与结果落盘，这是新的执行语义 |
| 结果契约 `result.json` 支持任意 `metrics[]` 与 `artifacts[]` | [`design/ARCHITECTURE.md`](../../design/ARCHITECTURE.md) 附录 A | **这一层可复用**：最终仍可产出标准 `result.json`、`result.html`/`csv` 和原始日志，把 SWE-bench 指标映射进去 |
| 平台要求 `deploy` XOR `service`；SWE-bench 评测本身不需要 LLM 服务 | [`design/ARCHITECTURE.md`](../../design/ARCHITECTURE.md) §5.4.1；[`design/views/07-api.md`](../../design/views/07-api.md) | integration 时需要处理这个“离线评测仍要填服务来源”的交互；PoC 可用 mock/exist 占位，不应把 SWE-bench 强改成在线压测 |

### 2.2 Executor 能复用什么

- **Job/Pod 渲染的安全基线、label/annotation 纪律、幂等命名、超时与取消、日志采集**：都是可复用的惯性能力；但 SWE-bench 实例是“一个逻辑 runner 的 N 个子执行”，现有 `task_runners` 表只有 `(task_id, attempt_no, seq)` 粒度，不能直接记录每个实例的状态与重试。
- **产物落盘与预览**：结果/日志写共享存储，沿用 Task 目录与 artifact 索引；不要将完整测试输出写进 DB。
- **统一报告与 UI**：`result.json` 的 metrics 足以承载总体 resolved rate、时延分位数、失败分类；实例明细放 `raw/instances.jsonl` 或 CSV。

### 2.3 本机探针：嵌套容器为何不是推荐路径

在本地 kind（7 节点、v1.33.1）上做了最小验证（探针用 `quay.io/podman/stable:latest`，Podman 6.2.1；实验 namespace 已删除）：

| 探针 | 配置 | 结果 |
|---|---|---|
| privileged DinD | `docker:29-dind`，`privileged: true`，namespace 启用 `restricted:latest` | API 直接拒绝，原因：`violates PodSecurity "restricted:latest": privileged`、缺少 `allowPrivilegeEscalation=false`、未 drop ALL、非 nonRoot、未设 seccomp |
| rootless Podman（Argus 同款基线） | `runAsNonRoot`、UID/GID 10001、`RuntimeDefault`、`allowPrivilegeEscalation: false`、drop ALL、只读根、`/tmp` emptyDir | Pod 启动，但 `podman info`/docker 兼容层报 `cannot clone: Operation not permitted`、`Error: cannot re-exec process`，退出 125 |
| 放宽 seccomp 后 | 同 UID 10001，仅把 seccomp 改为 `Unconfined` | `podman info` 成功，`rootless=true`、`driver=overlay`；但警告没有该用户的 subuid 范围，尝试从 Docker Hub 拉取内层镜像时网络不可达；改用本地 tar 解包也因单 UID 映射不足失败（`lchown ... invalid argument`），未完成内层执行 |
| 换成镜像自带 UID 1000（有 subuid 范围） | 仍 `Unconfined`、`allowPrivilegeEscalation: false`、drop ALL、只读根 | Podman 解包镜像时 `newuidmap` 执行失败：`fork/exec /usr/bin/newuidmap: operation not permitted`；仍需继续放宽提权/能力或换专用运行时/镜像 |

这张表说明的是**默认 Argus Runner 安全边界下不可直接用**，不是断言 rootless Podman 永远不能跑。Nebius 的 TractoAI 方案用了 Podman + VFS + tmpfs（`TRACTO_EVAL_TMPFS_SIZE_GB` 默认 16、每实例一个 job，`cpu_limit = tmpfs_size/4`，`network_mode=host`），证明在受控的专用运行环境内可行；代价是它要求专门配置的运行环境与文件系统，且所有实例共用外层 Pod 的隔离边界，性能画像也只能看到外层 Pod。[^tracto-code]

### 2.4 观测能力现状（重要发现）

- Argus 文档明确**不引入 Prometheus/Loki/OTel Collector 作为平台组件**，`/metrics` 交给已有监控抓取；[`design/impl/web-and-delivery.md`](../../design/impl/web-and-delivery.md) §W-12；[`design/views/06-physical-view.md`](../../design/views/06-physical-view.md) `不接 Prometheus（P1 再评估）`。
- 当前 [`server/internal/executor/observe.go`](../../server/internal/executor/observe.go) 的 `evaluate` 只读 Job/Pod 状态与终止原因，**不读取 Pod 实际 CPU/内存/临时存储用量**；`resources` 只是调度请求，不等于用量。
- 当前 [`server/internal/api/metrics.go`](../../server/internal/api/metrics.go) 实际输出的是 `testplane_http_requests_total`、`testplane_tasks_total`、`testplane_attempts_active`、`testplane_endpoint_leases`、`testplane_queue_waiting`、审计拒绝计数、`testplane_up`、抓取时间戳；而唯一机读契约 [`server/api/openapi.yaml`](../../server/api/openapi.yaml) `GET /metrics` 描述承诺 `argus_runner_duration_seconds`、`argus_runner_failures_total{code}`、`argus_precheck_failures_total`、`argus_executor_errors_total` 等，实现仍输出旧前缀。**这是已有漂移，不应把“OpenAPI 写了”当作“现在就能看”。**
- 本地 kind 实测 `kubectl top nodes` 返回 `Metrics API not available`，集群也没有 Prometheus/PodMonitor 相关 API。仓库开发环境本身并不自带 Pod 资源历史，性能监控必须接到目标环境的 Prometheus 栈（或先在 PoC 环境装一套仅用于验证的栈）。

## 3. 方案对比与推荐

### 3.1 不推荐：每个实例注册成一个 Runner，再用线性 Task 串行

可行性的表面理由是“每实例镜像固定”；实际上 500 个实例要产生 500 个注册定义/版本、多条 Task、每个 Task ≤200 runner，且既没有实例级汇总与失败分类，也让 Task 列表和 manifest 失去意义。这是把数据集实例硬塞进平台管理对象，复杂度比写一个批量执行扩展更高。**No-go。**

### 3.2 不推荐作为主路径：普通 Runner Pod 内运行 Docker/Podman

优点是 Argus 契约几乎不变，Runner 内部自己展开实例并按 §4.2 在 `metrics[]` 用 labels 区分。缺点：

- 与 `restricted` PSA 及当前 Argus 的只读根、非 root、无提权、RuntimeDefault 默认直接冲突；要么申请常驻安全例外，要么自建镜像/运行时分发。
- 镜像缓存、容器解包、overlay/VFS 都在 Pod 内，`emptyDir` 大小与节点磁盘 I/O 成为瓶颈；`/tmp` 默认上限 20GiB（平台可配），SWE-bench 官方却建议 120GB 级别存储。扩容单个 Pod 的 ephemeral storage 既受节点限制，也会让一个大 Pod 独占节点资源。
- 取消/超时只作用于外层容器，嵌套容器、子进程、写入的临时文件需要自己保证全部清理，容易留下“僵尸内层容器”。
- 监控只能看到外层 Pod；内层每个实例的资源隔离与统计靠自己上报，失去 K8s 原生调度/配额/驱逐/重试语义。

仅适合“可信模型、少量 gold 验证”的实验，不适合作为生产评测平台的主架构。**Go for sandbox smoke only。**

### 3.3 初版建议（已被 [`swe-bench-service-design.md`](swe-bench-service-design.md) 的独立服务方案取代）：平台内置的 per-instance Pod 批量执行模式

> 更新：以下内容保留为架构对照；最终推荐由独立服务持有 K8s 权限、薄 Runner 调服务，不再往 Argus Executor 里加批量执行模式。

建议把 `swe-bench-eval` 定义成**内置 Runner**（禁止普通用户注册/上传），但给 Executor 增加一种内部执行模式：平台仍把整批评测看作一个逻辑 runner 执行记录，内部由控制面 fan-out 成 N 个实例 Pod。概念流程：

```text
POST /tasks (runner=swe-bench-eval)
        │
        ▼
Argus control-plane / swe-bench driver
        │  1. 冻结 dataset revision + predictions hash + image digest allowlist
        │  2. 每实例生成 Pod spec（镜像=该实例镜像；patch/eval.sh 由 initContainer 放共享卷）
        │  3. 限流、实例级幂等键 (task, attempt, runner_seq, instance_id, try)
        ▼
K8s: per-instance Jobs/Pods（不同镜像，不挂 SA token，独立受限网络）
        │  stdout/test_output/report marker 写 RWX / 日志由 collector 收
        ▼
受信任的聚合侧：调用 pinned 上游 parser 判 resolved / failure_reason
        │
        ▼
一个逻辑 runner 终态：result.json + result.html/csv + raw/instances.jsonl
```

关键设计点：

1. **不改 Runner 的权限模型。** 实例 Pod 不调用 K8s API；创建/删除/观测子 Pod 的只有 control-plane。不要把 kubeconfig/SA token 注入任何执行补丁代码的 Pod。
2. **安全边界单独定义。** 官方评测镜像要 root + 可写根 + 当前 main 还需 `SYS_ADMIN`；这些不应放进 `argus` namespace。给 SWE-bench 一个专用 namespace/独立节点池，使用 PSA `baseline`/自定义策略，按需配置 RuntimeClass（gVisor/Kata 等）或至少专用节点池 + 严格 egress deny + 不挂任何 Secret + 禁止 hostPath/hostNetwork/privileged；先验证所选数据集是否需要 `SYS_ADMIN`，可为 Python Verified 走不授予额外能力的路径。若无法接受放宽 root/可写根，就需要改造/重建实例镜像与 harness，成本更高，应在 PoC 中量化。
3. **不要重写判分逻辑。** 固定上游 SWE-bench commit，复用 `make_test_spec` 生成的 `eval.sh`、`get_eval_report`/log parsers 与报告字段；只替换容器生命周期层。由于 Argus 不授权 `pods/exec`，推荐 `initContainer`（受信任的 swebench 工具镜像）把 `entry.sh`、`patch.diff`、必要时 `eval.sh` 写入共享 `emptyDir`，主容器（实例镜像）以 `command` 覆盖启动脚本，直接生成原始测试输出；聚合器稍后在受信任侧解析。**等价性必须有 differential test。**
4. **实例级结果与重试。** 每个实例记录 `instance_id / pod_name / node / image_digest / attempt / started_at / finished_at / phases / outcome / failure_reason`。Pod 被驱逐、镜像拉取失败、调度超时是其基础设施失败，按策略有限重试且必须换新 Pod；patch apply 失败、测试失败、空补丁是模型能力结果，不应自动重试。Timeout 单列，不能在总分里静默消失。结果落盘后再删除 Pod 对象（或保留窗口供查日志）。
5. **镜像与缓存策略。** 只从经审批的镜像仓/前缀拉取，digest 固定；使用内网镜像仓/镜像缓存，预热节点；先不把“自动构建所有实例镜像”放进 runner（构建需要网络与更重的 I/O，应在离线 CI/预热流水线完成）。Verified 为 x86_64 语义；需要独立的 amd64 节点池。Nebius 自己是从 Docker Hub 导入内网仓来规避拉取和限流问题，这条值得照做。
6. **调度与隔离。** 用 ResourceQuota / LimitRange / PriorityClass；避免一个大型评测 Task 占满整个集群（Nebius 明确提到早期大批量任务影响其他工作负载）；按优先级/配额限并发。并发默认建议先小后大，用实测 CPU/内存/throttle/eviction 校准 requests；不要把上游的“宿主机建议值”直接当每实例 limit。
7. **范围控制。** 一期只做 patch evaluation，不做 LLM 解题。后续若要 agent rollout，同一个每实例 Pod 执行层可以复用，但增加模型 API、工具调用、token/成本、交互式超时；这些指标不要混进 SWE-bench evaluation 的耗时。

### 3.4 分期落地与 Go/No-Go

> 更新：实施阶段以 [`swe-bench-service-design.md`](swe-bench-service-design.md) §7 为准；下表保留初版供对照。

| 阶段 | 做什么 | 通过条件（建议） |
|---|---|---|
| **P0 独立 PoC**（推荐立即做） | 在独立分支/独立 namespace 写一个最小 batch controller，不做 Argus UI/DB 改动；选 SWE-bench Verified 的 5–10 个实例（覆盖不同 repo），准备 gold 补丁与一个明确失败的补丁；内网镜像仓导入对应实例镜像；每个实例一个 Job/Pod | ① 与上游 harness（同 commit、同镜像 digest、Docker 本地）逐实例 `resolved` 与失败原因一致；② 镜像不同、Pod 不同；无 SA token，实例 Pod 无法访问 K8s API，默认 egress 下测试可跑；③ 取消/超时/删除 Pod/节点抢占后无残留，实例级重试不覆盖已完成实例；④ 从 Prometheus 能查询到每个实例 Pod 的 CPU/内存/等待/时延与 OOM，能生成一次汇总；⑤ 记录每实例 notes：镜像拉取耗时、镜像体积、CPU/内存峰值、测试耗时、失败原因 |
| **P1 小规模** | 50 个实例，并发逐步提高；镜像缓存/预热；接入目标集群 Prometheus/Grafana；建立资源画像和配额 | 50 实例无孤儿 Pod；infra failure 可控且可归因；吞吐与 p50/p95 可解释；资源 requests 有数据依据；不因评测打满共享集群 |
| **P2 完整 Verified** | 500 实例；失败重放/幂等；结果归档；内网镜像源稳定 | 全量结果可复现到同 dataset revision/predictions hash/image digest；有完整失败分类与成本报告；与官方 harness 在抽样上等价 |
| **P3 Argus 产品化** | 按仓库流程追加设计裁决（状态机/数据表/API/OpenAPI 同步）；`swe-bench-eval` 为内置 runner，增加子执行记录与批量执行器；Web 提交/结果页/指标展示 | 平台语义一致：Task 重试与实例重试边界清楚、清理与 GC 完整、RBAC 最小权限；**不是把 K8s 权限发给 Runner 的捷径** |

> 关键 Go 条件：**真实实例上评测等价 + 能定义可接受的安全边界**。如果团队不接受 SWE-bench 实例 Pod 以 root/可写根运行，或没有可用的隔离运行时/独立节点池，那么 P0 的隔离验证就是阻塞项，不能靠“先跑起来再补安全”推进。

## 4. 性能监控方案

### 4.1 监控分层与数据源

| 层 | 看什么 | 数据源 | 备注 |
|---|---|---|---|
| 批量编排 | 总实例数、完成/运行/排队/失败数、进度、产出速率、ETA、队列等待、实例重试次数 | controller 暴露 Prometheus 指标；结果 JSONL/DB 事件 | 仅使用有界 label（如 `benchmark`, `split`, `outcome`, `failure_reason`）；**不要把 instance_id 放 Prometheus label**，高基数会拖垮监控。明细放日志/结果 |
| Pod 生命周期 | Pending 原因（调度失败、镜像拉取失败、挂载失败）、start→running→finish、重启、退出码、OOMKilled、Evicted | kube-state-metrics + K8s Events/exporter + controller 事件 | `kubectl` 的 `ContainerCreating` 等是 kubectl 推断，不是 API 字段；需按 `Pod.status` 显式归类，与 Nebius 经验一致 |
| 资源使用 | CPU 使用核数/与 requests、limits 的比；CPU throttling；内存 working set 与 limit；峰值；临时存储/可写层；网络收发；节点磁盘压力 | 目标环境 Prometheus 的 kubelet/cAdvisor 指标（必要时 node-exporter） | **metrics-server 只能当前瞬时值且默认只留最近样本，不适合回看/ephemeral Pod 生命周期分析**；现有 `/metrics` 不含这些 |
| 评测质量 | resolved rate、unresolved、empty patch、infra failure、ambiguous failure、error、timeout、patch apply 失败、测试阶段耗时 | 受信任聚合器按实例事件计数 + 官方 `results.json` | 官方总数口径保留；infra failure 不能混进模型 unresolved 后静默省略；可同时展示分母不同的“原始/完成/剔除 infra 后”但必须标明分母 |
| 成本与效率 | CPU-core-seconds、GiB-seconds、Pod-hours、每完成实例/每 resolved 实例的成本、平均等待占比 | Prometheus 按实例/批次聚合；计费单价 | 对比较不同并发/缓存策略很有用 |
| 可选（rollout 时才需要） | LLM TTFT/TPOT、tokens、调用数、工具调用数、单步延迟、模型成本、上下文长度 | agent 侧 OTel/Prometheus、LLM 服务指标 | 与 evaluation 的测试耗时分开统计 |

### 4.2 命名与标签约定（PoC 建议）

- 给每个实例 Pod/Job 打稳定 label：`argus.io/managed=true`、`argus.io/task`、`argus.io/attempt`、`argus.io/runner-seq`、`argus.io/role=test`，以及 `swebench.io/instance-hash`（短哈希）、`swebench.io/try`、`swebench.io/batch`。不要用 `instance_id` 原串做高基数 Prometheus label；需要关联时用 pod 名 / `kube_pod_labels` join。
- 受信任 controller 暴露的指标示例（名称可按 Argus 指标命名规范调整）：

```text
swebench_instances_total{dataset,split,outcome,failure_reason}
swebench_instances_in_flight{dataset,split,phase}
swebench_queue_depth{dataset,split}
swebench_instance_duration_seconds{dataset,split,phase}   # histogram; phase=total|patch_apply|test|pod_wait
swebench_pod_pending_reason_total{dataset,reason}
swebench_infra_retries_total{dataset,reason}
swebench_images_pull_seconds{dataset}                     # histogram（可从 K8s events/镜像拉取事件近似）
```

- `outcome` 建议取值：`resolved`、`unresolved`、`empty_patch`、`infra_failure`、`timeout`、`error`；`failure_reason` 使用有限枚举（如 `image_pull_failed`、`oom_killed`、`evicted`、`pod_timeout`、`patch_apply_failed`、`test_timeout`、`logs_unparseable` 等）。
- `result.json` 里的 `metrics[]` 用于持久化汇总；原始每实例数据放 `raw/instances.jsonl`，避免把几万条明细塞进报告 metric 数组。示意：

```json
{
  "name": "resolved_rate",
  "value": 0.0,
  "unit": "ratio",
  "statistic": "mean",
  "sample_size": 10,
  "labels": {"dataset": "SWE-bench_Verified", "split": "test", "dataset_revision": "<pinned>"}
}
```

  同一 `labels` 下还可加 `infra_failure_rate`、`completed_rate`、`empty_patch_rate`、`instance_duration`（p50/p95）、`queue_wait`（p50/p95）等；每个 metric 的建议 `sample_size` 填有效样本数。总体 `status` 只在执行流程失败时标 failed；测试未通过但评测正常完成是 `succeeded`（与 Argus 不做门禁的原则一致）。

### 4.3 PromQL / Dashboard 最小集

以下按 kube-prometheus-stack 的标准 cAdvisor/KSM 指标命名；实际集群应先用 `curl /api/v1/label/__name__/values` 或 Grafana Explore 核对指标名。 

**看板 1：批次总览**

```promql
# 正在运行的实例 Pod 数（按批次/任务）
count(kube_pod_status_phase{namespace="argus-swe", phase="Running"} == 1)

# 单批次完成速率（controller 指标）
sum(rate(swebench_instances_total{outcome=~"resolved|unresolved|empty_patch"}[5m]))
  / sum(rate(swebench_instances_total[5m]))

# 平台失败占比（不是模型得分）
sum(rate(swebench_instances_total{outcome=~"infra_failure|timeout|error"}[15m]))
  / sum(rate(swebench_instances_total[15m]))
```

**看板 2：资源与公平性**

```promql
# 每个 Pod 的 CPU 使用（核）
sum by (pod) (
  rate(container_cpu_usage_seconds_total{namespace="argus-swe", container!="", container!="POD"}[1m])
)

# 每个 Pod 的内存 working set
sum by (pod) (
  container_memory_working_set_bytes{namespace="argus-swe", container!="", container!="POD"}
)

# CPU throttling 比例
sum by (pod) (rate(container_cpu_cfs_throttled_periods_total{namespace="argus-swe"}[5m]))
  / sum by (pod) (rate(container_cpu_cfs_periods_total{namespace="argus-swe"}[5m]))

# OOMKilled（计数/趋势）
sum by (pod, container) (
  kube_pod_container_status_terminated_reason{namespace="argus-swe", reason="OOMKilled"}
)

# 临时的可写层/临时存储使用（cAdvisor；不同栈可能叫 container_fs_usage_bytes）
sum by (pod) (container_fs_usage_bytes{namespace="argus-swe", container!="", container!="POD"})
```

- 需要“整个 Pod 生命周期的峰值（而不是当前值）”时，用 Prometheus recording rules / `max_over_time(...[<pod lifetime>])`，或让 controller 在 Pod 终态后从 Prometheus 查询窗口聚合并写回结果；不要用 `last_over_time` 冒充峰值。`kube_pod_labels` 可把自定义批次 label join 到 cAdvisor 指标；如果使用 VictoriaMetrics/Mimir，join 语义/remote read 需按目标栈调整。
- 对短命 Pod，Prometheus 抓取间隔要小于 Pod 常见寿命（例如 15s 或更短），否则会丢样本；这是 PoC 要测的可靠性指标。`kube-state-metrics` 的存活/终止事件、Pod 创建/完成时间、重启数和等待原因也应纳入，因为 **Pod 被删后 cAdvisor 时间序列会 stale，但历史仍在 Prometheus**。
- 若目标集群没有 Prometheus：先确认组织已有监控栈；PoC 可临时部署一套仅用于测试的 Prometheus + kube-state-metrics，但不要把完整监控组件纳入 Argus chart（设计上平台不建第二套监控）。Argus 自身 `/metrics` 的漂移可另开修复项，不应阻塞把 Pod 资源观测交给集群监控。

**看板 3：失败归因与阶段耗时**

- Pending 原因 TopN：按 KSM 等待原因/调度条件 + Event exporter 汇总 `Unschedulable`、`ErrImagePull`、`ImagePullBackOff`、`FailedMount`。
- 实例耗时直方图 p50/p95/p99：总时延、等待调度/拉镜像、patch apply、测试执行；按 repo 分面（避免把不同 repo 的测试集混成一个均值）。
- 失败分类：`infra_failure`、`ambiguous_failure`、`timeout`、`empty_patch`、`patch_apply_failed`、`test_failed`；infra failure Top 原因（节点抢占、OOM、镜像拉取）。
- 告警建议（阈值先作为 PoC 基线，不是拍脑袋的最终值）：`infra_failure_rate` 连续 15m 超 1%；任意 OOMKilled/Evicted > 0 需排查；Pod Pending p95 > 2m（镜像预热/调度容量）；CPU throttling 持续 > 5%；`kube_pod_status_scheduled{condition="false"}` 持续；controller 重试/结果落盘失败；Pod 孤儿超过清理窗口。质量结论是否达标归上层/Agent，平台不设 Gate。

## 5. 本机实验记录与未验证项

**验证过的：**

- 本地 kind 上，`restricted` namespace 创建 privileged DinD Pod 被 API 拒绝（完整原因见 §2.3）。
- 本地 kind 上，UID 10001、RuntimeDefault、drop ALL、只读根、只读根 + `/tmp` emptyDir 的 Podman 探针无法 re-exec/clone。
- 放宽 seccomp 到 `Unconfined` 后 Podman 可初始化（rootless=true），但 UID 10001 无 subuid、UID 1000 的 `newuidmap` 被 `allowPrivilegeEscalation: false` 阻断，未完成内层容器执行；进一步放宽（allowPrivilegeEscalation / capabilities / privileged）不在本次实验范围。
- 当前 kind 无 Metrics API；Argus `/metrics` 实现、OpenAPI 描述与设计文档的指标差距已按源码核对。
- 实验创建的两个 namespace 已删除，节点上临时 tar 文件已清理。

**还没验证、必须在 P0 回答的：**

- 用真实 SWE-bench Verified 实例镜像跑 gold 与错误补丁，与上游 harness 的 `resolved`/失败原因逐实例一致。本轮已通过代理镜像站取到新/旧 Verified 数据集（各 500 行）并读取 488/500 个实例镜像 manifest；但 `docker.1ms.run` 对匿名实际拉取（`astropy__astropy-12907`）返回 429，未完成真实 gold 运行。需要内网镜像仓/认证代理或等限流恢复后再做。
- 实例镜像在专用安全配置（root/可写层/是否需 `SYS_ADMIN`）下的实际可行性、各 repo 的 CPU/内存/临时存储分布与 p95；是否可使用 gVisor/Kata 或必须专用节点。
- 镜像拉取/解包在目标集群的耗时与限流；内网 registry 的 schema/带宽；300–500 实例的吞吐与成本。
- Prometheus 采样间隔对短命 Pod 的覆盖；KSM 自定义 label join 在目标监控栈的可用性。
- 上游 SWE-bench 版本固定点、数据集 revision（HuggingFace `SWE-bench/SWE-bench_Verified` 或 `princeton-nlp` 别名）与预测文件/镜像 digest 的可追溯登记方式。

## 6. 参考

[^nebius]: [Nebius, “Behind SWE-rebench: Infrastructure to collect massive datasets of SWE tasks and evaluate agents at scale”](https://nebius.com/blog/posts/infrastructure-behind-swe-rebench)（2025-11-07）。文中描述了 Kubernetes 直接管理单个 Pod、Pod 状态超时、父 Pod/实例/run 标签、僵尸 Pod 清理、实例级重跑、用 kube-state-metrics/custom labels/集中日志与自研指标做监控、按监控中位数调 requests（limits 例 4 CPU/16GB），以及评测时 Podman rootless inside Tracto、Verified 500 任务约 18 分钟。
[^harness-docs]: SWE-bench 官方仓库固定快照 `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e` 的 [Evaluation Harness Reference](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/docs/reference/harness.md)（Layer 架构、Cache Levels、Resource Requirements、Performance Benchmarks）。
[^harness-docker]: 同快照 [swebench/harness/run_evaluation.py](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/run_evaluation.py)：`_docker_client()` 用 `docker.from_env()`（L65-L69），`client.containers.create()` 以 `CONTAINER_USER` 运行并 `cap_add=["SYS_ADMIN"]`（L116-L141），`exec_run_with_timeout(container, "/bin/bash /eval.sh", timeout)`（L367-L368），实例并行由 thread pool `run_instances` 驱动（L432-L475）。
[^harness-user]: 同快照 [swebench/image_builder/constants/__init__.py](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/image_builder/constants/__init__.py#L6-L8)：`CONTAINER_USER = "root"`、`CONTAINER_WORKDIR = "/testbed"`。
[^harness-report]: 同快照 [swebench/harness/reporting.py](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/reporting.py#L140-L163)：输出 `total/submitted/completed/resolved/unresolved/infra_failure/ambiguous_failure/empty_patch/error` 等实例数与 id 列表。
[^image-names]: SWE-rebench fork 快照 `e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284`（2026-06-03）的 [swebench/harness/test_spec/test_spec.py](https://github.com/SWE-rebench/SWE-bench-fork/blob/e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284/swebench/harness/test_spec/test_spec.py#L136-L142) 与同文件 `arch = "x86_64"`（L263）；该 fork 的 `DOCKER_USER = "root"`、`DOCKER_WORKDIR = "/testbed"`（`swebench/harness/constants/__init__.py` L75-L76），评测入口仍通过 `docker.from_env()` 和 thread pool。
[^tracto-readme]: 同 fork [swebench/harness/tracto_eval/README.md](https://github.com/SWE-rebench/SWE-bench-fork/blob/e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284/swebench/harness/tracto_eval/README.md)：TractoAI 后端要求预构建镜像；示例导入 SWE-bench Verified 500 个 `swebench` 镜像；用 `docker`/Podman 兼容层跑实例。
[^tracto-code]: 同 fork [swebench/harness/tracto_eval/run_evaluation_tracto.py](https://github.com/SWE-rebench/SWE-bench-fork/blob/e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284/swebench/harness/tracto_eval/run_evaluation_tracto.py#L286-L310)：`job_count=len(run_test_specs)`（一实例一 job）、`tmpfs_size`、`cpu_limit=max(tmpfs_size/4,1)`、`user_slots=TRACTO_EVAL_MAX_PARALLEL_JOBS`、`max_failed_job_count=1`；`network_mode="host"`（L176）；默认 `TRACTO_EVAL_TMPFS_SIZE_GB=16`（L37）；Podman storage 为 VFS（`tracto_eval/utils.py`）。

**Argus 内部依据（基线 `4d7451e`）：**

- [`design/ARCHITECTURE.md`](../../design/ARCHITECTURE.md)：§0.5 前置裁决、§4.2 Runner 粒度、§5.3/§5.10 契约边界、§7.1/§7.8 串行与重试、§12.6 可观测性、§12.7 容量、§13 Non-Goals、附录 A。
- [`design/impl/execution.md`](../../design/impl/execution.md)：§1 Executor 边界、§2 Job 渲染固定项（`automountServiceAccountToken: false`、只读根、非 root、backoffLimit 0）、§4 生命周期观测、§5 超时与取消。
- [`design/views/06-physical-view.md`](../../design/views/06-physical-view.md)：§2 K8s 对象、§4 网络/RBAC、§5 容量、§7 高可用。
- [`server/internal/executor/render.go`](../../server/internal/executor/render.go)：`BackoffLimit=0`、`RestartPolicy=Never`、`AutomountServiceAccountToken=false`、`RunAsNonRoot`、`RuntimeDefault`、`ReadOnlyRootFilesystem`、drop ALL（约 L240-L305）。
- [`server/internal/executor/observe.go`](../../server/internal/executor/observe.go)：观察 pod phase/终止原因映射，不采集 CPU/内存实际用量。
- [`server/internal/api/metrics.go`](../../server/internal/api/metrics.go)：当前 `/metrics` 输出。
- [`server/api/openapi.yaml`](../../server/api/openapi.yaml#L1974-L1993)：`GET /metrics` 描述与其声明的指标集。

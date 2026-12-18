# genet-deploy 变更记录

本文件保留 Runner 的历史版本说明与故障复盘。这些内容不属于 `runner.yaml` 的 `description`（面向用户的字段）。

## 1.0.23（2026-12-17）

- 新增排队完成后的服务就绪等待上限（issue #394）：任务级队列项（`GET /api/open/queue/services`）实际观测到 `running` / `completed` 时记录 `deploy-state.queue_done_at`（RFC3339 UTC，只写一次、单调保留；接口临时 5xx/超时/item 消失或旧布局都不重置）。超过 `AG_DEPLOY_POST_QUEUE_TIMEOUT`（秒，缺省 3600=1 小时；`0`/`off` 关闭）仍未就绪时提前结束部署等待：`phase=blocked`、`DEPLOY_BLOCKED`、`reason_code=post_queue_not_ready`、退出码 1，message 说明“排队已完成后的就绪等待超时”，保留发布/端点状态、Pod 进度与重启次数、Genet 提示与下一步建议；按 1/6（10 分钟）、1/2（30 分钟）、11/12（55 分钟）比例做渐进告警（小阈值测试同样生效）。
- 计时只在确认排完队后开始：一直 `queued`/`blocked`、旧 Genet 无 `/api/open/queue/services`（404）、任务项缺失或持续不可用时都不启动该上限，不误杀仍在排队的部署；总窗口 `AG_DEPLOY_TIMEOUT` 先耗尽时仍按原有 `deploy_timeout` 收口。服务 ready 后 `genet-deploy` 立即成功退出，本计时随之结束，后续 precheck/test/clean 不受影响。
- `deploy-state.json` 增加可选字段 `queue_done_at`；server `deploystate.Parse` / `Project` 与 `validate_deploystate.py` 同步校验并透传（旧快照缺省兼容）。
- 测试：stub Genet 新增 `--queue-services-fail-after`、`--queue-services-empty-after`、`--pod-restarts`；新增 S47–S54 覆盖 queued 超阈值不触发、running 后超阈值收口、接口 500/item 消失保留锚点、旧 Genet/无 item 不启动、阈值内成功、0/off 关闭、总窗口优先。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.22 升到 1.0.23；新镜像需由下一次 Runner 发布流水线构建（本次未发布）。

## 1.0.24（2026-12-18）

- `runner.yaml` 的 `placeholder` 换成 PD 分离模板（prefill + decode + proxy，A2 双机 16 卡，UCM）：三个角色各自的 `storage`（emptyDir / NFS / dynamicPVC）、local-dp 多端口与脚本原样保留，注释精简到 4 行。
- 示例修正（PR #406 评审）：decode 的 Mooncake `engine_id` 改为 `"1"`（与上游参考模板一致，原来和 prefill 同为 `"0"`，重复值会影响 P/D KV 传输配对）；proxy 脚本的 `${decode_ports?:}` 改回上游的 `${decode_ports:?}`。
- `description` 里 `environment.queue` 一句改为「由 Genet 按独占池注入，values 里不用写」（Genet 按独占池改写 `environment.queue`，见其 `stack_placement.go`）。
- values 预检的加速卡告警不再只看 `podDefaults`：`roles[].resources` 里已声明 `huawei.com/Ascend910` 时不再告警「未声明加速卡资源」（新增事实 `any_role_accelerator_declared`，自检补一条向量）。values 仍是原文透传，预检仍为 warn-only。
- `run.sh` 的 `VERSION` 同步抬到 1.0.24（启动 / 诊断日志打印的就是它）；`scripts/check-runner-image-tag.sh` 增加 genet-deploy 的 run.sh `VERSION` == runner.yaml `version` 断言。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.23 升到 1.0.24；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.22（2026-12-16）

- 修复 Genet 403 一律报成 `genet_auth_failed`/“检查 API Key”的问题（issue #377）：现在只有 401 以及响应体明确指向 API Key/令牌/凭据的 403 才算认证失败（`genet_auth_failed`，退出码 2，下一步检查 API Key）。
- 非鉴权 403（资源池策略、配额、节点/队列等，如 `{"error":"fullPool policy has no effective nodes in pool exclusive"}`）按 Genet 业务拒绝处理：`DEPLOY_FAILED` + `reason/reason_code=genet_rejected`，退出码 1；`failure.message` 保留响应体的可读原因，`next_action` 指向检查 Genet 队列、节点资源与资源池策略/配额。用户日志同样带出可读原因，错误提示不再把排障方向引向 API Key。POST 与轮询/预检 GET 的 401/403 统一走同一判定。
- 测试：stub Genet 新增 `--post-403 auth|policy`、`--get-403 auth|policy` 注入；新增 S42–S46 回归用例覆盖 POST/GET 的非鉴权策略 403、凭据 403 与 401；server `deploystate.FailureFromState` 新增非鉴权 403 透传用例（`DEPLOY_FAILED/genet_rejected`、原因与 next_action 保留、不含 API Key 字样）。
- `deploy-state.json` 的 `pods[]` 新增 `phase`（Genet release 返回的 Pod phase 原值，缺失时回落 `status`，单行化并截断到 32 字符）。等待卡可据此区分 Pending 与 Running；拉镜像、容器启动、等待就绪等更细阶段由平台采集器的活集群 Pod 快照提供。
- 旧 runner 快照没有 `phase` 字段，读取端按缺省处理，不判错。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.21 升到 1.0.22；新镜像需由下一次 Runner 发布流水线构建（本次未发布）。

## 1.0.21（2026-12-16）

- 就绪收尾前再取一次任务级队列状态：避免部署已成功、但最后一次定期抓取仍停在 `queued/blocked`，导致归档快照/页面显示“排队中”的矛盾。若队列端点失败仍保留上次水位，不影响部署成功。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.20 升到 1.0.21；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.20（2026-12-16）

- 任务级调度队列观测：每 5 轮轮询（best-effort）除 `GET /api/open/queue` 全局水位外，再查 `GET /api/open/queue/services`，按 `releaseName == RELEASE_NAME` 且（namespace 已知时）`namespace == NAMESPACE` 匹配本任务；把 `queuePosition`（>0 才写真实位次，否则 `position: null`）、`queueStatus`、`phase`、`queueName`、`poolType`、`waitingSeconds`、`totalQueued`、`blockReason`、`podGroupName`、`podGroupConditions`（单行化、最多 8 条）写入 `deploy-state.queue`，并附 `observed_at`（RFC3339 UTC）与 `source`（`genet:/api/open/queue+services`；仅全局水位时为 `genet:/api/open/queue`）。
- 兼容降级：旧 Genet 没有 `/api/open/queue/services`（404）、500/超时/不可解析或返回中没有本任务 item 时，只保留全局水位与全局 `queueName`/`poolType`，不写 `status` 等任务级字段、`position` 保持 `null`，绝不判部署失败；旧 `/api/open/queue` 形状（只有 `queue.state/pending/inqueue/running`）继续兼容。
- 用户日志：`queue_hint` 扩展为简洁摘要（如 `队列 genet-exclusive：排队中（第 3 位，已等 42 秒）；队列水位：待入队 3 / 排队中 1 / 运行中 2；阻塞原因：…`），只在队列信息变化时输出一条（`observed_at` 变化不触发），不再随进度心跳重复；无任务项/旧 Genet 时保持原有 `队列水位：等待 X / 排队 Y / 运行 Z` 文案。原始响应与字段仍只进 `raw/`。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.19 升到 1.0.20；新镜像需由下一次 Runner 发布流水线构建（本次未发布）。

## 1.0.19（2026-12-16）

- 修复未解析出 `model_path` 时把“未能解析出模型路径”的用户提示写进 `exports.env`、导致平台收割报 `EXPORT_INVALID` 的问题。提示仍写用户日志，`exports.env` 保持纯 KV 行，不导出空 `AG_MODEL_PATH`。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.18 升到 1.0.19；新镜像需由下一次 Runner 发布流水线构建。

## 1.0.18（2026-12-16）

- `runner.yaml`：`description` 精简为面向使用者的用途、输入、产物与限制说明；检查并清理参数/环境变量说明中的内部编号与开发变更口吻。历史版本说明原样保留在本文件下方。
- 内容发生变化，`version` 与 `image` tag 同步从 1.0.17 升到 1.0.18；新镜像需由下一次 Runner 发布流水线构建。

## 历史版本说明（原 `runner.yaml.description`，截至 1.0.17）

内置 deploy Runner：读取 Genet 部署描述（params.yaml，语义原样透传，平台不解析），
经 Genet OpenAPI 以确定性 releaseName 幂等拉起 Helm release（noWait=true），
轮询部署状态并周期原子改写 $AG_OUTPUT_DIR/deploy-state.json（temp+rename）；
服务就绪（helm release deployed 且 callInfo.endpoint.status=ready，两根轴，D-45）后
导出 AG_SERVED_URL / AG_SERVED_MODEL_NAME / AG_MODEL_PATH / AG_DEPLOY_REF 四件套。
失败在 deploy-state.json 写明归类（DEPLOY_BLOCKED / DEPLOY_FAILED）后按退出码表达（§9.3）。
平台只读 deploy-state.json 与 exports，不直连 Genet（D-70）。

values 预检（issue #244 / #303 / #306）：stack 缺 service.role、roles 无任何 ports 只 WARN
并继续部署（1.0.12 起恒为 warn-only，预检没有拦截权；AG_DEPLOY_PRECHECK 已废弃并被忽略），
由 deployed 但 endpoint 持续 pending 的节流告警与超窗收尾兜底。预检由内置 values-check
（Go YAML 子集解析器，多阶段构建编译进镜像，纯标准库零第三方依赖；构建期跑 --self-test
自检）做精确解析：支持与父键同列的无缩进块序列；锚点/别名等不支持形态输出 ok=false 并
回退行级启发式（不会静默截断误杀）；podsPerInstance>1 共端口与 engine/prefill/decode
未声明 Ascend910 打 WARN。

资源上限体检（issue #310，恒 warn-only）：limits.memory 超过 AG_DEPLOY_WARN_MEMORY_LIMIT
（缺省 200Gi）或 /dev/shm sizeLimit 超过 limits.memory 一半时 WARN——Guaranteed Pod 受
kubelet 保护（oom_score_adj≈-997），上限远超单 NUMA 容量时节点 global OOM 只能杀系统
守护进程。硬拦请用外部准入，预检保持无拦截权。

审计（issue #310）：deploy-state.json 带 identity 块（task_id/attempt/runner/
submitted_by/user_label）。Pod 名前缀 = release_name（arg-<hash>），集群侧事故（OOM /
异常 Pod）凭 Pod 名反查任务与提交者——映射落盘 NFS，不再依赖「用户自己报」。平台向
所有 runner 注入 AG_TASK_SUBMITTED_BY（原文）与 AG_TASK_USER_LABEL（脱敏 K8s label
value，domain.SanitizeLabelValue）。

────────────────────── 写 values 的要点（逐条自检） ──────────────────────
【A. 四条必写，缺一条就白等】
A1. service: {role: <角色名>, type: ClusterIP, port: 80}
    Genet 只认它生成 <release>-api Service；没有就 callInfo.endpoint 永远 pending
    （预检只 WARN 继续部署，预检没有拦截权；1.0.12 起恒为 warn-only）。
A2. roles[].http.ports（hostNetwork 下就是节点端口）。direct 写 1 个，如 [8000]；
    localDP 写 N 个（一进程一端口）；多实例同节点必须端口不同。
A3. roles[].resources —— 不写会继承 podDefaults 的 huawei.com/Ascend910: "8"。
    推理角色就写整机：requests/limits {huawei.com/Ascend910: "8", cpu: "32", memory: 256Gi}。
A4. environment.queue —— 不必写：Genet 按独占池改写该键（`stack_placement.go`），values 里不写也不会 Pending。
A5. model_path —— **终极约定（优先级最高的约定）**：values 顶层显式写
    model_path: /mnt/model/<模型目录>。纯结构化、不依赖任何脚本启发式，是唯一可靠
    来源；不写也不会出错——runner 降级到 values-check 简易解析器（沿 serve 命令解析
    实际加载的路径，变量名无关）→ 行级启发式 → 挂载目录推断。最终值与来源在
    deploy-state.model_path / model_path_source 永远可查（任何 phase，含失败终态）。

【B. 按形态写】
B1. environment.nodeEnv.<节点名>：节点相关变量（LOCAL_IP / NIC_NAME / HCCL_SOCKET_IFNAME /
    VLLM_USE_NETIF …）。chart 不自动生成这些；渲染成 ConfigMap /etc/uc-stack/<节点名>，
    Pod 启动时若文件存在则 source（不存在会跳过，不报错）。
    平台/Genet 已经注入的有：POD_NAME、POD_NAMESPACE、POD_IP、HOST_IP、NODE_NAME、
    NODE_RANK、GROUP_SIZE、MASTER_ADDR（chart）；VLLM_HOST_IP(=RoCE IP)、VLLM_USE_NETIF、
    VLLM_NETWORK_INTERFACE、VLLM_DETECT_MULTI_IP（Genet mutator）。
    所以 LOCAL_IP 的解析顺序是 LOCAL_IP → VLLM_HOST_IP → POD_IP：
    单机可以不写 nodeEnv；跨机/PD 建议显式写 RoCE IP(192.168.3.x) 与网卡名，别靠默认。
B2. 单机：replicas 1、podsPerInstance 1、launch 缺省 direct、nodeSelector 绑 kubernetes.io/hostname。
B3. 跨机合设（一个引擎跨节点）：podsPerInstance 2、http.servingPods: leaderOnly、
    脚本里 --data-parallel-size $GROUP_SIZE --data-parallel-size-local 1，
    worker 加 --headless --data-parallel-start-rank $NODE_RANK。
B4. PD 分离：prefill/decode 各一个角色（direct/TP8），第三个角色 proxy 写
    launch: pdProxy + dependencies: [prefill, decode]，service.role 指向 proxy。
    proxy 不能进 gang（会报 gang startup deadlock）。
B5. gang：只放必须同时启动的角色（跨机同引擎、PD 的 prefill+decode）。

【C. Genet 侧硬约束（违反会被拒或调度失败）】
C1. compute 角色按名字判定：engine / prefill / decode 的 requests+limits 必须有加速卡，
    否则 400 compute role requires an accelerator。纯 CPU 服务请换别的角色名。
C2. MutatingWebhook 强制 hostNetwork=true（ns 带 genet.io/managed=true），containerPort 自动
    补 hostPort → 同节点两个 Pod 同端口必然调度失败（0/13 nodes … didn't have free ports）。
C3. podTemplate.spec 的 privileged、Ascend driver/firmware、/etc/hccn.conf 挂载是 NPU 必需项。
C4. PodGroup/queue 走 volcano；schedulerName 必须是 volcano，池节点带
    genet.io/non-shared-pool=true:NoSchedule 污点，需对应 toleration。

【D. 探针与冷启】
D1. 默认三探针是 exec: [/bin/bash, /etc/uc-stack/check-http.sh]，脚本内部用 curl。镜像没有 curl
    时必须换 httpGet，并且显式写 exec: null（否则与默认 exec 合并，仍是 exec 探针）。
D2. 大模型冷启 20~35 分钟：startupProbe failureThreshold×periodSeconds 要够（如 240×10s），
    脚本里 VLLM_ENGINE_READY_TIMEOUT_S 也要放大（如 36000）。

【E. 本 Runner 额外读取的展示/路由字段（原文透传，不改 values）】
    package_type: stack | pd（缺省 stack）；template_path（可选，charts/xxx）；
    model（回退 AG_SERVED_MODEL_NAME）；model_path（导出 AG_MODEL_PATH）。
    model_path 还支持两条启发式：roles 脚本体 MODEL_PATH= 赋值、vllm serve 的首个位置参数。

【F. 五个真实形态的可跑 values】见 runners 文档 / 项目 genet-values/examples/：
    01 单机 V4.1 TP2+PCP4（8 卡）、02 单机 V4-Flash TP8（8 卡）、
    03 PD 分离 prefill+decode+proxy（16 卡）、04 双机合设 DP2×TP8（16 卡）。

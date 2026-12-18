# genet-deploy 部署 Skill：values、队列与排障

面向通过内置 `genet-deploy` 部署推理服务的提交者与排障者，按 `genet-deploy@1.0.22` 的 `runner.yaml`、Runner README、`values-check.go` 与 CHANGELOG 整理。**强制约束以 `runner.yaml`、平台提交校验及后端实现为准，本 Skill 只解释“为什么”和“怎么做”**；冲突时以 Runner 目录与 `design/ARCHITECTURE.md` 为准。

## 适用范围

- 目标 Runner：内置 `genet-deploy`（`role: deploy`，仅内置 Runner 可声明）。输入是整份 uc-stack values YAML，平台语义上原样透传给 Genet；Runner 只额外读取少量展示/路由字段（如 `package_type`、`template_path`、`model`、`model_path`）。
- 输入通道是 `deploy.input`（完整 values 原文；Web 的 uc-stack 结构化视图只是编辑方式）；`parameters` 必须为空。它负责在 Genet 幂等拉起 Helm release、轮询、写 `$AG_OUTPUT_DIR/deploy-state.json`，就绪后导出 `AG_SERVED_URL` / `AG_SERVED_MODEL_NAME` / `AG_MODEL_PATH`（解析到时）/ `AG_DEPLOY_REF`。部署成功后由 `genet-clean` 清理。
- 它不测服务是否真能回答，也不替代 `endpoint-probe`/测试 Runner；`ready` 只代表服务地址可解析。`GENET_API_KEY` 走 Task secrets（其绑定的 namespace 决定部署目标），`AG_GENET_BASE_URL` 由平台/任务提供，不要把凭据、内网地址或 token 写进 values。
- 注意：values 预检自 1.0.12 起、资源体检自 1.0.14 起都**恒为 warn-only**，`AG_DEPLOY_PRECHECK` 已废弃并被忽略；不少看起来合法的 values 要到 Genet/K8s 侧才暴露问题，所以下面的清单不能省。

## 读状态：几个观察面不要混

| 字段 | 是什么 | 别误读 |
|---|---|---|
| `phase` | 平台五值阶段：`queued` / `accepted` / `deploying` / `ready` / `blocked` | 展示阶段，不是 Genet 原值或队列状态；`queued` 也可能在等调度，`deployed` 不等于 `ready` |
| `genet_status` | Helm release 原值（如 `deployed`） | 只说明 release 状态，还差 endpoint 这根轴 |
| `endpoint_status` | `callInfo.endpoint.status` 原值：`pending` / `ready` / `blocked` | `ready` 仅代表 URL 可解析，不代表模型能力已验证 |
| `pods[]` | `name` / `role` / `node` / `ready` / `restarts` / `phase` | 不含容器退出码、CrashLoopBackOff 等细节；细粒度状态看活集群 Pod 快照、describe 与日志 |
| `queue` | 全局水位 + 任务级队列项 | `position: null` 是“未知/未提供”，不是第 0 位或第一位 |
| `failure` | `code` / `reason` / `reason_code` / `message` / `next_action` | 失败终态先读这里，再对照日志 |
| `model_path` / `model_path_source` / `served_model_name` | Runner 解析的模型路径、来源与模型名，任何 phase 都写 | 空不一定是部署失败，但下游依赖 `AG_MODEL_PATH` 时会受影响 |

- 就绪是**两根轴**：`genet_status=deployed` 且 `endpoint_status=ready` 且 `endpoint.url` 非空，才写 `exports.env` 并 `phase=ready`。只看 `genet_status=deployed` 不够。
- 失败终态折叠为 `phase=blocked`（平台五值没有单独的 deploy failed 子态）。Runner 退出码：0 就绪 / 1 未就绪或 Genet 调用失败 / 2 参数、输入或认证错误；最终归类以 `failure` 与平台为准。

## 队列与“排队完成后再计时”的边界

- 全局水位：`queue.pending`（待入队）/ `inqueue`（排队中）/ `running`（运行中）来自 `GET /api/open/queue`，只代表全体。任务级信息来自 Runner 每 5 轮低频、best-effort 查询的 `GET /api/open/queue/services`：按 `releaseName`（namespace 已知时同时按 namespace）匹配本任务，写入 `queue.status`（Genet `queueStatus` 小写）、`queue.phase`（原值）、`position`、`waiting_seconds`、`total_queued`、`block_reason`、`pod_group_name`、`conditions`、`observed_at` 与 `source`。
- `position` 只在 Genet 给出大于 0 的 `queuePosition` 时写入，否则为 `null`；`null` 不表示排第一，也不表示没有排队。平台等待卡按 `queue.status` 解读：`pending` 待入队、`queued` 排队中、`running` 运行中、`blocked` 阻塞、`completed` 队列完成；没有 `status` 时回退 `queue.phase` 原值（如 `Inqueue`/`Running`），其他取值不要自行推断。
- 旧 Genet 无该接口（404）、调用失败、响应里没有本任务项时，只保留全局水位，任务级字段省略、`position: null`，**绝不据此判部署失败**。队列是低频观测，`observed_at` 可能落后于实际；`queue.status=completed` 只表示队列阶段结束，不等于部署就绪，就绪仍看两根轴。
- `deploy-state.waited_seconds` 是从 Runner 开始到当前的已等待总时长；`queue.waiting_seconds` 只是 Genet 任务项的排队秒数，两者不要混用。
- **没有“排到队后才开始计时”的机制**：`AG_DEPLOY_TIMEOUT`（秒，缺省 259200＝72h）是部署总窗口，**排队时间也计入**（runner.yaml）。队列进入 `running`/`completed`、Pod 开始启动，都不会重置 `waited_seconds` 或窗口。
- 因此预算按「排队 + 镜像拉取 + 冷启动（runner.yaml 提到大模型约 20~35 分钟，以现场为准）+ 探针/加载余量」整体估算。runner.yaml 对短排队场景建议按冷启动设 3600~7200 秒；若排队可能很长，必须把排队等待加进同一个窗口，否则还在排队就超窗。
- 超窗未就绪会写 `failure{DEPLOY_BLOCKED, reason: timeout}` 并退出 1；平台 watchdog、Job deadline 与注入的 `AG_DEPLOY_TIMEOUT` 对 deploy 角色共用同一窗口（deploy 行的 `timeout_seconds` 86400 秒上限不适用）。需要余量时按平台的 env 注入方式调大这个总窗口。

## values 的硬约束与取舍

### service.role 与 HTTP 端口

- `service.role` 必须指向生成 API Service 的角色；缺失或指向错误时，即使 `genet_status=deployed`，`endpoint_status` 也会持续 `pending`。单引擎通常指向 `engine`；PD 分离由 `proxy` 角色生成服务，`service.role` 指向 `proxy`（proxy 使用 `launch: pdProxy`、`dependencies: [prefill, decode]`，且不要放进 `gang`）。
- 每个推理角色至少声明一个端口：优先写 `roles[].http.ports`（values-check 也识别同级 `ports`，但模板以 `http.ports` 为准）。direct 写一个，如 `[8000]`；localDP 一进程一端口写 N 个。Genet 的 hostNetwork/Webhook 会给 containerPort 补 hostPort：同节点多个 Pod/实例用同一端口会调度失败，必须错开端口并确认 `podsPerInstance` 与端口数匹配。
- `service:` 按模板给全 `role`、`type`（如 `ClusterIP`）、`port`（如 `80`）；不要只写 role 而漏掉 HTTP 端口。

### model_path

- **最终约定（优先级最高）**：在 values 顶层显式写 `model_path: /mnt/model/<模型目录>`（或实际挂载路径）。这是唯一纯结构化、不依赖启发式的来源，也供下游 tokenizer 使用。
- 不写时 Runner 依次降级：values-check 解析脚本体赋值与 serve 命令 → 行级启发式（`MODEL_PATH=`、`vllm serve` 首参）→ `/mnt/model` 下恰好一个子目录的挂载推断（多目录宁缺勿错）。变量名无关，但路径与脚本不一致时会解析错或解析不到。
- 解析不到时**不会导出空 `AG_MODEL_PATH`**；下游需要该值（如 aisbench 的 tokenizer）会受影响。任何 phase 都可在 `deploy-state.model_path` / `model_path_source` 查看结果与来源，排障时先确认它是预期路径。
- values-check 是受限 YAML 子集解析器：锚点/别名、标签、复杂键、制表符缩进等会输出 `ok=false` 并回退行级启发式；这不是部署失败，但不要依赖这类写法做模型路径推断。普通块映射/列表和 `|` 脚本块更稳。

### 资源与 /dev/shm 上限

- `roles[].resources` 不写会继承 `podDefaults` 的加速卡/资源；推理角色应显式写 `requests` 与 `limits`。compute 角色按名字判定（如 `engine` / `prefill` / `decode`），requests+limits 必须有加速卡，否则 Genet 会以 `compute role requires an accelerator` 拒绝。加速卡资源键与数量按资源池/机型填写（`huawei.com/Ascend910` 只是示例键）。
- 资源体检恒为 warn-only：任一 `limits.memory` 超过 `AG_DEPLOY_WARN_MEMORY_LIMIT`（缺省 200Gi；设 `0`/`off` 关闭告警）会 WARN；`/dev/shm` 的 emptyDir `sizeLimit` 超过 `limits.memory` 一半也会 WARN。告警不拦部署，只提示“上限远超单 NUMA 容量时，Guaranteed Pod 受保护，节点 global OOM 可能杀系统守护进程”的风险。
- `/dev/shm` 是内存型 emptyDir，占用容器内存，**不是 `limits.memory` 之外的免费额度**；调大 `sizeLimit` 不会增加节点内存。按真实模型/NPU 需求设，不要照抄示例数字；预检只提醒，硬拦要靠外部准入与真实容量约束。

### 队列、Pod 模板与探针

- `environment.queue` 必须是已存在的 Volcano 队列；队列不存在 Pod 会永久 Pending。`environment.nodeEnv` 单机可不写；跨机/PD 建议按机型模板显式写节点网络变量，别靠默认。
- NPU 必需项包括 `podTemplate.spec` 的 `privileged`、Ascend driver/firmware 与 `/etc/hccn.conf` 挂载、`schedulerName: volcano`、对应池污点的 toleration；请从同机型模板补齐。
- 默认三探针用 `exec: [/bin/bash, /etc/uc-stack/check-http.sh]`（内部用 curl）；镜像没有 curl 时换 `httpGet`，并显式写 `exec: null`。大模型冷启约 20~35 分钟：`startupProbe` 的 `failureThreshold × periodSeconds` 要够（如 240×10s），脚本里的 `VLLM_ENGINE_READY_TIMEOUT_S` 也要放大（如 36000），否则 Pod 会在加载期间被重启。

## 提交前检查清单

- [ ] 从部署 YAML 库或已跑通的同机型模板派生 values，只改模型、镜像、资源与挂载；确认 `package_type`（缺省 `stack`，PD 用 `pd`）与模板一致。
- [ ] `roles[].name` 唯一，并与 `service.role`、`gang`、`monitoring.roles`、依赖关系中的名字一致；PD 的 service.role 指向 proxy 且 proxy 不进 gang。
- [ ] 每个推理角色都有 `http.ports`；每进程一个端口，同节点不撞端口，`podsPerInstance` 与端口数匹配。
- [ ] 每个推理角色显式写 `requests`/`limits`，compute 角色有加速卡；CPU、内存、加速卡数与节点真实容量相符，不无脑复制大值。
- [ ] `/dev/shm` 的 `sizeLimit` 不超过 `limits.memory` 的一半；不把 shm 当额外内存。
- [ ] 顶层 `model_path` 已写，且实际权重挂载路径与脚本 `MODEL_PATH` / serve 首参一致；确认目标路径在容器内真实存在（以模板挂载为准）。
- [ ] `environment.queue` 已存在且可调度；nodeSelector、nodeEnv、池污点 toleration、NPU 安全上下文/驱动挂载齐全。
- [ ] 探针与冷启动预算匹配：镜像有 curl 或已改为 `httpGet` 且 `exec: null`；startupProbe 与脚本加载超时覆盖冷启动时间。
- [ ] values 非空且 ≤100KB；不含锚点/别名/标签/制表符等预检不支持形态（至少不要依赖它们）；不把密钥写进 values。
- [ ] Task secrets 已绑定 `GENET_API_KEY`；`AG_GENET_BASE_URL` 已提供；凭据不贴进日志/工单。密钥引用形态以平台为准（runner 声明支持 `k8sSecret/key` 或 `k8sSecret:key`）。
- [ ] 部署总窗口已评估：`AG_DEPLOY_TIMEOUT`（秒）≥ 排队 + 拉镜像 + 冷启动 + 余量；不期待排队结束后重新计时。
- [ ] 下游需要 `AG_MODEL_PATH` 时确认它能解析到；不把 warn-only 预检当作硬拦截。

## 最小 values 示例

以下只展示字段关系，`<...>` 全是占位符。NPU 必需的安全上下文、驱动/固件/hccn 挂载、探针等请从部署 YAML 库或同机型已跑通模板补齐；占位符替换前不可作为正式提交。

```yaml
package_type: stack
model_path: "/mnt/model/<model-dir>"
environment:
  queue: "<volcano-queue>"
  podTemplate:
    spec:
      hostNetwork: true
      schedulerName: volcano
      nodeSelector:
        kubernetes.io/hostname: "<node-name>"
      tolerations:
        - key: "<pool-taint-key>"
          operator: Equal
          value: "<pool-taint-value>"
          effect: NoSchedule
      # 还需按机型补齐：containers[].securityContext、Ascend 驱动/固件挂载、/etc/hccn.conf 等
  # 跨机/PD 还需 nodeEnv 的节点网络变量，按机型模板补齐
podDefaults:
  resources:
    requests:
      huawei.com/Ascend910: "<accelerator-count>"
      cpu: "<cpu>"
      memory: "<memory>"
    limits:
      huawei.com/Ascend910: "<accelerator-count>"
      cpu: "<cpu>"
      memory: "<memory>"
roles:
  - name: engine
    image: "<serving-image>"
    replicas: 1
    podsPerInstance: 1
    http:
      ports: [8000]
    resources:
      requests:
        huawei.com/Ascend910: "<accelerator-count>"
        cpu: "<cpu>"
        memory: "<memory>"
      limits:
        huawei.com/Ascend910: "<accelerator-count>"
        cpu: "<cpu>"
        memory: "<memory>"
    storage:
      - name: shm
        mountPath: /dev/shm
        emptyDir:
          medium: Memory
          sizeLimit: "<shm-limit>"
      # 另需把权重目录挂到 /mnt/model/<model-dir>（挂载类型按机型模板）
    script: /uc-stack/engine.sh
    files:
      /uc-stack/engine.sh: |
        #!/usr/bin/env bash
        set -euo pipefail
        MODEL_PATH="/mnt/model/<model-dir>"
        exec vllm serve "$MODEL_PATH" \
          --host 0.0.0.0 \
          --port "$PORT" \
          --served-model-name "<served-name>"
gang:
  - engine
service:
  role: engine
  type: ClusterIP
  port: 80
```

## 常见故障：先看哪里、再做什么

| 现象 | 先看哪里 | 怎么处理 |
|---|---|---|
| 长时间 `phase=queued` / 等待调度 | `queue.status`、`position`、`waiting_seconds`、`block_reason`、`conditions`，以及 `pods[].node` 是否为空 | 排队/调度问题先查队列与节点资源、Volcano 策略；`position: null` 只是未提供位次，不是异常。调度长期不动时修队列/资源或调整队列选择，不要把所有等待都当冷启动 |
| `genet_status=deployed`，但 `endpoint_status=pending` 很久 | `service.role`、各角色 `http.ports`、`pods[].ready`、`deploy-state.reason` | 先补/改 `service.role` 与端口；若 Pod 未 Ready，转去查 Pod。预检只 WARN，不能靠它拦住这类问题 |
| `endpoint_status=blocked` | `failure` 的 code/reason/reason_code/message/next_action | 终态，Runner 归为 `DEPLOY_BLOCKED`（endpoint_blocked）；按 next_action 查端点/Service/values，不要盲等 |
| release 状态为 `failed` / `superseded` / `uninstalling` / `uninstalled` | `failure`、`genet_status`、`logs/deploy.log`、`raw/` | Runner 归为 `DEPLOY_BLOCKED`（release_failed 等）；读 `failure.message` 和 next_action 修复 values 后重新提交 |
| `pods[].restarts` 持续上涨、`ready=false`，端点 pending | 用活集群 Pod describe/logs/events 看容器 waiting reason、上次退出原因、OOMKilled；不要只看 `pods[].phase`（它只是 Pod phase 原值，可能仍显示 Running） | 常见去向：脚本/命令错误、镜像拉取失败、缺 NPU 安全上下文/驱动挂载、探针过紧、内存不足。CrashLoopBackOff 本身通常不会让 `deploy-state` 立刻失败，可能拖到超窗或等 Genet release 终态收口；找到原因后改 values |
| Pod 已调度但一直 Pending/不 Ready | 活集群 Pod 快照、镜像与存储挂载事件、探针状态 | 区分拉镜像、挂载、容器启动与模型加载；不要把所有“未 Ready”都当加载慢 |
| 认证失败或资源策略拒绝 | `failure.code` / `reason_code` / `message` / `next_action` | 401 或明确指向凭据的 403 → `genet_auth_failed`（退出 2，检查 Task secret 与 API Key）；非鉴权 403（配额、节点、资源池策略等）→ `DEPLOY_FAILED/genet_rejected`（退出 1，读保留的 Genet 原文并查队列/节点/资源池），不要一律改 API Key |
| 部署总窗口超时 | `waited_seconds`、`queue`、最后阶段日志 | `DEPLOY_BLOCKED(reason=timeout)`；区分卡在排队、启动还是冷启动。排队/资源问题先修队列；确认冷启动需要更久时再调大 `AG_DEPLOY_TIMEOUT` |
| 下游拿不到 `AG_MODEL_PATH` | `deploy-state.model_path`、`model_path_source`、values 的 `model_path` 与脚本体 | 顶层显式写 `model_path`，并保证与 serve 实际加载路径一致；必要时检查 `/mnt/model` 挂载 |
| values 预检 WARN / `ok=false` | 诊断日志与 `values-check` 的预检结果 | 不是部署失败；把锚点/别名、标签、复杂键、制表符改成普通 YAML 子集更稳，不要依赖回退启发式 |
| 提交即退出 2（参数/输入错误） | 错误消息、values 是否为空或只有注释、是否超过 100KB、必需环境变量/凭据 | 修正输入或 secret 绑定；这类错误不会发起部署请求 |

## 验收与结果有效性

- 成功的完整证据是：Runner 退出 0，`deploy-state.phase=ready`、`genet_status=deployed`、`endpoint_status=ready`；`exports.env` 含 `AG_SERVED_URL`、`AG_SERVED_MODEL_NAME`、`AG_DEPLOY_REF`，以及解析到时才有的 `AG_MODEL_PATH`。
- 核对 `deploy-state.model_path` / `model_path_source` 是否就是你期望的权重路径；若下游（例如 aisbench）需要 tokenizer，`AG_MODEL_PATH` 缺失或路径不对会继续造成失败。
- `ready` 只证明地址可解析；再用 `endpoint-probe` / 预检或一次真实请求确认服务可用。`on_failure: abort_task` 意味着部署未就绪时后续测试不会开始。
- `deploy-state.json` 在任何 phase 都可读；用户向进度在 `$AG_OUTPUT_DIR/logs/deploy.log`，原始响应和诊断在 `$AG_OUTPUT_DIR/raw/`。失败时先读 `failure.code / reason / reason_code / message / next_action`，再看日志，不要把「还在排队」误报成部署失败。
- 成功后平台会自动追加 `genet-clean`，不要另建重复清理步骤；失败任务如果已经创建了资源，按平台清理流程处理。

## 排障检查清单

- [ ] 先读 `deploy-state.json` 的 `failure` 与 `phase`，再看 `logs/deploy.log` 最后一段，最后才翻 `raw/` 原始响应。
- [ ] 对照两根轴：release 未 `deployed` 看 Genet 状态与事件；已 `deployed` 而 endpoint `pending` 先查 `service.role` 与 HTTP 端口。
- [ ] 看 `queue.status`、`position`、`block_reason`、`conditions`、`waited_seconds` 与 `queue.waiting_seconds`，区分排队、调度和加载；`position: null` 不是故障。
- [ ] 看 `pods[].ready / restarts / phase` 的连续变化；重启上涨或长期未就绪时进活集群查 Pod describe/logs/events，定位 CrashLoopBackOff、镜像、挂载、探针与 OOM。
- [ ] 核对权重挂载、顶层 `model_path`、脚本实际加载路径与 `deploy-state.model_path` 一致，并确认下游需要的 `AG_MODEL_PATH` 有导出。
- [ ] 分清可重试与不可重试：Genet 5xx/连接类在窗口内由 Runner 自动轮询；`genet_rejected`、认证、参数或 values 问题不要靠盲重试。

## 维护提示

本 Skill 按 `genet-deploy@1.0.22` 编写。Runner 的 `runner.yaml` 内容（包括注释）改动会改变内容哈希，发布时必须同步抬高 `version` 与镜像 tag；新版发布后请复核本文的字段、默认值、失败归类与示例。Skill 是建议性知识，不是新的拦截点；发现必须强制的规则，应上移到 `runner.yaml`、提交校验或后端逻辑并补回归测试。

## 随附脚本

`scripts/check-placeholders.sh` 扫描 values 文件里残留的 `<...>` 占位符：

```bash
bash scripts/check-placeholders.sh values.yaml
```

退出码 0 = 未发现占位符；1 = 仍有 `<...>` 需要按当前机型替换；2 = 用法错误或文件不存在。脚本只做占位符提示，不替代 Runner 的 values 预检，也不要把它当作部署成功判据。

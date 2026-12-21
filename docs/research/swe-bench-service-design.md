# SWE-bench 独立执行服务设计（swe-bench-service）

> 设计日期：2026-12-21  
> 状态：**PoC 已实现并通过合成实例的 kind 端到端验证**；尚未接入 Argus 生产部署/真实 SWE-bench gold（见 §9）。  
> 关系：本文修订 [`swe-bench-runner-feasibility.md`](swe-bench-runner-feasibility.md) 的推荐方案。初版建议的“在 Argus 内新增 batch executor”由本文的**独立服务 + 薄 Runner**方案取代；初版里的 SWE-bench 事实、本地探针、安全约束与监控分层继续有效。
>
> 核心思路：像 `genet-deploy` 调 Genet 一样，让一个内置 Runner 调 `swe-bench-service`；**K8s API 只由独立服务使用**，Runner 与实例 Pod 都不持有 K8s 权限。

## 0. 结论

**推荐做成两个组件，而不是改 Argus Executor：**

| 组件 | 角色 | 谁持有 K8s 权限 | 形态 |
|---|---|---|---|
| `swe-bench-service` | 独立的评测执行服务：接收评测请求、按实例创建 Job/Pod、采集日志与判分、清理资源、暴露监控 | **只有它**，且仅限 `argus-swe` namespace 的有限 verbs | 独立 Deployment + Service + ServiceAccount；独立发布/升级，不放 Argus chart 的控制面进程里 |
| `swe-bench-eval` | Argus 的**内置薄 Runner**：读输入、调服务、等待、把汇总写回 `$AG_OUTPUT_DIR` | 无 | 固定镜像的一个普通 test Runner，和 `genet-deploy` 调 Genet 完全同型 |

这样做的收益：

- **Argus 核心不用改**：不需要新状态机、新表、新 Executor，也不要给 Runner 发 ServiceAccount / kubeconfig；现有 Runner 契约（输入文件 + env + 共享产物挂载 + `result.json`）就够。
- **权限归位**：实例镜像来自数据集、评测代码是模型补丁，属于不可信执行物；它们拿不到 K8s token。唯一有权创建 Pod 的是受控的 `swe-bench-service`。
- **执行面独立演进**：镜像映射、并发、实例重试、清理 GC、数据集/判分器版本都由服务负责，不污染 Argus 的任务编排。
- **与现有运维模式一致**：`genet-deploy`/`genet-clean` 已经把“调用独立后端 + 轮询状态 + 落档结果”走通；本服务沿用同一套内网服务、Bearer 凭据、轮询/超时/终态归档习惯。

代价要正视：多了一个**真正有集群写权限**的服务要开发、部署、认证、监控；Runner 到服务多一跳网络；服务需要自己的状态存储与幂等/清理逻辑。这是比“在 Argus 里加一个批量执行器”更清晰的边界，但不是零成本。

## 1. 组件与调用关系

```text
                    Argus Task（一个内置 test Runner）
 Argus API/controller ──创建普通 Job──► swe-bench-eval Runner Pod（固定镜像，无 SA token）
                                              │
                                              │ HTTPS/HTTP + SWE_SERVICE_TOKEN
                                              ▼
                                     swe-bench-service（独立 Deployment/Service）
                                       ├─ API / 请求校验 / 幂等
                                       ├─ 队列与并发控制
                                       ├─ 数据集/判分器（pinned SWE-bench harness）
                                       ├─ K8s API（唯一持有者）
                                       ├─ 结果与日志归档
                                       └─ /metrics（Prometheus 文本）
                                              │  create/get/list/watch/delete（仅 argus-swe ns）
                                              ▼
                              每实例一个 Job（内部一个 Pod，不同实例镜像）
                              标签：evaluation / instance-hash / try
                              不挂 SA token，默认拒绝出站；入口由共享卷注入
```

### 1.1 `genet-deploy` 映射

| 关注点 | genet 路径 | SWE-bench 路径 |
|---|---|---|
| 后端 | 外部 `genet-backend` | 独立 `swe-bench-service` |
| Argus 内置 Runner | `genet-deploy` | `swe-bench-eval`（role: test） |
| 服务地址 | `AG_GENET_BASE_URL` | `AG_SWE_BENCH_SERVICE_URL`（名称可定） |
| 凭据 | Task secret `GENET_API_KEY` | Task secret `SWE_BENCH_SERVICE_TOKEN`（或平台默认绑定） |
| 后端交互 | HTTP：受理 → 轮询 → ready | HTTP：提交评测 → 轮询进度 → 拉结果/失败分类 |
| 状态落档 | `deploy-state.json` + `exports.env` | `result.json` + `raw/results.json` + `raw/instances.jsonl` |
| 清理 | `genet-clean` 配对 Runner 调 DELETE | **服务自己管理实例 Pod**；Runner 取消时 `DELETE /v1/evaluations/{id}` 传播；服务另有 GC/超时兜底，不需要单独的 clean Runner |
| 为什么不让 Runner 直连 K8s | genet-deploy 不直连集群 | 同理：Runner 只调服务，K8s 权限在服务 |

**Runner 仍是 `role: test`**：它正常执行一个评测步骤并产出测试结果；`deploy`/`clean` 的内置角色和 Genet 语义保持不变。CLI/API 仍看到“一个 runner 的一条执行记录和一个结果”，不需要把 500 个实例暴露成 500 个 runner。

### 1.2 薄 Runner 契约（建议）

- `name: swe-bench-eval`、`role: test`、`on_failure: continue`（或按产品策略定，但测试失败不是 runner 失败）、`input_format: jsonl`、`input_cardinality: single`。
- 固定镜像 `ghcr.io/ucm-system/argus-runner-swe-bench-eval:<version>`；只需要 HTTP 客户端、JSON/CSV 处理，不装 SWE-bench 重依赖（判分在服务里）。
- 输入 JSONL 一行（示例）：

```json
{"dataset":"SWE-bench_Verified","dataset_revision":"78f471bf655a3137b2e8a75af1501690ec009ec3","predictions_path":"/mnt/private/swe-bench/predictions/run-001.jsonl","instance_ids":[],"max_parallel":4,"timeout_seconds":1800}
```

- `predictions_path` 是 Runner 通过共享挂载可见的 JSONL；`predictions_file` 含 `instance_id`、`model_name_or_path`、`model_patch`。**不把大预测文件塞进服务请求 URL/环境变量**；Runner 读取后按服务 API 批量提交。数据集与判分器由服务持有，Runner 只传 revision 和实例 id，服务按 pinned 数据集校验并执行。
- 输出：`result.json`（schema 2.0；`metrics` 放 resolved/completed/infra_failure 比例、时延分位数等）；`raw/results.json`（官方聚合格式）、`raw/instances.jsonl`（每实例状态/失败原因/耗时/日志引用）、`raw/logs/...`、`result.csv` 可选。
- 退出码：0 = 评测流程完成（即使所有补丁都 unresolved）；1 = 服务不可用/评测流程失败；2 = 输入/参数/凭据错误。对服务瞬断做有限重试；收到 SIGTERM/SIGINT 时调 DELETE 后退出（与 genet-deploy 的 SIGTERM 落档类似）。
- 依赖平台注入服务地址与 token（声明在 `runner.yaml.env`，token `secret: true`）；不读取任何 K8s API 凭据。

## 2. 服务 API（v1 草案）

仅集群内 `ClusterIP` 暴露，不配置 Ingress；所有请求要求 `Authorization: Bearer <service-token>`（或后续 mTLS）。服务是受信任边界，**必须校验请求，不接受用户提供的原始 PodSpec**。

| 方法与路径 | 作用 | 要点 |
|---|---|---|
| `POST /v1/evaluations` | 创建评测 | header `Idempotency-Key` + body 的 `evaluation_id` 双键；同一键同 payload 幂等返回已有；不同 payload 409；校验 dataset revision、instance 集合、predictions 结构、补丁/请求大小、`max_parallel`、`timeout_seconds` 上界 |
| `GET /v1/evaluations/{id}` | 查状态和计数 | `phase ∈ queued|running|succeeded|failed|canceled`（终态定义按服务自身实现），返回 total/pending/running/resolved/unresolved/infra_failure/timeout/error 等计数，不返回大日志 |
| `GET /v1/evaluations/{id}/instances` | 分页查实例摘要 | 每项 `instance_id`、`outcome`、`failure_reason`、`attempt`、`duration_ms`、`pod_name`、`report_ref`、`log_ref` |
| `GET /v1/evaluations/{id}/report` | 取官方格式汇总 | 聚合 `resolved_instances`/`unresolved_instances`/`infra_failure_instances`/`ambiguous_failure_instances`/`empty_patch_instances`/`error_instances` + 各 id |
| `GET /v1/evaluations/{id}/instances/{instance_id}/logs` | 取实例原始日志/报告 | 文本/流式；由服务从归档读，不直接代理 pod 未收口日志 |
| `DELETE /v1/evaluations/{id}` | 取消并清理 | 幂等；停止派发、删除其下所有 Job（必要时 foreground 删 Pod），保留归档目录到保留期；重复 DELETE 返回相同取消态 |
| `GET /healthz`、`/readyz`、`/metrics` | 运维 | `/metrics` Prometheus 文本；不要求用户鉴权但仅集群内可抓取 |

`POST` 请求示意（Runner 读 predictions 后发送；下面是缩略结构，实际补丁按批次分片/大小上限处理）：

```json
{
  "evaluation_id": "t-20261221-abcd-1-1",
  "dataset": {"name": "SWE-bench_Verified", "revision": "78f471bf655a3137b2e8a75af1501690ec009ec3", "split": "test"},
  "predictions": [
    {"instance_id": "astropy__astropy-12907", "model_name_or_path": "my-model", "model_patch": "diff --git ..."}
  ],
  "max_parallel": 4,
  "timeout_seconds": 1800
}
```

服务端固定/白名单化：数据集（服务已装载的 revision）、镜像仓映射（如 `swebench/... → harbor.internal/swebench/...`）、实例 Pod 模板、节点池/toleration/RuntimeClass、资源 limits 与 timeout 上界均由部署配置决定，请求只能选允许值。不得接受任意的容器 command、挂载、镜像或 serviceAccount。

## 3. 服务内部与执行语义

### 3.1 状态、幂等与重试

- 服务需要自己的持久状态（推荐 PostgreSQL；PoC 可用 SQLite/持久卷，但生产不接受仅内存）：`evaluations`、`evaluation_instances`，唯一键 `(evaluation_id, instance_id, try)`；与 K8s 对象通过 label/annotation 关联。
- 创建幂等键：`evaluation_id = task_id:attempt_no:runner_seq`（或由 Runner 生成并由平台保证唯一）；服务收到重试请求时查已有状态并继续/返回，而不是重复建 Pod。
- **实例级重试**只针对基础设施失败（Pod Evicted/NodeLost、镜像拉取失败、调度超时、服务侧启动失败）；`patch_apply_failed`、测试失败、空补丁是模型/评测结果，不自动重试。默认最多 1–2 次，每次新建 Pod/Job，旧日志保留并以 `try` 区分。
- 服务重启后：从 DB 列出非终态评测，与 K8s Job 状态对账；已终态的 Job 只做结果归档/清理；终态以已落盘结果为准（幂等 CAS），不允许把已完成实例重跑覆盖。孤儿 Job（DB 无记录或已终态超过宽限）按 label 清理。
- 取消：Runner DELETE → 服务终态标记 → 删除该评测 Job（background/foreground，与 Argus 取消语义一致，最晚 grace 后删除 Pod）→ 保留归档；服务自身被杀死时由独立 GC 周期兜底孤儿 Pod，不能依赖 Runner 的 trap 才清理。

### 3.2 每实例 Pod（不依赖 `pods/exec`）

```yaml
# 概念模板；实际由服务渲染，Job/Pod 在 argus-swe namespace
apiVersion: batch/v1
kind: Job
metadata:
  name: sweb-<evalhash8>-<instancehash8>
  labels:
    app.kubernetes.io/managed-by: swe-bench-service
    swebench.io/evaluation: <evalhash>
    swebench.io/instance-hash: <instancehash8>
    swebench.io/try: "1"
spec:
  backoffLimit: 0
  completions: 1
  parallelism: 1
  activeDeadlineSeconds: 1860          # timeout(1800) + 60s 收尾缓冲
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      enableServiceLinks: false
      # securityContext 按专用策略配置：SWE 实例镜像通常需要 root + 可写 /testbed
      containers:
        - name: evaluator
          image: harbor.internal/swebench/sweb.eval.x86_64.<...>@sha256:<digest>
          command: ["/bin/bash", "/swe/entry.sh"]   # 覆盖镜像 entrypoint，直接执行
          workingDir: /testbed
          volumeMounts:
            - { name: bundle, mountPath: /swe, readOnly: true }
            - { name: work, mountPath: /tmp }
            # 需要时由模板为 /testbed 提供可写层或允许可写根
      volumes:
        - name: bundle
          persistentVolumeClaim: { claimName: swe-artifacts, readOnly: true } # subPath: <evaluation>/<instance>/bundle
        - name: work
          emptyDir: { sizeLimit: 20Gi }      # 按画像调；不是照搬上游宿主机建议
```

执行步骤：

1. 服务按 pinned 数据集 + 实例 id 用官方 `make_test_spec`（或当前 v5 数据集自带的 `eval_script`）生成脚本；把 `entry.sh`、`eval.sh`、`patch.diff` 写入服务可写的 RWX 产物卷 `bundles/<evaluation>/<instance>/`。
2. 创建实例 Job；主容器直接从只读 bundle 运行 `/bin/bash /swe/entry.sh`，不通过 `kubectl exec`/`pods/exec`。`entry.sh` 复用上游的补丁应用尝试序列（`git apply --verbose`、`--3way`、`--reject`、`patch` 等）与清理，再执行上游 `eval.sh`；输出写 stdout/文件。
3. 服务通过 `pods/log` 读取 stdout（或读取共享卷里的原始输出），拿到退出原因；Pod 终态后取日志、调用 pinned 上游 `get_eval_report` / log parser 判分，写 `report.json` 与 `raw/logs`。
4. 结果落盘后删除 Job/Pod（或按保留窗口延后删除）；`pods/log` 只在删除前读取。**不把判分逻辑放进主容器**：主容器内的模型补丁代码不可信，不能让被测代码自己决定 resolved。

补充：

- **Bundle 载体**：生产优先服务与实例共享的 RWX 卷（Argus 已有 NFS 经验）；**当前 PoC 实现使用每实例 ConfigMap**（entry.sh/eval.sh/patch.diff，≤900000 字节，1MiB 上限内），不适合作为大数据集终态方案。对象存储 + initContainer 下载也可以，但要保证实例 Pod 不获得通用 token。
- **上游脚本有联网动作**：新版 Verified 的 `eval_script` 可能在开始执行 `python -m pip install -e .[test] --verbose`（如 `astropy__astropy-12907`）。因此“默认 egress deny”必须先验证；可选方案是镜像内预装/预热，或只放行内网 PyPI 代理，绝不能默认放全网。
- **当前上游 main** 在创建容器时加 `cap_add=["SYS_ADMIN"]`（浏览器沙箱类测试），且以 root 运行。若 Verified 的 Python 任务不需要该能力，在服务模板里不授予；若某些 repo 确实需要，必须作为显式白名单/专用 RuntimeClass 策略处理，不能默默给所有 Pod 加特权。专用 namespace/节点池、默认拒绝网络、无 Secret、无 hostPath/hostNetwork/privileged 是底线；gVisor/Kata 等隔离作为增强项在目标环境验证。
- 服务在实例完成/超时/蓄意取消后都要回收 Pod；不要给实例 Pod 设置 `ttlSecondsAfterFinished` 后就假设服务已拿到日志——由服务终态落盘后再删，或保留归档。

### 3.3 镜像映射与数据集装载（代理镜像站的正确用法）

**代理镜像站解决可达性，但不等于生产质量承诺；运行时统一走内网仓。**

- 公开数据集：`HF_ENDPOINT=https://hf-mirror.com` 可用。2026-12-21 通过该站取得 `SWE-bench/SWE-bench_Verified` 新 revision `78f471bf655a3137b2e8a75af1501690ec009ec3` 的 parquet（500 行、6,304,616 字节、sha256 `030cfd7f2a704c4c0226e7f104c725a3b41230b1d3517f9c915ad7ea5be3fa25`）。旧 `princeton-nlp/SWE-bench_Verified` revision `c104f840cc67f8b6eec6f759ebc8b2693d585d4a` 是旧 schema（无 `image`、`eval_script`、`log_parser`），与当前 v5 harness 不兼容；**固定 revision 时不要混用别名**。服务构建/初始化时一次性下载并按 sha256 校验，之后运行时离线读取（没网也能启动）。
- 实例镜像：`docker.1ms.run` 可通过 registry v2 auth 取 manifest。通过它只读扫描了 500 个 Verified 实例中的 488 个（12 个 sympy 镜像被 429 限流）；匿名用户实际拉取一个 1.13GB 镜像时也被 429。`docker.m.daocloud.io` 的公共镜像白名单不包含 `swebench`。所以：**PoC 可以用可用镜像站导入；生产应导入内网 Harbor/镜像仓，限制匿名限流影响。**
- 服务配置 `image_registry_map`（逻辑名 → 内网仓地址）与 `image_pull_policy: IfNotPresent`；Pod 的 image 用解析后的内网引用并固定 digest（dataset revision + digest 双钉）。`imagePullSecrets` 通过服务所在 namespace 的 ServiceAccount/kubelet 拉取，不注入实例容器环境变量。
- 实测镜像体量（见 §4）说明全量 cache 的存储规划不能按“每个镜像几百 MB”拍脑袋：500 个镜像压缩层合计约 621GiB（按 488 个外推），实际解压后更大，必须依赖共享层/镜像仓缓存 + 节点本地预热策略。

## 4. 本次镜像站实测（2026-12-21）

| 项 | 结果 |
|---|---|
| HF 镜像站 | 可访问元数据与 parquet；用 `hf-mirror.com` 下载新 Verified 数据集 500 行成功（sha256 见 §3.3）；`hf-mirror.com` 偶发 429，因此生产应一次下载缓存而不是运行时反复拉 |
| 数据集内容 | 500 个唯一 `instance_id`、500 个唯一镜像引用、12 个 repo；`difficulty`: 194 个 `<15 min fix`、261 个 `15 min - 1 hour`、42 个 `1-4 hours`、3 个 `>4 hours` |
| Docker 镜像站 manifest | `docker.1ms.run` 对 500 个镜像逐个取 manifest：488 成功、12 个 `429 Too Many Requests`（都为 sympy）；全部为 x86_64 manifest |
| 镜像压缩大小（488 个） | 最小 **0.96GB**（`psf__requests-1724` 约 955.8MB）、中位 **1.16GB**、p90 **1.93GB**、最大 **3.17GB**；合计 **606.3GiB**，按均值外推 500 个约 **621GiB** |
| 实际拉取 | 拉取 `astropy__astropy-12907`（manifest 约 1.13GB compressed）时镜像站返回 429；本轮未完成真实实例的 Docker/gold 评测，需换内网镜像源/认证代理或等限流恢复 |

这些数字是网络镜像站层的测量，不等于解压后节点磁盘占用（会更大），也可能因镜像站缓存/层复用而变化；只用于容量量级判断和 PoC 规划。运行前应在目标内网仓/节点上重新量。

## 5. RBAC 与网络策略

### 5.1 服务 ServiceAccount 的最小权限

服务部署在专用 namespace `argus-swe`。示例（namespace 名可按部署调整）：

```yaml
apiVersion: v1
kind: ServiceAccount
metadata: { name: swe-bench-service, namespace: argus-swe }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: swe-bench-workload-manager, namespace: argus-swe }
rules:
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["create", "get", "list", "watch", "delete"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list", "watch", "delete"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["get", "list", "watch"]
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["create", "get", "update", "delete"] # PoC 的 per-instance bundle；生产换 RWX PVC 后可去掉
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: swe-bench-workload-manager, namespace: argus-swe }
subjects:
  - kind: ServiceAccount
    name: swe-bench-service
    namespace: argus-swe
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: swe-bench-workload-manager
```

**不授予**：`secrets` 读/写、`pods/exec`/`attach`/`portforward`、`nodes`、RBAC、CRD、任意 namespace 的 Role/ClusterRole；不要绑 `cluster-admin`/`edit`。若服务只在同一 namespace 运行，用 Role/RoleBinding 就够，不用 ClusterRole。实例 Pod 的 ServiceAccount 挂载为 false，且它们根本不需要 ServiceAccount。

### 5.2 网络

- `swe-bench-service` 只暴露 `ClusterIP`；Ingress/NodePort 不暴露。入口 NetworkPolicy 仅允许 `argus` namespace 中 `swe-bench-eval` Runner Pod 到服务端口（按 label 选择，避免任意 Pod 调用高权限 API）。
- 实例 Pod 默认 ingress/egress 拒绝；仅必要时允许内网依赖源（PyPI 代理等），并按 repo/版本验证。镜像拉取由 kubelet 完成，不受 Pod egress 策略影响（镜像仓凭据在节点/kubelet 侧）。
- 服务需要到 kube-apiserver（6443）和 DNS 的出站；Metrics 抓取入站（Prometheus 到服务 `/metrics`）按 namespace/label 放行。
- 实例 Pod 和 Argus 控制面/数据库/其它 namespace 的网络隔离优先用 NetworkPolicy；更强的隔离用独立节点池、taint/toleration、RuntimeClass（gVisor/Kata），以及 worker namespace 的 PSA 自定义策略。**服务自身与实例 Pod 在同一 namespace 时**尤其要靠 RBAC + 无 token + NetworkPolicy + 独立节点池防止横向移动。
- API 认证：首版内网 Bearer token 放 Argus Secret/Task secret（与 Genet API Key 一致）；所有请求校验 token、请求大小、实例 id 合法性、并发/总数配额。服务 API 是特权入口，后续可改 mTLS。

## 6. 性能与质量监控（服务版）

数据源和指标口径沿用初版报告 §4；服务版新增/明确了归属：

- **服务自身 `/metrics`**：`swebench_evaluations_total{outcome}`、`swebench_instances_total{dataset,split,outcome,failure_reason}`、`swebench_instances_in_flight{phase}`、`swebench_queue_depth`、`swebench_instance_duration_seconds{phase}`、`swebench_pod_pending_reason_total{reason}`、`swebench_infra_retries_total{reason}`、`swebench_service_request_duration_seconds{endpoint,code}`、`swebench_reconcile_errors_total`。label 只用有界枚举，`instance_id` 放日志/结果明细，不进 Prometheus label。
- **K8s 资源**：沿用 kubelet/cAdvisor 指标（CPU usage/throttle、memory working set、OOMKilled、Evicted、container_fs_usage_bytes、网络） + kube-state-metrics（Pod phase、等待原因、重启、Job 完成），按 Pod 和 `kube_pod_labels` join 到 evaluation/instance-hash。metrics-server 不满足历史/生命周期查询；Argus 现有 `/metrics` 也不含 Pod 用量，且当前实现与 OpenAPI 已有漂移（初版报告 §2.4 已记录）。
- **判分质量**：服务返回的 `resolved/unresolved/infra_failure/ambiguous_failure/empty_patch/error/timeout` 计数；保留官方字段，infra failure 不混入模型分数静默删除；Runner 的 `result.json` 把 resolved_rate/completed_rate/infra_failure_rate、时延分位数、queue_wait 写入 `metrics[]`，`raw/instances.jsonl` 放逐实例明细。
- **看板与告警**：初版报告 §4.3 的 PromQL 可直接复用（把 namespace 改为 `argus-swe`）；服务还应有 API 错误率、DB 写失败、调度延迟、重试次数告警。metrics-server/监控栈不在 Argus chart 内，使用目标集群已有 Prometheus + kube-state-metrics + Grafana；PoC 可临时起一套，但不要合入为 Argus 组件。
- 服务是实现上的“后端”，因此其自身可用性也要监控：`/readyz`（DB/存储/缓存数据集）、`/metrics`、服务副本与 leader/租约（若多副本）；Runner 侧记录服务调用失败与重试次数。

## 7. 分期落地

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 服务 + 调用脚本（独立，不改 Argus）** | `swe-bench-service` 最小 API、Job 管理、bundle/log/grader、GC；先手工用 curl/调用脚本跑 `SWE-bench_Verified` 的 5–10 个实例（覆盖不同 repo），gold + 故意错误补丁；镜像导入内网仓；部署 namespace/RBAC/网络策略 | 逐实例 resolved/失败原因与上游同版本 harness（同 dataset revision、镜像 digest）一致；实例 Pod 无 SA token、无外网例外（或仅记录并验证必要的内网依赖）；取消/超时/删除 Pod 无残留；服务重启可对账；Prometheus 能查到每实例资源与结果 |
| **P1 接入 Argus 内置薄 Runner** | 新增 `runners/swe-bench-eval/`（role: test、input_cardinality: single）、runner 镜像、`AG_SWE_BENCH_SERVICE_URL` + secret 注入、chart 网络放行；不修改 server/Executor 状态机 | 提交一个 Task → 创建固定 Runner Job → 服务跑实例 Pod → `result.json` 可预览、原始结果可取；Runner Pod 无 K8s API/SA 权限；取消/超时传播到服务 |
| **P2 规模与可运维性** | 50→500 实例；内网镜像仓/缓存预热；实例级重试、重放、配额；Grafana 看板与告警；容量/成本与 p50/p95 | 全量 Verified 可重现（记录 dataset revision、predictions hash、harness commit、镜像 digest）；infra failure 有界且归因清楚；不占满共享集群 |
| **P3 生产化** | 服务高可用/多副本与选主、持久 DB 备份、版本升级、安全评审（RuntimeClass/节点池/PSA）、许可证与镜像仓 SLA | 故障注入通过；安全基线通过；运行手册与回滚演练完成 |

**仍需决定/验证的关键点**：

1. 内网镜像仓/代理是否可用、谁维护 `swebench` 镜像的导入与更新（公开镜像站匿名限流已实测，不能作为生产唯一来源）。
2. 服务是自建独立仓库还是暂放本仓 `tools/`；部署归谁维护（Helm chart/namespace/RBAC）；是否作为内置 Runner 的默认服务地址。
3. 实例 Pod 的安全例外：root/可写根/SYS_ADMIN 的边界、专用节点池或 RuntimeClass、允许的 egress（pip 代理）、配额大小。
4. SWE-bench 版本与 dataset revision（v5 当前 `SWE-bench/SWE-bench_Verified` revision `78f471...`；旧 alias 不复用）；是否仅支持 Verified 或还要 Lite/Multilingual。

## 8. 参考与证据

- 初版报告与探针：[`swe-bench-runner-feasibility.md`](swe-bench-runner-feasibility.md)。
- `genet-deploy` 调用外部 Genet 的契约/行为：[`design/impl/execution.md`](../../design/impl/execution.md) §9；[`runners/genet-deploy/runner.yaml`](../../runners/genet-deploy/runner.yaml)；[`runners/genet-deploy/README.md`](../../runners/genet-deploy/README.md)。
- SWE-bench 官方源码快照 `02e7a74ffd0b707aab73d203fe87bdc7c76afc8e`（v5.0.2）：[`run_evaluation.py`](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/run_evaluation.py)、[`harness.md`](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/docs/reference/harness.md)。
- 新 Verified 数据（镜像站访问，2026-12-21）：<https://hf-mirror.com/datasets/SWE-bench/SWE-bench_Verified>，revision `78f471bf655a3137b2e8a75af1501690ec009ec3`；旧数据：<https://hf-mirror.com/datasets/princeton-nlp/SWE-bench_Verified>，revision `c104f840cc67f8b6eec6f759ebc8b2693d585d4a`。
- Docker Hub 代理镜像站实测：`docker.1ms.run` 可获取 manifest，匿名拉取有 429；`docker.m.daocloud.io` 对 `swebench` 不在白名单。镜像大小统计基于 488 个成功 manifest 的压缩层求和（数据来源同上）。
- Argus 当前安全/执行基线：`server/internal/executor/render.go`、`design/views/06-physical-view.md`、`design/impl/execution.md`；当前 `/metrics` 漂移见初版报告 §2.4。

## 9. PoC 实现与验证记录（2026-12-21）

实现落点：

- 服务：[`tools/swe-bench-service/`](../../tools/swe-bench-service/README.md)（Python/FastAPI；SQLite 幂等状态；`swebench_service/core.py` 调度/重试/取消/GC；`k8s_executor.py` Kubernetes Job/ConfigMap 后端；`app.py` HTTP API；`deploy/` 最小 RBAC/Deployment/Service 清单；`Dockerfile` + `requirements.txt`）。
- Runner：[`runners/swe-bench-eval/`](../../runners/swe-bench-eval/README.md)（`runner.yaml`、`run.sh`、仅 stdlib 的 `run_swe_bench_eval.py`、Dockerfile、stub 服务测试）。

验证结果（实际执行，不是静态推断）：

1. **服务/API 单测**：15 项通过（幂等提交、空补丁、resolved/unresolved、infra/ambiguous 分类、OOM 重试、补丁失败不重试、超时、取消、孤儿 GC、Job/ConfigMap 渲染、镜像前缀、API 鉴权/错误码）。
2. **Runner 单测 + stub 集成 + smoke**：通过；`run.sh` 真实通过 stub 服务产出 `result.json`、raw 结果/日志与预期指标，参数错误退出 2。
3. **kind 真实链路**：`swe-bench-eval` Runner（host）→ FastAPI 服务 → K8s API → `argus-swe` namespace 中每实例 Job/Pod（合成 Verified-schema dataset 使用 3 个实例）→ ConfigMap bundle → 实例执行 → 服务调用固定上游 `get_eval_report` 判分。结果：gold 补丁 `resolved`，错误补丁 `unresolved`，空补丁 `empty_patch`；实例日志显示 `K8S_SA_TOKEN_PRESENT=no`；`DELETE` 取消 running 评测后 Job/Pod 清空。
4. **Harbor 前缀重写**：服务渲染的 Job 镜像由 `SWEBENCH_IMAGE_PREFIX=harbor.local/poc/` 把 `swebench/sweb.eval...:latest` 重写为 `harbor.local/poc/swebench/sweb.eval...:latest` 并由 kubelet 使用预导入镜像启动成功——前缀机制已验证（合成镜像，非真实 Harbor 网络）。
5. **RBAC**：在 kind 应用 `deploy/rbac.yaml` 后，`kubectl auth can-i --as=system:serviceaccount:argus-swe:swe-bench-service` 验证：可管理 `argus-swe` 的 jobs/pods/pods-log/configmaps；`get secrets`、`create pods/exec`、在 `argus` namespace 创建 Job 均为 `no`。
6. **数据集/镜像站**：通过 `hf-mirror.com` 读取新 Verified 数据（500 行，sha256 见 §3.3），并用真实 `DatasetRegistry` + `Grader.make_test_spec` 验证真实实例 `astropy__astropy-12907` 的 eval_script 生成可用；上游 parser 离线对拍 gold/错误补丁的合成日志得到 resolved True/False。真实 SWE-bench 实例镜像未完成端到端 gold：`docker.1ms.run` 匿名拉取被 429（本轮环境），需内网 Harbor/认证代理后重跑。
7. **本次未做**：服务本身未用 Dockerfile 在 kind 内以 Pod 方式部署（host 进程对 kind API 验证了功能；RBAC/清单做了 client dry-run 与 auth can-i 验证）；多副本/PostgreSQL/bundle PVC 版本留作生产化。
8. **离线镜像清单**：已从固定 Verified parquet 生成 500 个实例镜像的源/目标清单（[`tools/swe-bench-service/deploy/images/README.md`](../../tools/swe-bench-service/deploy/images/README.md)）；另列构建基础镜像 `python:3.11-slim-bookworm`、两个需本仓构建的交付镜像及可选 PoC 基础镜像。
9. **后续追加设计已实现**：Argus chart 已加入可选 `sweBenchService` 与 `sweBenchPerfProxy` 模板；透明流式性能代理已落地在 [`tools/swe-bench-perf-proxy/`](../../tools/swe-bench-perf-proxy/README.md)，记录 LLM API 的 TTFT/TPOT/ITL/E2E、usage 与本地 tokenizer 回退；rollout Runner [`runners/swe-bench-agent/`](../../runners/swe-bench-agent/README.md) 已用 mini-swe-agent + perf proxy 接入并通过本地 mock E2E。方案与口径见 [`swe-bench-llm-perf-proxy.md`](swe-bench-llm-perf-proxy.md)。

# 03 数据视图：表结构、约束与数据生命周期

> **覆盖：** PostgreSQL 表与列、约束、索引、JSON 列的形状、迁移、保留与容量、常用查询。
> **不覆盖：** 状态语义（[02](02-logical-view.md)）、API 形状（[07](07-api.md)）、文件产物布局（[06](06-physical-view.md) §3）。
> **唯一性：** 本文件是表结构的**唯一权威**；`impl/control-plane.md` C-2.3 是摘要，冲突以本文为准。
> **状态 token：** 一律小写（`pending`…），文档与 UI 展示大写（D-34 沿用）。
> **v2 术语（ARCHITECTURE §0.2 / D-66～D-68）：** Run→**Task**、Task（Run 内步骤）→**runner（实例）**、
> Tester→**Runner**、Attempt→**attempt（Task 级计数）**；runner 执行记录由 `(task_id, attempt_no, seq)` 定位。

---

## 1. 设计原则

| 原则 | 规则 |
|---|---|
| 状态落库 | 状态只在 `tasks` / `task_attempts` / `task_runners` 三张表；`state_events` 是事实流，不参与状态判定 |
| 单写者 | 只有 `Kernel.Apply`（02 §3.3）能改状态字段；其他模块只读 |
| 不可变 | `state_events` 只插入；`task_attempts` 终态后不再改；历史 attempt 的行与产物**不被重试覆盖**（§7.2） |
| 时间 | 全部 `timestamptz`（UTC）；展示层转换；不用本地时间排序 |
| JSONB 有边界 | 只用于**快照与不参与查询的扩展**（manifest、resolved、endpoint、deploy、error）；不把可查询字段塞进 JSONB |
| 不软删 | Task 物理删除只发生在保留期清理（级联）；Runner 用 `orphaned` 标记，永不删行（§5.6.1） |
| 大小写 | 状态、角色、错误码等枚举值小写/大写固定，不在不同表里混用 |
| ID | 业务可读且可排序：Task `t-YYYYMMDD-XXXX`；runner 执行记录无独立 ID，定位键 `(task_id, attempt_no, seq)`；Job `j-<8hex>` |

---

## 2. ER 图

```mermaid
erDiagram
    TASKS ||--o{ TASK_ATTEMPTS : executes
    TASKS ||--o{ TASK_RUNNERS : records
    TASKS ||--o{ STATE_EVENTS : emits
    TASKS ||--o{ ARTIFACTS : owns
    TASKS ||--o{ ENDPOINT_LEASES : holds
    CLUSTERS ||--o{ EXECUTION_PROFILES : provides
    EXECUTION_PROFILES ||--o{ TASK_RUNNERS : selected
    RUNNERS ||--o{ TASK_RUNNERS : snapshotted
    SECRET_REFS ||--o{ TASKS : referenced_by_manifest
```

---

## 3. 表设计

### 3.1 核心表列说明

> DDL 已给出约束；下表补"这一列给谁用、什么时候写、能不能变"，避免开发时把快照列当可更新列。

**`tasks`**（一次评测任务；v1 的 `runs` 表，D-66）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `id` | text | 否 | 创建 | `t-YYYYMMDD-XXXX`；对外唯一标识，不透明 |
| `name` | text | 否 | 创建 | 展示用，Task 内不重复；≤200 字符（D-58）；不得用于定位。用户未填时由平台写默认值（= `task_id`，D-78）；`manifest` 保持提交原文不回填 |
| `status` | text | 否 | 状态机 | 只经 `Kernel.Apply`；8 值枚举（§3.2）；终态不可逆。**没有** `deploying` / `testing` / `cleanup` / `completed_with_errors`（v2 取消平台阶段，§7.4） |
| `manifest` | jsonb | 否 | 创建 | 提交原文快照（嵌套 `task:`，§4.1）；之后**只读** |
| `resolved` | jsonb | 否 | 创建 | 冻结解析结果（precheck、注入的 runner 序、输入快照摘要，§4.2）；之后只读 |
| `endpoint` | jsonb | 是 | deploy exports 收割 / service 提交 | 公共参数投影来源；`key` 用于外接模式互斥（§4.3） |
| `deploy` | jsonb | 是 | 创建冻结 + deploy runner 运行期刷新 | 部署描述快照 + `deploy-state.json` 副本合成（§4.4）；`queue` 含全局水位与任务级队列状态，`queue.position` 仅在 Genet 提供真实位次时有值（旧后端/缺失为 null，D-46 旧裁决保留）；终态后只读 |
| `env` / `secret_env` | jsonb | 否 | 创建 | **Task 级**明文 / 引用（§12.4）；渲染时展开到该 Task 全部 runner |
| `submitted_by` | text | 否 | 创建 | 身份源 subject；审计用 |
| `submitted_at` | timestamptz | 否 | 创建 | 排序键（列表按它倒序） |
| `started_at` / `finished_at` | timestamptz | 是 | 状态机 | 只由 Task 状态推进填；不可手改 |
| `error` | jsonb | 是 | 终态/失败 | Failure 结构（§4.7）；终态后只读 |
| `retry_of` | text | 是 | P1 | 跨 Task 续跑来源（仅外接模式，§7.7） |
| `current_attempt` | int | 否 | 启动 attempt | 最新 attempt 序号；0 = 尚未开始；历史 attempt 不覆盖 |
| `cancel_requested` | boolean | 否 | 取消/超时 | 置位后由 executor 异步删当前 runner 的 Job |
| `last_event_seq` | bigint | 否 | 每次事件 | 原子自增；唯一事件序号来源 |
| `revision` | bigint | 否 | 每次写 | 可选乐观锁（`If-Match`） |

> v1 `runs.cleanup_policy` / `runs.kind` **已取消**：有部署必有 clean（service-clean runner finally 语义，D-70），
> 产物保留期由平台配置统一决定（D-33）；v2 中一切评测都是 Task，不存在"独立 Task 合成的占位 Run"。

**`task_runners`**（runner 执行记录；v1 的 `tasks` 表，D-68。无独立主键，`(task_id, attempt_no, seq)` 唯一定位）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `task_id` / `attempt_no` / `seq` | text / int / int | 否 | 创建（attempt 启动时按 resolved 全量生成） | 主键三元组；`seq` 从 1 递增（含注入的 service-deploy / precheck / service-clean） |
| `name` | text | 否 | 创建 | Task 内唯一（用户 `runners[].name`，未填时按注册表 Runner 名派生默认行名——重名追加序号、避开注入行保留名，D-78；注入的为 `service-deploy` / `precheck` / `service-clean`；clean 重放追加的行为 `service-clean-replay`，同一 attempt 重复重放为 `service-clean-replay-2`、`-3`…，§9.3）；报告/UI 展示用 |
| `runner_name` / `runner_version` | text | 否 | 创建 | **冻结快照**（`name@version`）；注册表变化不影响它（§5.7） |
| `role` | text | 否 | 创建 | `test` / `pre_check` / `deploy` / `clean`（deploy/clean 仅内置） |
| `image_ref` | text | 否 | 创建 | 冻结的镜像引用（原样来自 runner.yaml，平台不解析 tag/digest，§5.6） |
| `image_digest` | text | 是 | Pod Running / 终态 | K8s `imageID` 解析出的实际 digest；缺失记 unknown；"同 tag 是否换了代码"的唯一证据（§5.7、D-36） |
| `profile` | text | 否 | 创建 | 引用 Execution Profile；之后只读 |
| `input_ref` | text | 否 | 创建 | 输入落档引用（`input/<runner>/`，**每 runner 一个子目录**、互不可见，E-Q8/§6.8；只读挂载源）；输入原文随 Task 落盘，可审计可复现（§5.3）。`<runner>` 是可读执行名 + 防碰撞短哈希，不是 seq |
| `on_failure` | text | 否 | 创建 | 取 Runner 声明与 Manifest 的**更严者**（§7.3）；之后只读 |
| `timeout_seconds` | int | 否 | 创建 | 平台默认 + Manifest `runners[].timeout_seconds` 覆盖；执行期只读（§6.6） |
| `status` | text | 否 | 状态机 | 8 值枚举（§3.2）；**没有重试回路**（FAILED 是终态，§7.8） |
| `status_reason` | text | 是 | 状态机 | 仅 `skipped` 必填（`upstream_abort` / `canceled` / `manual_skip`，D-06 / D-84） |
| `waiting_reason` | text | 是 | 调度 | 仅展示；`queued` 必带，5 值枚举（§6.9、C-4.7：`slot_waiting` / `global_limit` / `queue_full` / `insufficient_resources` / `gang_pending`） |
| `endpoint_key` | text | 是 | exports 收割 / service 提交回填 | 外接模式互斥键；部署模式在 deploy exports 收割后回填（§4.3） |
| `endpoint_exclusive` | boolean | 否 | 创建 | 来自 Runner 声明；**仅外接模式有效**（§6.7） |
| `exit_code` | int | 是 | 执行结束 | 只补物理事实，不改状态 |
| `error_code` | text | 是 | 失败 | 附录 D 枚举（`RUNNER_TIMEOUT` / `RUNNER_NONZERO_EXIT` / `EXPORT_INVALID` / `RESULT_MISSING`（三选一产物全缺，D-74）…） |
| `error` | jsonb | 是 | 失败 | Failure 结构（§4.7）；含 `retryable` 与 `detail` |
| `exports_ref` | text | 是 | 收割成功 | 该 runner 收割落档引用（`exports/<runner>.exports.env`，§5.12）；失败/SKIPPED 不收割，保持 NULL |
| `result_ref` | text | 是 | 执行结束 | 相对 Task 目录的引用（`runners/<runner>/result.json`）；test/pre_check 角色**产出 `result.json` 时**指向之——产物三选一（`result.json`/`result.html`/`result.csv` 至少其一，D-74），仅产出 html/csv 时本列为 NULL（产物走 `artifacts` 索引）；其余角色 NULL；只写真实存在的产物（不造死链） |
| `log_ref` | text | 是 | 执行结束 | `runners/<runner>/logs/stdout.log` |
| `job_id` / `job_namespace` | text | 否 / 是 | 启动 | 内部幂等键（幂等键 = `(task_id, attempt_no, seq)` 的派生，附录 B）；`job_id` 唯一 |
| `phase` | text | 是 | 执行结束 | 附录 B Executor `phase` 原值；只补不改状态 |
| `executor_ref` | jsonb | 是 | 启动 | `{cluster, namespace, job}`，用于查 K8s（§4.8） |
| `started_at` / `finished_at` | timestamptz | 是 | 执行层 | 超时判定与耗时统计来源 |
| `created_at` / `updated_at` | timestamptz | 否 | 创建/每次写 | 行级时间戳 |

> v1 的 `args_raw` / `args_argv` / `injected_argv` / `retry_policy` / `available_at` / `reused_from_task_id` 已取消：
> 业务输入走输入文件（`input_ref`，argv 恒空，D-66）；runner 级重试取消（D-69）；
> `env` / `secret_env` 上移为 Task 级；跨 Task 复用是 P1（`tasks.retry_of` + 复用校验，§7.7）。

#### 4.4.1 Task 目录里的日志与拓扑（D-59 沿用，载体变更）

```
<storage-root>/<task_id>/
  input/<runner>/params.jsonl|yaml                      # 每 runner 一个子目录、互不可见（E-Q8；只读挂载源）
  runners/<runner>/result.json|html|csv                 # 用户结果就在 Runner 目录顶层
  runners/<runner>/logs/stdout.log                      # runner 容器日志（含重启前 previous 段）
  runners/<deploy_runner>/logs/<pod>.log                # Deploy 每个 Pod 一份（多容器：<pod>.<container>.log）
  exports/<runner>.exports.env                          # 平台收割落档
  deploy-state.json                                     # 部署状态副本（service-deploy 周期改写，平台归档）
```

- `<runner>` = 可读执行名 + 防碰撞短哈希；`seq` 仅用于内部 API 定位，不再作为用户目录。旧 `attempts/<n>/...` 只读兼容，新 Task 不再生成。
- runner 容器重启：把 `previous=true` 的日志补写到同一文件，并写 `--- [container restarted #N at <RFC3339>, previous exit: <reason>] ---` 标记；
- Deploy 的 Pod 消失写 `--- [pod terminated at <RFC3339>] ---`；流中断写 `--- [log gap: <from> – <to>, <reason>] ---`（**宁可标缺口也不伪造连续**，`execution.md §7.2`）；单文件超 200MB 滚到 `<pod>.1.log`；
- Pod 拓扑快照（名称、角色、节点、重启次数）由 service-deploy runner **周期写入 `deploy-state.json` 的 `pods` 字段**（§9.1/§9.2，取代 v1 的 `deploy/pods.json`），平台归档；日志分段覆盖区间由平台 collector 登记进 `artifacts` 索引（`kind='log'`）；
- 采集器另按 deploy runner 的日志目录写 `logs/pods.json`（最新 `ready` / `restarts` / `containers` / `segments` / `started_at` / `last_seen_at`）；`/deploy` 返回时合并其 Pod 事实（同名覆盖旧计数并按名字追加新发现 Pod），`/deploy/logs` 的 `gaps[]` 由日志重启/断流/采集中断标记与 `segments` 推导（不伪造正常结束缺口）；
- `/tasks/{id}/deploy/logs`、`/artifacts`、`/bundle` 三个读取口都**优先读盘**；盘上缺失才降级实时读 `pods/log`，并在响应里标注"实时窗口，Pod 回收后不可得"。

**`task_attempts`**（Task 级 attempt 聚合行；v1 的 `attempts` 表重新定义，D-68）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `task_id` / `attempt_no` | text / int | 否 | Task 进入 `running`（首次或重试） | 复合主键；`attempt_no` 从 1 递增；重试只追加不覆盖（§7.2） |
| `status` | text | 否 | 状态机 | attempt 聚合状态：`running` / `succeeded` / `failed` / `canceled`；终态不覆盖 |
| `trigger` | text | 否 | 创建 | `initial`（首次）/ `retry`（`POST /tasks/{id}/retry` 产生） |
| `input_ref` | text | 是 | 创建 | 该 attempt 的输入落档目录引用（`input/`，下按 `<seq>/` 分 runner 子目录，E-Q8）；runner 级细化在 `task_runners.input_ref` |
| `exports_ref` | text | 是 | 收割后 | **exports 汇总引用**：`exports/`（逐 runner `<seq>.exports.env` + 合并注入清单，§5.12）；事后可完整还原每次注入 |
| `deploy_state_ref` | text | 是 | deploy runner 运行期 | 该 attempt 的 `deploy-state.json` 副本引用（`deploy-state.json`，§9.1） |
| `error` | jsonb | 是 | 失败 | attempt 级 Failure（原始事实；runner 级细节在 `task_runners.error`） |
| `started_at` / `finished_at` | timestamptz | 是 | 状态机 | attempt 耗时统计来源 |

> v1 `attempts` 的 `job_id` / `phase` / `exit_code` / `image_digest` / `log_ref` / `artifact_ref` / `result_ref` / `executor_ref` 下沉到 `task_runners`（每 runner 一个 Job，附录 B）；attempt 行只做**归组与计数**。

**`api_tokens`**（个人访问令牌 PAT，D-83；Agent / CLI / MCP 的机器凭据，07 §2.5）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `id` | text | 否 | 创建 | `at_<unixNano>_<12hex>`（不透明；`DELETE /api/v1/tokens/{id}` 用它定位） |
| `token_hash` | text | 否 | 创建 | SHA-256(明文) hex；UNIQUE；**明文只在创建响应出现一次**，不落库、不落日志 |
| `preview` | text | 否 | 创建 | 明文前 12 字符（`ag_pat_xxxx…`），列表回显用 |
| `name` | text | 否 | 创建 | 用户备注（如 "laptop-agent"）；≤200 字符（D-58 同款上限） |
| `user_sub` | text | 否 | 创建 | 创建者 IdP subject（= 会话 `sub`）；归属与 RBAC 依据 |
| `role` | text | 否 | 创建 | **创建时会话的最终角色快照**（`viewer`/`operator`/`admin`；D-82 下 IdP 可能不带 `groups`、admin 走白名单，快照最终角色对两种形态都成立）；角色变化需重建令牌（TTL 上界兜底） |
| `created_at` | timestamptz | 否 | 创建 | |
| `last_used_at` | timestamptz | 是 | 鉴权成功 | 每小时最多回写一次（防写放大，07 §2.5） |
| `expires_at` | timestamptz | 否 | 创建 | `created_at + expires_in_days`（clamp 到 `AG_PAT_MAX_TTL_DAYS`，默认 90 天）；到期即 401 |
| `revoked_at` | timestamptz | 是 | 吊销 | 置位即失效；**行保留供审计，不物理删除** |

**为什么不把这些放进 JSONB**：`status`、`endpoint_key`、`attempt_no/seq`、`current_attempt` 参与查询或并发控制；`manifest/resolved/deploy` 是快照，不参与查询。

**`deploy_yaml_entries` / `deploy_yaml_versions`**（部署 YAML 库，D-89；07 §5.8）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `deploy_yaml_entries.id` | text | 否 | 创建 | `dye_<unixNano>_<12hex>`（不透明；端点路径参数） |
| `deploy_yaml_entries.seq` | int | 否 | 创建 | **稳定序号**：创建时取 `MAX(seq)+1`（事务级 advisory lock 串行化），归档不重排、不复用；UNIQUE |
| `model` / `framework` / `ucm` / `machine_type` | text | 否 | 创建 / PATCH | 展示与检索用的自由文本（各 ≤200 字节、非空）；不做枚举字典 |
| `latest_version` | int | 否 | 追加 / 丢弃草稿版本 | 条目内当前最新版本号；追加时 +1；丢弃最新且未发布的草稿版本时回退到 N-1（已发布版本永不删除 / 回退，D-99） |
| `published_version` | int | 是 | publish（D-92） | 当前对 Agent / 提交页生效的版本；新建条目 / 追加版本都不会自动改它；从未发布过 = NULL；复合外键 `(id, published_version) → deploy_yaml_versions(entry_id, version)` 保证目标版本存在 |
| `published_by` / `published_at` | text / timestamptz | 是 | publish（D-92） | 最近一次发布的操作人 / 时间 |
| `created_by` / `created_at` / `updated_by` / `updated_at` | text / timestamptz | 否 | 创建 / 每次写 | `updated_by` / `updated_at` 是最后操作人 / 时间，改元数据、追加 / 原地修改 / 丢弃草稿版本、发布、归档都会刷新 |
| `archived_at` | timestamptz | 是 | 归档 / 丢弃唯一草稿版本 | 置位即从列表消失；**行与全部版本保留**（软删）。正常归档保留全部版本；丢弃未发布条目的唯一草稿版本 v1 也归档整个条目（D-99） |
| `deploy_yaml_versions.entry_id` + `version` | text + int | 否 | 追加 | `PRIMARY KEY (entry_id, version)`；版本号从 1 起递增 |
| `deploy_yaml_versions.yaml` | text | 否 | 追加 | 部署描述原文（≤100 KiB，对齐 runner 侧 values 上限）；平台不解析语义 |
| `deploy_yaml_versions.note` | text | 是 | 追加 | 版本备注（≤500 字节） |
| `deploy_yaml_versions.sha256` | text | 否 | 追加 | yaml 原文的 SHA-256 hex；可复现性核对 |
| `deploy_yaml_versions.locked` | boolean | 否 | 追加 / publish（D-99） | 默认 `false`；`publish` 把目标版本永久置 `true`（回滚发布不会解锁）。只有最新且 `locked=false` 的版本可 PUT 原地修改 yaml / note 或 DELETE 丢弃（N>1 删除最新版本并回退 latest_version；N=1 归档条目）；迁移 `0018` 对存量已发布条目全部既有版本保守回填 true |
| `deploy_yaml_versions.created_by` / `created_at` | text / timestamptz | 否 | 追加 | 版本首次创建者 / 时间；原地修改草稿不改变这两个值 |

**`skills` / `skill_versions`**（Skill 库，D-91；07 §5.10）

| 列 | 类型 | 空 | 写时机 | 语义 / 规则 |
|---|---|---|---|---|
| `skills.id` | text | 否 | 创建 | `sk_<unixNano>_<12hex>`（不透明；端点路径参数） |
| `skills.seq` | int | 否 | 创建 | 稳定序号：`nextval('skills_seq_seq')`（迁移 `0020` 数据库序列；删除唯一未发布草稿 Skill 也不复用），不重排、不复用；UNIQUE |
| `skills.slug` | text | 否 | 创建 | 稳定检索键 + Agent Skills 包目录名；规范 name 约束 `^[a-z0-9]+(-[a-z0-9]+)*$` 且 ≤64 字符（无首尾连字符 / 连续连字符），全局 UNIQUE；创建后**不可改**（Agent 按它取已发布正文，SKILL.md frontmatter 的 name 必须等于它） |
| `title` / `summary` / `owner` | text | 否 | 创建 / PATCH | 标题 ≤200 字节；摘要 ≤500 字节（可含换行）；责任人自由文本 ≤200 字节；不做字典 |
| `skills.kind` | text | 否 | 创建 / PATCH | `runner` / `deploy` / `test-design` / `troubleshooting` |
| `skills.status` | text | 否 | publish / deprecate | `draft` / `published` / `deprecated`；新建默认 `draft`；`deprecate` 仅对 `published` 生效 |
| `skills.runners` | jsonb | 否 | 创建 / PATCH | 适用 Runner 名数组（每项 `^[a-z0-9-]{1,63}$`，≤20 项，去重；空数组 = 通用）；**不校验** Runner 是否已登记 |
| `skills.tags` | jsonb | 否 | 创建 / PATCH | 场景 / 主题标签字符串数组（每项 ≤50 字节，≤20 项，去重） |
| `skills.latest_version` | int | 否 | 追加 / 丢弃草稿版本 | 当前最新版本号；追加 +1；丢弃最新未发布草稿版本时回退到 N-1（D-99；已发布版本永不删除 / 回退） |
| `skills.published_version` | int | 是 | publish | 当前对 Agent 生效的版本；未发布过 = NULL；复合外键 `(id, published_version) → skill_versions(skill_id, version)` 保证目标版本真实存在；追加版本**不改**它 |
| `skills.published_by` / `published_at` | text / timestamptz | 是 | publish | 最近一次发布的操作人 / 时间 |
| `skills.deprecated_by` / `deprecated_at` / `deprecated_note` | text / timestamptz / text | 是 | deprecate | 废弃操作人 / 时间 / 说明（≤500 字节）；再次 publish 清空，历史在审计日志里 |
| `skills.created_by` / `created_at` / `updated_by` / `updated_at` | text / timestamptz | 否 | 创建 / 每次写 | `updated_*` 在改元数据、追加版本、发布、废弃时刷新 |
| `skill_versions.skill_id` + `version` | text + int | 否 | 追加 | `PRIMARY KEY (skill_id, version)`；版本号从 1 起递增；不级联删除 |
| `skill_versions.content` | text | 否 | 追加 | **SKILL.md 全文**（YAML frontmatter + Markdown 正文；非空、≤200 KiB；D-93）。frontmatter 的 `name` 必填且等于 slug、`description` 必填 1–1024 字符；可选 license / compatibility / metadata / allowed-tools；只写 Markdown 时服务端按元数据补齐 frontmatter；`sha256` 是它的摘要 |
| `skill_versions.refs` | jsonb | 否 | 追加 | `[{kind, ref, label?}]`：关联对象引用（≤50 条；`kind` ∈ `deploy_yaml`/`issue`/`profile`/`dataset`/`url`；D-101 移除 `runner`——Runner 关系只由 `skills.runners` 表达）；**不校验**被引用对象是否存在 |
| `skill_versions.note` | text | 是 | 追加 | 变更说明 ≤500 字节 |
| `skill_versions.sha256` | text | 否 | 追加 | `content` 原文的 SHA-256 hex |
| `skill_versions.created_by` / `created_at` | text / timestamptz | 否 | 追加 | 版本首次创建者 / 时间；原地修改草稿版本不改变这两个值 |
| `skill_versions.locked` | boolean | 否 | 追加（D-97） | 默认 `false`；`publish` 把目标版本永久置 `true`。只有**最新版本且 `locked=false`** 可由 `PUT /skills/{id}/versions/{version}` 原地替换；已发布过 / 历史版本不可改；回滚发布不会解锁。迁移 `0017` 对存量已发布 Skill 的全部既有版本保守回填 `locked=true` |
| `skills.updated_by` / `updated_at` | text / timestamptz | 否 | 更新 | 原地修改草稿版本时更新为本次编辑人 / 时间（版本号、`latest_version`、`published_version` 不变） |
| `skill_version_files.skill_id` + `version` + `path` | text + int + text | 否 | 追加 | `PRIMARY KEY (skill_id, version, path)`；附加文件相对路径（`scripts/`、`references/`、`assets/` …，文本或二进制）；不能是 `SKILL.md`、不能含 `..` / 绝对路径（应用层校验）；发布过的版本随版本永久不可变，草稿版本原地修改时整组替换（D-97） |
| `skill_version_files.content` / `sha256` | bytea + text | 否 | 追加 | 任意文件的原始字节（D-101 从 text 迁为 bytea；文本按 UTF-8 保存，二进制按原始字节保存；不再限制文件个数 / 单文件大小，仅单包技术上限 10 MiB；平台只存不执行）与 SHA-256 hex；JSON 接口对二进制用 `encoding=base64` 表示 |

> **API 派生字段 `has_unpublished_candidate`**（Skill / DeployYamlEntry，不落库）：最新版本 `locked=false` 时为 true；回滚发布后即使 `latest_version > published_version`，已锁定的最新版本也不代表有未发布候选。
>
> **`related_skills` 不落库**（D-91 可发现性增强）：Runner 目录/详情的 `related_skills[]` 与
> `POST /tasks` 校验失败 `detail.related_skills[]` 都是查询期从已发布 Skill 元数据（`runners` +
> `published_version`）派生的只读摘要（最多 5 条、不含正文；D-101 起不再有版本范围过滤）；
> 不是新表 / 新列，也没有引用外键与版本快照；读库失败时降级为空数组，不影响 Runner 目录返回。

---

### 3.2 完整 DDL

> 约定：SQL 用 PostgreSQL 16；`CHECK` 约束是最后一道防线，业务校验仍在代码里；迁移文件按 `0001_init.up.sql` 起编号。

```sql
-- ============ 枚举注释（实现为 CHECK，不用 PG enum，便于灰度） ============
-- tasks.status:         submitted|queued|running|succeeded|failed|service_unavailable|cancelling|canceled
--                       （v2 无 deploying/testing/cleanup/completed_with_errors，§7.4）
-- task_runners.status:  pending|queued|preparing|running|succeeded|failed|skipped|canceled
-- task_attempts.status: running|succeeded|failed|canceled
-- task_runners.waiting_reason: slot_waiting|global_limit|queue_full|insufficient_resources|gang_pending（§6.9 / C-4.7）
-- task_runners.status_reason(skipped): upstream_abort|canceled|manual_skip（D-84）

CREATE TABLE tasks (
  id               text PRIMARY KEY,                        -- t-YYYYMMDD-XXXX
  name             text NOT NULL CHECK (char_length(name) <= 200),   -- D-58
  status           text NOT NULL,
  manifest         jsonb NOT NULL,                          -- 提交原文（嵌套 task:，secrets 只有引用）
  resolved         jsonb NOT NULL,                          -- 冻结解析结果（见 §4.2）
  endpoint         jsonb,                                   -- 见 §4.3
deploy           jsonb,                                   -- 见 §4.4（含 deploy-state 副本合成；queue.position 缺失为 null，新 Genet 可提供真实位次）
  env              jsonb NOT NULL DEFAULT '{}',             -- Task 级明文；可回显（§12.4）
  secret_env       jsonb NOT NULL DEFAULT '[]',             -- [{name, secret_ref}]
  submitted_by     text NOT NULL,
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  error            jsonb,                                   -- Failure（§4.7）
  retry_of         text REFERENCES tasks(id),               -- P1 跨 Task 续跑（仅外接模式，§7.7）
  current_attempt  int NOT NULL DEFAULT 0 CHECK (current_attempt >= 0),
  cancel_requested boolean NOT NULL DEFAULT false,
  last_event_seq   bigint NOT NULL DEFAULT 0,               -- 事件 seq 分配器
  revision         bigint NOT NULL DEFAULT 1,               -- 乐观锁（可选）
  CONSTRAINT tasks_status_ck CHECK (status IN (
    'submitted','queued','running','succeeded','failed','service_unavailable','cancelling','canceled')),
  CONSTRAINT tasks_finished_ck CHECK (finished_at IS NULL OR finished_at >= submitted_at)
);
CREATE INDEX tasks_status_time_idx ON tasks (status, submitted_at DESC);
CREATE INDEX tasks_time_id_idx     ON tasks (submitted_at DESC, id DESC);

CREATE TABLE task_attempts (
  task_id          text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no       int  NOT NULL CHECK (attempt_no >= 1),
  status           text NOT NULL,
  trigger          text NOT NULL DEFAULT 'initial'
                   CHECK (trigger IN ('initial','retry')),
  input_ref        text,                                    -- input/（下按 <seq>/ 分 runner 子目录，E-Q8）
  exports_ref      text,                                    -- exports/（含合并注入清单）
  deploy_state_ref text,                                    -- deploy-state.json 副本
  error            jsonb,
  started_at       timestamptz,
  finished_at      timestamptz,
  PRIMARY KEY (task_id, attempt_no),
  CONSTRAINT task_attempts_status_ck CHECK (status IN ('running','succeeded','failed','canceled')),
  CONSTRAINT task_attempts_trigger_ck CHECK (
    trigger <> 'retry' OR attempt_no > 1)                   -- attempt 1 恒为 initial
);
CREATE UNIQUE INDEX task_attempts_active_uq ON task_attempts (task_id)
  WHERE status = 'running';                                  -- 至多一个活跃 attempt
CREATE INDEX task_attempts_status_idx ON task_attempts (status) WHERE status = 'running';

CREATE TABLE task_runners (
  task_id            text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no         int  NOT NULL CHECK (attempt_no >= 1),
  seq                int  NOT NULL CHECK (seq >= 1),         -- 含注入的 deploy/precheck/clean，从 1 递增
  name               text NOT NULL,
  runner_name        text NOT NULL,
  runner_version     text NOT NULL,
  role               text NOT NULL CHECK (role IN ('test','pre_check','deploy','clean')),
  image_ref          text NOT NULL,                          -- 冻结引用；平台不解析
  image_digest       text,                                   -- 实际 digest（K8s imageID 解析）
  profile            text NOT NULL,
  input_ref          text NOT NULL,                          -- input/<seq>/ 落档引用（每 runner 一个子目录，E-Q8）
  on_failure         text NOT NULL CHECK (on_failure IN ('continue','abort_task')),
  timeout_seconds    int  NOT NULL CHECK (timeout_seconds > 0 AND timeout_seconds <= 2592000),  -- 通用上限 30d（0021）；部署窗口（AG_DEPLOY_TIMEOUT，默认 72h）不占本列：role=deploy 的到期判定、Job activeDeadlineSeconds 与注入 runner 的 AG_DEPLOY_TIMEOUT 都按窗口走（§6.6、execution §5.1）
  status             text NOT NULL,
  status_reason      text,
  waiting_reason     text,
  endpoint_key       text,
  endpoint_exclusive boolean NOT NULL,                       -- 仅外接模式有效（§6.7）
  exit_code          int,
  error_code         text,                                   -- 附录 D 枚举
  error              jsonb,
  exports_ref        text,                                   -- exports/<seq>.exports.env
  result_ref         text,                                   -- runners/<runner>/result.json（产物三选一之一，D-74；未产出 json 时为 NULL）
  log_ref            text,                                   -- runners/<runner>/logs/stdout.log
  job_id             text NOT NULL UNIQUE,                   -- 幂等键 (task_id, attempt_no, seq) 的派生（附录 B）
  job_namespace      text,
  phase              text,                                   -- 附录 B Executor phase 原值
  executor_ref       jsonb,                                  -- {cluster, namespace, job}
  started_at         timestamptz,
  finished_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, attempt_no, seq),
  CONSTRAINT task_runners_name_uq UNIQUE (task_id, attempt_no, name),
  CONSTRAINT task_runners_status_ck CHECK (status IN (
    'pending','queued','preparing','running','succeeded','failed','skipped','canceled')),
  CONSTRAINT task_runners_skipped_reason_ck CHECK (status <> 'skipped' OR status_reason IN (
    'upstream_abort','canceled','manual_skip')),  -- manual_skip: D-84
  CONSTRAINT task_runners_waiting_ck CHECK (waiting_reason IS NULL OR waiting_reason IN (
    'slot_waiting','global_limit','queue_full','insufficient_resources','gang_pending')),
  CONSTRAINT task_runners_seq_uq_ck CHECK (seq > 0)
);
CREATE INDEX task_runners_sched_idx ON task_runners (status, seq)
  WHERE status IN ('pending','queued');
CREATE INDEX task_runners_endpoint_idx ON task_runners (endpoint_key)
  WHERE status IN ('preparing','running');

-- append-only：状态事实流，派生 events.jsonl / SSE
CREATE TABLE state_events (
  id          bigserial PRIMARY KEY,
  task_id     text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no  int,
  runner_seq  int,
  seq         bigint NOT NULL,                              -- 每 Task 单调
  type        text NOT NULL,
  from_status text,
  to_status   text,
  reason      text,
  payload     jsonb NOT NULL DEFAULT '{}',
  actor       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT state_events_seq_uq UNIQUE (task_id, seq)
);
CREATE INDEX state_events_task_idx ON state_events (task_id, seq);

-- `type` 的取值（ARCHITECTURE §12.6 + §7.6）：
--   submitted | state_changed | runner_started | runner_finished | exports_harvested
--   | clean_finished | cleanup_failed | task_finished | report.written | resync_required
--
-- `cleanup_failed` 只在「Task 已终态但 service-clean 未通过判干净校验（GET 404 + pods 空，D-54）」时写一条，
-- payload = {release_name, clean_state, cleanup_errors[], verified_at}；
-- 它不改 Task 终态，是给"资源没删干净"留证据（07 §7 的事件表与之一致），并进 §9.3 重放清单。

-- 端点互斥槽位（同一 endpoint_key 上：至多 1 个独占，或 N 个共享；仅外接模式，§6.7）
CREATE TABLE endpoint_leases (
  task_id      text NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no   int  NOT NULL,
  runner_seq   int  NOT NULL,
  endpoint_key text NOT NULL,
  exclusive    boolean NOT NULL,
  acquired_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, attempt_no, runner_seq)
);
CREATE UNIQUE INDEX endpoint_lease_excl_uq ON endpoint_leases (endpoint_key) WHERE exclusive;
CREATE INDEX endpoint_lease_key_idx ON endpoint_leases (endpoint_key);

CREATE TABLE runners (                                       -- Runner 注册表（v1 testers 表，D-66）
  name          text NOT NULL,
  version       text NOT NULL,
  display_name  text NOT NULL,
  description   text NOT NULL,
  role          text NOT NULL CHECK (role IN ('test','pre_check','deploy','clean')),
                -- deploy/clean 仅内置：注册校验拒绝用户目录声明（§5.1），库层不做角色×来源约束
  on_failure    text NOT NULL CHECK (on_failure IN ('continue','abort_task')),
  entry         jsonb NOT NULL,                              -- exec form 数组（如 ["/runner/run.sh"]，§5.2）
  input_format  text NOT NULL DEFAULT 'jsonl'
                CHECK (input_format IN ('jsonl','yaml','text')),   -- §5.4（D-67）
  input_cardinality text
                CHECK (input_cardinality IN ('single','multi')),   -- §5.4：jsonl 记录数约束（NULL = 非 jsonl；缺省按 multi）
  image         text NOT NULL,
  resources     jsonb NOT NULL,
  concurrency   jsonb NOT NULL,                             -- {endpoint_exclusive: bool}，仅外接模式有效
  mounts        jsonb NOT NULL DEFAULT '[]',                -- [{name, mount_path, read_only, source}]
  k8s           jsonb NOT NULL DEFAULT '{}',
  parameters    jsonb NOT NULL DEFAULT '[]',                -- jsonl 结构校验 schema（类型+required，§5.4）；yaml/text 时必须 []
  exports       jsonb NOT NULL DEFAULT '[]',                -- 本 Runner 产出的下游 key（§5.12）
  consumes      jsonb NOT NULL DEFAULT '[]',                -- 需要的上游 key；组合期校验闭合
  env_decl      jsonb NOT NULL DEFAULT '{}',
  placeholder   text,                                       -- 与 input_format 同格式的合法片段（§5.4）
  readme        text NOT NULL DEFAULT '',                  -- Runner 根目录 README.md 原文（可选、只读展示；不进 content_sha/注册校验；0022）
  source_file   text NOT NULL,
  content_sha   text NOT NULL,
  orphaned      boolean NOT NULL DEFAULT false,
  removed_at    timestamptz,
  registered_at timestamptz NOT NULL DEFAULT now(),
  registered_by text NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE INDEX runners_role_idx ON runners (role) WHERE NOT orphaned;

CREATE TABLE clusters (
  name              text PRIMARY KEY,
  api_server        text NOT NULL,
  kubeconfig_key    text NOT NULL,                          -- 挂载目录内的文件名，不存内容
  description       text,
  last_check_at     timestamptz,
  last_check_result text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE execution_profiles (
  name                   text PRIMARY KEY,
  cluster                text NOT NULL REFERENCES clusters(name),
  namespace              text NOT NULL,
  mounts                 jsonb NOT NULL DEFAULT '[]',
  scheduler              text NOT NULL DEFAULT 'default'
                         CHECK (scheduler IN ('default','volcano')),
  queue                  text,
  image_pull_secrets     jsonb NOT NULL DEFAULT '[]',
  resource_defaults      jsonb NOT NULL DEFAULT '{}',
  deploy_timeout_seconds int NOT NULL DEFAULT 259200        -- 72h：service-deploy 的部署总窗口（§12.7）
                         CHECK (deploy_timeout_seconds BETWEEN 3600 AND 604800),
  network_policy         jsonb NOT NULL DEFAULT '{}',
  created_by             text NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

**`shared_mounts` 的数据源优先级（D-65）**：本表是**运行时真源**（executor 渲染所有 runner Job 时读
`enabled = true` 的行）；`AG_SHARED_MOUNTS` 只在**表为空时**作为首次启动的种子导入一次，之后不再覆盖。
历史 Task 不受删除影响：执行记录已冻结自己的 `mounts` 快照，渲染发生在提交之后的新 attempt。

CREATE TABLE shared_mounts (                                 -- D-65：运行时可管理的平台级统一共享挂载
  name        text PRIMARY KEY,                           -- volume 名（渲染前会 sanitize/去重）
  mount_path  text NOT NULL,                              -- 容器内绝对路径（如 /models）
  alias_paths jsonb NOT NULL DEFAULT '[]',                -- 同一卷的 Pod 内别名挂载点（如 ["/mnt/model"]，一卷多挂载点）
  read_only   boolean NOT NULL DEFAULT true,              -- 默认只读：模型权重是只读输入
  claim_name  text NOT NULL,                              -- 集群里已存在的 PVC 名（平台不创建 PV/PVC）
  enabled     boolean NOT NULL DEFAULT true,              -- false = 保留记录但不注入
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text NOT NULL DEFAULT 'system:seed',        -- 首次启动的 env 种子 / 管理面操作人
  updated_by  text NOT NULL DEFAULT 'system:seed',
  CONSTRAINT shared_mounts_path_uq UNIQUE (mount_path),   -- 同一路径只允许一条（挂两次是配置错误）
  CONSTRAINT shared_mounts_claim_ck CHECK (btrim(claim_name) <> ''),
  CONSTRAINT shared_mounts_path_ck  CHECK (mount_path LIKE '/%'),
  CONSTRAINT shared_mounts_alias_ck CHECK (jsonb_typeof(alias_paths) = 'array')
);
CREATE INDEX shared_mounts_enabled_idx ON shared_mounts (enabled) WHERE enabled;  -- 渲染只读启用行

**`alias_paths` 的语义（D-63）**：部分存储后端（NFS）同一卷不允许被挂两次，"一卷多
挂载点"必须在渲染层表达——同一条 volume 生成多条 volumeMount，而不是多条 volume
（与 §6.8 output/input 复用同一卷声明的先例一致）。别名与 `mount_path` 同 claim、
同读写权限；冲突规则（绝对路径、非保留路径、全局唯一——与任何行的 mount_path/别名
都不重复）由管理面 API 与渲染层校验，jsonb 无法表达跨行唯一约束。

CREATE TABLE secret_refs (
  name         text PRIMARY KEY,                            -- 环境变量名（task.secrets 的键；平台默认绑定按同名查找）
  namespace    text NOT NULL,
  secret_name  text NOT NULL,
  key          text NOT NULL,
  description  text,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- 个人访问令牌（PAT，D-83）：Agent / CLI / MCP 用 `Authorization: Bearer ag_pat_…` 调 /api/v1；
-- 查库鉴权（吊销 / 过期即时生效），明文只在创建响应出现一次，服务端只存哈希。行保留供审计，不物理删除。
CREATE TABLE api_tokens (
  id           text PRIMARY KEY,                            -- at_<unixNano>_<12hex>（不透明）
  token_hash   text NOT NULL,                               -- SHA-256(明文) hex；明文不落库
  preview      text NOT NULL,                               -- 明文前 12 字符，列表回显
  name         text NOT NULL,                               -- 用户备注（≤200 字符，D-58 同款）
  user_sub     text NOT NULL,                               -- 创建者 IdP subject（RBAC 归属）
  role         text NOT NULL,                               -- 创建时会话的最终角色快照（D-82 下 groups 可能缺位）
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,                                 -- 每小时最多回写一次（07 §2.5）
  expires_at   timestamptz NOT NULL,                        -- 上限 AG_PAT_MAX_TTL_DAYS（默认 90 天）
  revoked_at   timestamptz,                                 -- 吊销即失效；行保留供审计
  CONSTRAINT api_tokens_hash_uq UNIQUE (token_hash),
  CONSTRAINT api_tokens_name_ck CHECK (btrim(name) <> '' AND length(name) <= 200),
  CONSTRAINT api_tokens_sub_ck  CHECK (btrim(user_sub) <> ''),
  CONSTRAINT api_tokens_role_ck CHECK (role IN ('viewer','operator','admin'))
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_sub);

-- 部署 YAML 库：条目元数据 + 多版本 yaml（发布过的版本永久不可变；最新未发布草稿可改 / 丢）
CREATE TABLE deploy_yaml_entries (
  id             text PRIMARY KEY,                            -- dye_<unixNano>_<12hex>
  seq            int  NOT NULL,                               -- 稳定序号（创建时 MAX+1，归档不回收）
  model          text NOT NULL,
  framework      text NOT NULL,
  ucm            text NOT NULL,
  machine_type   text NOT NULL,
  latest_version int  NOT NULL DEFAULT 0,                     -- 与版本表同事务回写；丢弃最新未发布草稿时可回退
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  archived_at    timestamptz,                                 -- 归档（软删）：行与版本保留
  CONSTRAINT deploy_yaml_entries_seq_uq UNIQUE (seq),
  CONSTRAINT deploy_yaml_entries_seq_ck CHECK (seq >= 1),
  CONSTRAINT deploy_yaml_entries_model_ck      CHECK (btrim(model) <> '' AND length(model) <= 200),
  CONSTRAINT deploy_yaml_entries_framework_ck  CHECK (btrim(framework) <> '' AND length(framework) <= 200),
  CONSTRAINT deploy_yaml_entries_ucm_ck        CHECK (btrim(ucm) <> '' AND length(ucm) <= 200),
  CONSTRAINT deploy_yaml_entries_machine_ck    CHECK (btrim(machine_type) <> '' AND length(machine_type) <= 200),
  CONSTRAINT deploy_yaml_entries_latest_ck     CHECK (latest_version >= 0)
);
CREATE INDEX deploy_yaml_entries_live_idx ON deploy_yaml_entries (seq) WHERE archived_at IS NULL;

CREATE TABLE deploy_yaml_versions (
  entry_id   text NOT NULL REFERENCES deploy_yaml_entries (id),  -- 不级联：版本不可删
  version    int  NOT NULL,
  yaml       text NOT NULL,                                     -- 部署描述原文（平台不解析语义）
  note       text,
  sha256     text NOT NULL,
  locked     boolean NOT NULL DEFAULT false,                 -- D-99：发布过永久 true；仅最新且 false 可原地改 / 丢弃
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entry_id, version),
  CONSTRAINT deploy_yaml_versions_version_ck CHECK (version >= 1),
  CONSTRAINT deploy_yaml_versions_yaml_ck    CHECK (btrim(yaml) <> '' AND length(yaml) <= 102400),
  CONSTRAINT deploy_yaml_versions_note_ck    CHECK (note IS NULL OR length(note) <= 500)
);

-- 发布态（D-92；迁移 0015 对既有表 ALTER 并把存量条目的 published_version 回填为 latest_version）
ALTER TABLE deploy_yaml_entries
  ADD COLUMN published_version int,
  ADD COLUMN published_by      text,
  ADD COLUMN published_at      timestamptz,
  ADD CONSTRAINT deploy_yaml_entries_published_version_ck
    CHECK (published_version IS NULL OR published_version >= 1),
  ADD CONSTRAINT deploy_yaml_entries_published_version_fk
    FOREIGN KEY (id, published_version) REFERENCES deploy_yaml_versions (entry_id, version);

-- Skill 库：条目元数据 + 多版本包（发布过的版本永久不可变；最新未发布草稿可改 / 丢）
CREATE TABLE skills (
  id                   text PRIMARY KEY,                     -- sk_<unixNano>_<12hex>
  seq                  int  NOT NULL,
  slug                 text NOT NULL,
  title                text NOT NULL,
  summary              text NOT NULL,
  kind                 text NOT NULL,                        -- runner | deploy | test-design | troubleshooting
  status               text NOT NULL DEFAULT 'draft',        -- draft | published | deprecated
  owner                text NOT NULL,
  runners              jsonb NOT NULL DEFAULT '[]',          -- 适用 Runner 名数组
  tags                 jsonb NOT NULL DEFAULT '[]',
  latest_version       int  NOT NULL DEFAULT 0,
  published_version    int,                                  -- 当前对 Agent 生效的版本
  published_by         text,
  published_at         timestamptz,
  deprecated_by        text,
  deprecated_at        timestamptz,
  deprecated_note      text,
  created_by           text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           text NOT NULL,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skills_seq_uq UNIQUE (seq),
  CONSTRAINT skills_slug_uq UNIQUE (slug),
  CONSTRAINT skills_seq_ck CHECK (seq >= 1),
  CONSTRAINT skills_slug_ck CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 64),
  CONSTRAINT skills_title_ck CHECK (btrim(title) <> '' AND length(title) <= 200),
  CONSTRAINT skills_summary_ck CHECK (btrim(summary) <> '' AND length(summary) <= 500),
  CONSTRAINT skills_kind_ck CHECK (kind IN ('runner', 'deploy', 'test-design', 'troubleshooting')),
  CONSTRAINT skills_status_ck CHECK (status IN ('draft', 'published', 'deprecated')),
  CONSTRAINT skills_owner_ck CHECK (btrim(owner) <> '' AND length(owner) <= 200),
  CONSTRAINT skills_runners_ck CHECK (jsonb_typeof(runners) = 'array'),
  CONSTRAINT skills_tags_ck CHECK (jsonb_typeof(tags) = 'array'),
  CONSTRAINT skills_latest_ck CHECK (latest_version >= 0),
  CONSTRAINT skills_published_version_ck CHECK (published_version IS NULL OR published_version >= 1),
  CONSTRAINT skills_deprecated_note_ck CHECK (deprecated_note IS NULL OR length(deprecated_note) <= 500)
);
CREATE INDEX skills_seq_idx ON skills (seq);
CREATE INDEX skills_runners_idx ON skills USING gin (runners);
CREATE INDEX skills_tags_idx ON skills USING gin (tags);
-- D-101 / 迁移 0020：skills.seq 由序列分配（nextval），删除唯一草稿 Skill 后序号不复用
CREATE SEQUENCE skills_seq_seq AS bigint;

CREATE TABLE skill_versions (
  skill_id   text NOT NULL REFERENCES skills (id),           -- 不级联：版本不可删
  version    int  NOT NULL,
  content    text NOT NULL,                                  -- SKILL.md 全文（frontmatter + Markdown，≤200 KiB）
  refs       jsonb NOT NULL DEFAULT '[]',                    -- [{kind, ref, label?}]
  note       text,
  sha256     text NOT NULL,
  locked     boolean NOT NULL DEFAULT false,                 -- D-97：发布过永久 true；仅最新且 false 可原地改 / 丢弃
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, version),
  CONSTRAINT skill_versions_version_ck CHECK (version >= 1),
  CONSTRAINT skill_versions_content_ck CHECK (btrim(content) <> '' AND length(content) <= 204800),
  CONSTRAINT skill_versions_refs_ck CHECK (jsonb_typeof(refs) = 'array'),
  CONSTRAINT skill_versions_note_ck CHECK (note IS NULL OR length(note) <= 500)
);
ALTER TABLE skills
  ADD CONSTRAINT skills_published_version_fk FOREIGN KEY (id, published_version)
  REFERENCES skill_versions (skill_id, version);

-- D-93 / D-101：Skill 附加文件（SKILL.md 之外的 scripts/ / references/ / assets/ …；文本或二进制 bytea）
CREATE TABLE skill_version_files (
  skill_id text NOT NULL,
  version  int  NOT NULL,
  path     text NOT NULL,
  content  bytea NOT NULL,                                   -- D-101：原始字节（存量文本由迁移 0019 按 UTF-8 转为 bytea）
  sha256   text NOT NULL,
  PRIMARY KEY (skill_id, version, path),
  CONSTRAINT skill_version_files_version_fk FOREIGN KEY (skill_id, version)
    REFERENCES skill_versions (skill_id, version),
  CONSTRAINT skill_version_files_path_ck CHECK (path <> 'SKILL.md' AND btrim(path) <> '' AND length(path) <= 255),
  CONSTRAINT skill_version_files_content_ck CHECK (octet_length(content) <= 10485760)
);

-- 产物索引（可重建）：路径相对 <storage-root>/<task_id>/
CREATE TABLE artifacts (
  task_id    text NOT NULL,
  attempt_no int,
  runner_seq int,
  path       text NOT NULL,                                 -- 如 runners/accuracy-dataset-a-a1b2c3/result.json
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256     text,
  kind       text NOT NULL CHECK (kind IN ('result','raw','log','report','export','other')),
  mtime      timestamptz,
  indexed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, path)
);
CREATE INDEX artifacts_attempt_idx ON artifacts (task_id, attempt_no);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  actor       text NOT NULL,
  role        text NOT NULL,
  action      text NOT NULL,                                -- 见下方 §4.6.1 的动作枚举（含 register/update/delete_profile/delete_cluster/secret_rotated/cleanup_artifacts）
  object_type text NOT NULL,
  object_id   text,
  detail      jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_at_idx     ON audit_log (at DESC);
CREATE INDEX audit_object_idx ON audit_log (object_type, object_id);
```

### 4.6.1 审计动作枚举（`audit_log.action`）

写操作必须落审计；**失败的尝试也记**（`detail.result = "rejected"`，含 `code` 与对象标识），只有"畸形 JSON / 超大 body"这类**无法归属对象**的请求不记。

| action | 触发 | object_type |
|---|---|---|
| `submit` / `cancel` / `retry` | 提交 / 取消 / 重试（与状态推进**同事务**；失败也记 `rejected`；`retry` = 整 Task 新 attempt，D-69） | `task` |
| `register` | 新建 Profile / Cluster / Secret 引用 | `execution_profile` / `cluster` / `secret_ref` |
| `update` | 更新 Profile / Cluster | `execution_profile` / `cluster` |
| `delete_profile` / `delete_cluster` | 删除 Profile / Cluster | 同名 object_type |
| `secret_rotated` | 轮换校验（D-55 窄例外：只对登记项做存在性检查，不读值） | `secret_ref` |
| `cleanup_artifacts` | 人工清理某 Task 的产物 | `task` |
| `clean_replay` | 重放内置 service-clean（`POST /tasks/{id}/clean`，泄漏兜底 §9.3 / D-72；失败也记 `rejected`） | `task` |
| `token_created` / `token_revoked` | 创建 / 吊销 PAT（07 §2.5 / D-83；`detail.token_id` + `preview`，无明文；吊销失败也记 `rejected`） | `api_token` |
| `deploy_yaml_created` / `deploy_yaml_updated` | 新建 / 改元数据（07 §5.8 / D-89；失败也记 `rejected`） | `deploy_yaml_entry` |
| `deploy_yaml_version_added` | 追加一个新版本（初始未发布候选，可编辑 / 丢弃；失败也记 `rejected`） | `deploy_yaml_entry` |
| `deploy_yaml_version_updated` | 原地修改最新未发布草稿版本（D-99；版本号不变） | `deploy_yaml_entry` |
| `deploy_yaml_version_discarded` | 丢弃最新未发布草稿版本（D-99；唯一草稿 v1 = 归档条目） | `deploy_yaml_entry` |
| `deploy_yaml_archived` | 归档条目（软删；失败也记 `rejected`） | `deploy_yaml_entry` |
| `deploy_yaml_published` | 发布：把 `published_version` 钉到某个已存在版本（D-92；带 version / previous_version；失败也记 `rejected`） | `deploy_yaml_entry` |
| `skill_created` / `skill_updated` | 新建 Skill（含首版 v1）/ 改元数据（07 §5.10 / D-91；失败也记 `rejected`） | `skill` |
| `skill_version_added` | 追加一个新版本（初始未发布候选；带真实 version / sha256；失败也记 `rejected`） | `skill` |
| `skill_version_updated` | 原地修改最新未发布草稿版本（D-97；版本号不变） | `skill` |
| `skill_version_discarded` | 丢弃最新未发布草稿版本（D-99；唯一草稿 v1 = 删除草稿 Skill） | `skill` |
| `skill_published` | 发布：把 `published_version` 钉到某个已存在版本（带 version / previous_version；失败也记 `rejected`） | `skill` |
| `skill_deprecated` | 废弃已发布 Skill（行与版本保留；失败也记 `rejected`） | `skill` |
| `rbac_rejected` | 403：角色不足（中间件拒绝，进不到 handler） | `http_request` |
| `csrf_rejected` | 403：Cookie 写操作缺/错 `X-CSRF-Token` | `http_request` |
| `auth_rejected` | 401：无/坏凭据（`actor=anonymous`） | `http_request` |

> **`cleanup_artifacts` 的两条记录**：正常写 1 条 `result=ok`（`detail.directory` 为计划删除的目录）；若磁盘目录删除失败，**再补 1 条 `result=rejected`**（带 `detail.directory` 与 `detail.error`）——同一 Task 的清理可能产生 2 条审计。
>
> **接入层拒绝的审计是异步有界的**：容量 1024 的队列 + 单消费者（满了丢弃并计数，**不阻塞响应**）；`401`（`auth_rejected`）按 `(来源 IP, 1min)` 聚合成一条，`object_id = 来源 IP`、`detail.suppressed_count` 记被压掉的条数、`detail.window_seconds=60`、`code = UNAUTHENTICATED`；`403`（`rbac_rejected`）与 `csrf_rejected` 仍逐条、`object_id = 请求路径`。进程级计数：`argus_audit_rejected_{written,dropped,failed,suppressed}_total`（`/metrics`）。> **审计口径（PR #33 评审第 6 条）**：所有写操作（`submit`/`cancel`/`retry` + admin 写 + `rotate` + 清理产物）与 `audit_log` 在**同一事务**提交——审计写失败 → 整体回滚 + 5xx，不允许"数据改了、审计没写"。拒绝类（403/401/CSRF）进不到 handler，在事务外用 `context.WithoutCancel` + 2s 超时补记，`detail.result=rejected` 且带 `code`/`reason`；`http_request` 的 `object_id` 记请求路径。畸形 JSON / 超大 body 不记（无法归属对象）。
>
> `actor` / `role` 由服务端按当前身份记录，**不接受客户端传**；`detail` 里禁止出现任何 Secret 值（`06 §4.4` + D-55）。
>
>

---

## 4. JSON 列的形状

### 4.1 `tasks.manifest`（提交原文）

```json
{
  "task": {
    "name": "qwen3-32b-daily",
    "deploy": {
      "runner": "genet-deploy",
      "version": "1.0.4",
      "input": "replicaCount: 1\nmodel: Qwen3-32B\nmodel_path: /models/Qwen3-32B\npackage_type: stack\n"
    },
    "precheck": "auto",
    "env": { "AG_GENET_BASE_URL": "http://genet-backend.genet.svc:8080", "LOG_LEVEL": "info" },
    "secrets": { "GENET_API_KEY": "<genet-secret-reference>" },
    "runners": [
      { "name": "accuracy-dataset-a", "runner": "aisbench-acc", "version": "1.0.0",
        "execution": { "profile": "k8s-npu" }, "on_failure": "continue",
        "input": "{\"dataset\":\"/data/dataset-a\",\"limit\":100}\n" }
    ]
  }
}
```

**Manifest 的唯一形态是嵌套 `task:`**（D-40 v2 表述，与 `07-api.md §4.1` 一致）；`tasks.manifest` 原样保存提交原文，平台不会"展开成平级"。

`deploy` 与 `service` 互斥（都填或都不填拒绝提交，`VALIDATION_ERROR`）；`runners[]` 字段只有
`name`（可选，D-78）/ `runner` / `version` / `execution.profile` / `input`（输入原文，jsonl|yaml|text 按 Runner 的 `input_format`）/
`on_failure`（`continue|abort_task`）/ `timeout_seconds` / `env`（runner 级明文变量，§12.4）/
`resources`（可选，issue #285：只升不降的资源覆盖，支持 `cpu` / `memory` / `shm`，K8s quantity 比较、须 >0；未声明 `shm` 的隐式下界为 `64Mi`；`shm` 不得超过合并后的 `memory`；暂不支持非零 `gpu` 覆盖）——**没有** `args`、没有 `retry`、没有 `cleanup.policy`
（D-66/D-69/D-70）。`secrets` 只存引用名；`input` 是字符串（该 runner 输入框的原文，多行 jsonl 也在这一个字段里）。
结构以本文 §4.1 与 `07-api.md §4` 为准（本仓没有独立 `schemas/` 目录，机器契约只有 `server/api/openapi.yaml`）。

### 4.2 `tasks.resolved`（冻结解析结果）

```json
{
  "precheck": { "injected": true, "runner": "endpoint-probe", "version": "1.0.0" },
  "runners": [
    { "seq": 1, "name": "genet-deploy", "runner": "genet-deploy", "version": "1.0.4", "role": "deploy", "injected": true },
    { "seq": 2, "name": "precheck", "runner": "endpoint-probe", "role": "pre_check", "injected": true },
    { "seq": 3, "name": "accuracy-dataset-a", "runner": "aisbench-acc", "version": "1.0.0",
      "profile": "k8s-npu", "timeout_seconds": 14400, "on_failure": "continue",
      "input_file": "params.jsonl" }
  ],
  "input_snapshot_sha": "…",
  "schema_version": "2.0"
}
```

`runners[]` 各行除上例字段外，实现额外携带 `entry` / `resources` / `mounts` / `input_format`，供 Job 渲染直接从冻结快照读取（executor 渲染不回查注册表——注册表之后的变化不影响已提交 Task；openapi 的 `ManifestSnapshot.resolved` 为 `additionalProperties`，允许这些字段）。

`precheck.injected` 是"这个 Task 到底有没有平台注入的 pre_check runner"的**唯一判据**（`precheck: "off"` 时为
`{"injected": false}`，只有这一个键）。判定某个 runner 是不是 pre_check 必须用它，**不能**用 `role='pre_check'`：
用户可以显式提交 pre_check 角色 runner（§10.1），`endpoint-probe` 这类 Runner 也可是 pre_check 也可是普通测试。
`runners[].seq` 是**最终执行序**（含注入的 service-deploy / precheck / service-clean），注入的行带 `injected: true`。

### 4.3 `tasks.endpoint`

```json
{
  "url": "http://10.0.0.10:8000/v1",
  "model_name": "Qwen3-32B",
  "model_path": "/models/Qwen3-32B",
  "protocol": "http",
  "key": "http://10.0.0.10:8000",
  "source": "genet",
  "deploy_ref": "arg-3f9c1a2b7d40"
}
```

`key` 用于端点互斥（协议 + host + 端口，不含路径；**仅外接模式**，§6.7）；`source` ∈ `genet|service`。
部署模式下本行由 service-deploy 的 **exports 收割**回填（`AG_SERVED_URL` 等四件套，§5.12）；
外接模式在提交时从 `service` 块静态写入（视为"序号 0 的导出"）。

### 4.4 `tasks.deploy`

v2 里平台**不再直连 Genet**（D-70）：部署动作由内置 service-deploy runner 执行，它周期改写
`deploy-state.json`（`genet_status` / `phase ∈ queued|accepted|deploying|ready|blocked` / `reason` /
`waited_seconds` / `pod_count` / `label_selector` / `pods[]` / `exports`，以及可读展示字段
`served_model_name` / `model_path` / `endpoint_status`；失败含 `failure.code/reason/reason_code/message/next_action`），平台按 attempt 归档副本。
`tasks.deploy` 因此是两部分的合成：**提交时冻结的 deploy Runner 引用与输入** + **最新归档的部署状态副本摘要**。

```jsonc
{
  // ---- 提交冻结（deploy Runner 引用与输入，平台不解析 input 语义）----
  "runner": "genet-deploy",
  "version": "1.0.4",
  "input": "replicaCount: 1\nmodel: Qwen3-32B\nmodel_path: /models/Qwen3-32B\npackage_type: stack\n",
  "spec_digest": "sha256:…",

  // ---- 定位（平台派生，D-44）----
  "namespace": "argus",                     // Genet API Key 绑定，调用方不能指定
  "release_name": "arg-3f9c1a2b7d40",       // "arg-" + sha256(task_id:attempt_no)[:12]，noWait=true

  // ---- deploy-state.json 副本合成（平台归档，非平台轮询）----
  "deploy_state_ref": "deploy-state.json",
  "phase": "ready",                         // queued|accepted|deploying|ready|blocked（deploy-state.phase 原值）
  "genet_status": "deployed",               // helm 原值：pending-install|deployed|failed|superseded|…
  "reason": null,
  "served_model_name": "Qwen3-32B",         // 展示字段（deploy-state 原值）
  "model_path": "/models/Qwen3-32B",
  "endpoint_status": "ready",
  "waited_seconds": 4188,                   // 部署排队/执行已等待时长（UI 展示用）
  "pod_count": 1,
  "label_selector": "argus.io/task=t-20261110-0001",

  // ---- 队列观测：全局水位 + 任务级队列状态（旧后端/旧 runner 可能只有水位）----
  "queue": {"phase": "Inqueue", "pending": 3, "inqueue": 2, "running": 12, "position": 3,
            "status": "queued", "name": "genet-exclusive", "pool_type": "exclusive",
            "waiting_seconds": 42, "total_queued": 5, "block_reason": "...",
            "pod_group_name": "arg-3f9c1a2b7d40-engine-pg-0",
            "conditions": [{"type": "Unschedulable", "status": "True", "reason": "...", "message": "..."}],
            "observed_at": "2026-12-16T10:00:00Z", "source": "genet:/api/open/queue+services"},

  // ---- Endpoint（deploy exports 收割后回填；§4.3）----
  "endpoint": {"url": "http://10.0.0.10:8000/v1", "model_name": "Qwen3-32B",
               "model_path": "/models/Qwen3-32B", "protocol": "http"},

  // ---- 时间线（取自 deploy-state.json）----
  "queued_at": "2026-11-10T01:03:10Z",
  "ready_at": null,

  // ---- 失败 / 取消 ----
  "failure": {"code": "DEPLOY_BLOCKED", "message": "部署未完成：…", "retryable": true,
              "detail": {"reason": "blocked", "reason_code": "release_failed", "next_action": "请检查部署配置后重试任务。"}},
  "cancel_requested_at": null
}
```

| 字段 | 来源 / 约束 | 为什么必须落库 |
|---|---|---|
| `provider` / `spec` / `spec_digest` / `package_type` | 提交冻结（`deploy.spec` 是 Genet 部署描述原文，平台不解析） | 复现"部署了什么"与泄漏重放（§9.3）必须能拿到原样输入；`spec_digest` 供比对 |
| `namespace` / `release_name` | 平台派生；`release_name = "arg-" + sha256(task_id:attempt_no)[:12]`，满足 `^[a-z][a-z0-9-]{0,52}$`，必须 `noWait=true`（D-44） | 重试产生新 attempt → 新 release 名，历史 attempt 的部署不被复用（fresh deploy，§7.8）；Genet 侧一切查询/删除靠 `namespace + release_name` |
| `deploy_state_ref` / `phase` / `genet_status` / `reason` / `waited_seconds` / `pod_count` / `label_selector` | service-deploy runner 周期写入 `deploy-state.json`，平台归档后摘要进本行（D-70；D-31/D-46/D-47 语义保留、载体变更） | 部署排队可见性（D-46：旧 Genet 水位有、位次无；新接口补任务级队列状态）与 `blocked` 折叠（D-47）的落库面；重启后仍能回答"为什么还在排队" |
| `queue{phase,pending,inqueue,running,position,status,name,pool_type,waiting_seconds,total_queued,block_reason,pod_group_name,conditions[],observed_at,source}` | `deploy-state.json` 原值（`deploystate.Project` 逐字段投影） | 全局水位来自 `/api/open/queue`；任务级状态/位次/阻塞原因/条件来自 `/api/open/queue/services`。`position` 仅在 Genet 给出 `queuePosition>0` 时有值，旧后端/缺失/降级为 `null`；`status` 等缺失则省略，UI 不编造。旧快照仍兼容（只有水位 + `position:null`） |
| `queue_done_at` | `deploy-state.json` 的可选 RFC3339 字段（issue #394，`deploystate.Project` 透传） | 实际观测到任务级队列 `running/completed` 的时刻；用于排队完成后的就绪等待上限审计/恢复，单调保留 |
| `endpoint{…}` | deploy exports 收割回填（§4.3） | `tasks.endpoint` 与 runner `endpoint_key` 的唯一来源 |
| `queued_at` / `ready_at` | 取自 `deploy-state.json` 时间线 | 排队时长展示、部署总窗口判定（默认 72h，超窗判该 runner 失败 `DEPLOY_BLOCKED(detail.reason=timeout)`，§7.4） |
| `failure{code,message,retryable}` + `detail.reason_code/next_action` | deploy runner 失败或平台终态兜底时写 | 只有两个码（附录 D）：`DEPLOY_FAILED`（不可重试，Genet 调用失败）→ Task `failed`；`DEPLOY_BLOCKED`（可重试，`blocked` 或超窗/排完队后等待超时）→ Task `service_unavailable`；`message` 为面向提交者的可读结论，`detail.reason` 保留旧归类 token `{blocked,timeout,superseded,uninstalling,uninstalled}`，`detail.reason_code` 给细分机器原因（如 `release_failed`/`terminated`/`deploy_timeout`/`post_queue_not_ready`），`detail.next_action` 给下一步建议（旧快照可缺省） |
| `cancel_requested_at` | 用户取消时先落库 | 取消意图先落库再由 service-clean / 对账收口（Genet DELETE 在 release 尚未出现时只回 404，D-50） |

> 卸载收口（v1 `deploy.uninstall`）由 service-clean runner 承载：clean 失败**不改 Task 终态**，只记
> `cleanup_failed` 事件 + `CLEANUP_FAILED`，并进 §9.3 重放清单；`deploy-state.json` 副本与 exports 落档是重放的输入。

> **归档与投影的实现口径**（C-5.3.2）：归档副本（`deploy_state_ref` 指向的文件）**无条件先落盘**——
> `/deploy` 的 `pods[]` 与 `/deploy/logs` 的证据都读它；DB 摘要则经 `deploystate.Parse`（五值 phase 枚举
> + 字段校验）+ `DeployState.Project` 投影后按 jsonb `||` 增量合并，**结构校验不过的快照不合并、
> 下轮重读**（§9.5：坏文件不判 runner 失败）。投影侧三条约束：① `failure` 与 runner 记录落库
> **同一套口径**（`deploystate.FailureFromState`：code 取 `FailureCode()`、`retryable` 取附录 D 码级默认、
> `detail.reason` 保留归类 token）——归档副本与 `task_runners.error` 不得各说一套；
> ② `namespace` / `release_name` 是 **runner 报告的定位键**，随快照刷新（release_name 逐 attempt 派生，
> 提交时冻结的只是 attempt 1 的值；namespace 由 Genet API Key 绑定、提交时平台未知）；
> ③ 提交冻结键（`runner` / `version` / `input` / `spec_digest`）投影**不输出**，不会被快照冲掉。

> §4.2 的 `tasks.resolved.precheck.injected` 判据不受本节影响：`precheck.injected` 表示"平台是否注入了 pre_check runner"，与部署无关。

### 4.5 attempt 与重试（v2，取代 `retry_policy`）

```json
{ "current_attempt": 2, "attempt_max": 3 }
```

- **runner 级没有重试**（D-69）：v1 的 `retry.max_attempts` / `backoff_seconds` / `retry_on` 字段**全部取消**，
  `tasks` / `task_runners` 里不再有 `retry_policy` 列；抖动自愈由 entry 内部完成（§5.3）。
- **重试 = 整 Task 新 attempt，全量重跑含 fresh deploy**：入口 `POST /tasks/{id}/retry`；新 attempt 的
  `task_attempts.trigger='retry'`、`attempt_no = current_attempt + 1`；历史 attempt 的行与产物不覆盖。
- `attempt_no` 上限由平台配置（默认 3，§12.7）；达到上限的重试请求返回 409 `ATTEMPT_EXHAUSTED`。
- 不得复用上一次 attempt 的已部署服务：release 名按 `(task_id, attempt_no)` 派生，天然 fresh（§4.4）。

### 4.6 `tasks.secret_env` / `tasks.env`

```json
[ { "name": "ENDPOINT_API_KEY", "secret_ref": "endpoint/prod-qwen" } ]
```

环境变量是 **Task 级**的：提交时填一次，平台展开到该 Task 全部 runner 的 Job Spec（`env` / `secret_env`，
附录 B）。明文变量不强制 Secret 化（D-25 沿用）。

### 4.7 `error`（Failure，Task/attempt/runner 同构）

```json
{ "code": "RUNNER_TIMEOUT", "message": "runner 执行超过 14400 秒被终止",
  "detail": { "task_id": "t-20261110-0001", "attempt_no": 1, "seq": 3, "timeout_seconds": 14400 },
  "retryable": false }
```

`code` 只取附录 D v2 枚举（`TESTER_*`→`RUNNER_*`、`TASK_TIMEOUT`→`RUNNER_TIMEOUT`、`RUN_TOO_LARGE`→`TASK_TOO_LARGE`，
新增 `EXPORT_INVALID` / `ATTEMPT_EXHAUSTED` / `DEPLOY_FAILED` / `DEPLOY_BLOCKED`）。

### 4.8 `task_runners.executor_ref`

```json
{ "cluster": "cluster-01", "namespace": "argus", "job": "argus-t-0001-1-3" }
```

每个 runner 一个 K8s Job（幂等键 `(task_id, attempt_no, seq)`，附录 B）；Job 名派生自该三元组。

### 4.9 提交不做幂等（D-37）

| 场景 | 行为 |
|---|---|
| 同一客户端超时后重发同一份 Manifest | **创建第二个 Task**（平台不做请求去重；提交者自行取消或忽略） |
| 两次独立提交，Manifest 完全一致 | **两个 Task，都执行** |
| 是否"同一次提交" | 平台不判断，也没有 `Idempotency-Key` / 提交指纹 |

**为什么不做**：LLM 测试的等价性不由 Manifest 决定。硬件型号、驱动、HDK 版本、集群负载、被测服务部署参数等环境因素对平台透明；相同的镜像 tag 背后可能已是新代码（tag 可变），相同的 Manifest 也可能是不同的测试条件。平台既无法判断两次提交是否等价，也不应替提交者做"合并/去重"的决定（§13.1）。

**代价与配套**：重复提交会产生两个独立 Task，占用资源、产生两份报告。这是**提交者的责任**（流水线不应盲目重试提交；超时后用查询确认是否已创建）。平台侧只保证：

- 两个 Task 各自有独立 ID、独立产物目录，互不覆盖；
- 取消/清理对每个 Task 独立生效；
- 记录每个 runner 实际拉取的镜像 digest（`task_runners.image_digest`），供事后区分"同 tag 是否换了代码"。

**内部操作仍然要可重试安全**（不是接口幂等）：同一 `(task_id, attempt_no, seq)` 的 Genet 部署（release 名派生）、同一 `job_id` 的 Job 创建，重复执行不得产生第二个部署/Job。这是实现层用幂等键做的自我保护，不对调用方承诺"重复提交只跑一次"。

### 4.10 exports 落档（`task_attempts.exports_ref` 指向的形状）

```json
{
  "attempt_no": 1,
  "harvested": [
    { "seq": 1, "name": "genet-deploy",
      "keys": { "AG_SERVED_URL": "http://10.0.0.10:8000/v1", "AG_SERVED_MODEL_NAME": "Qwen3-32B",
                "AG_MODEL_PATH": "/models/Qwen3-32B", "AG_DEPLOY_REF": "arg-3f9c1a2b7d40" },
      "ref": "exports/genet-deploy-a1b2c3.exports.env" }
  ],
  "static": { "source": "service", "keys": { "AG_SERVED_URL": "http://10.0.0.10:8000/v1" } },
  "injection_order": ["static", "seq:1"]
}
```

收割按**管道线性顺序**合并注入后续 runner（§5.12）；静态值（外接模式 `service`、secrets）视为"序号 0 的导出"。
失败（退出码 ≠ 0）或 SKIPPED 的 runner 不收割；解析失败的行整体拒绝收割并判 `EXPORT_INVALID`。
凭据**不得**进入 exports（§12.4）。

---

## 5. 索引与查询模式

| 查询 | SQL 要点 | 索引 |
|---|---|---|
| Task 列表（游标） | `WHERE (submitted_at, id) < ($ts, $id) ORDER BY submitted_at DESC, id DESC LIMIT 50` | `tasks_time_id_idx` |
| Task 列表按状态 | 同上 + `status = $s` | `tasks_status_time_idx` |
| Task 详情 | 主行 + `task_runners WHERE task_id=$1 AND attempt_no=$2 ORDER BY seq`（一条 JOIN，禁止 N+1） | 主键 |
| 调度候选 | `status='queued' ORDER BY (task_id, seq)`（**串行管道：只取各 attempt 内最小非终态 seq**；不加行锁，逐候选先锁 Task，见 02 §3.8） | `task_runners_sched_idx` |
| 取端点持有者 | `SELECT ... WHERE endpoint_key=$1` | `endpoint_lease_key_idx` |
| 活跃 attempt（对账） | `task_attempts WHERE status='running'` + 该 attempt 的 `task_runners WHERE status IN ('preparing','running')` | `task_attempts_status_idx` / 主键 |
| 事件回放 | `WHERE task_id=$1 AND seq>$2 ORDER BY seq LIMIT 1000` | `state_events_task_idx` |
| 审计检索 | `WHERE at > $1 ORDER BY at DESC` | `audit_at_idx` |

**查询纪律：** 列表一律游标，不用 `OFFSET`；详情页禁止 N+1（Task 详情用一条 JOIN 取 runner 摘要）；`SELECT *` 不用。

---

## 6. 约束与不变量的分工

| 不变量 | DB 强制 | 代码强制 |
|---|---|---|
| 状态取值合法 | CHECK | 转移表 |
| 终态不可逆、转移合法 | — | Kernel |
| 至多一个活跃 attempt | 部分唯一索引 | — |
| `skipped` 必有 reason | CHECK | — |
| `queued` 必带 `waiting_reason` | — | 调度守卫（§6.9，D-28） |
| 事件 seq 唯一 | UNIQUE | Kernel 分配 |
| 事件 seq 连续 | — | 一致性任务 |
| 每 Task runner 数 ≤ 200 | — | 提交校验（`TASK_TOO_LARGE`，§12.7） |
| attempt 数 ≤ 上限（默认 3） | — | `POST /tasks/{id}/retry` 校验（409 `ATTEMPT_EXHAUSTED`） |
| exports key 无重复、`consumes` 闭合 | — | 提交校验（§5.12、§10.1） |
| Runner 版本不可覆盖 | PK（name,version）+ `content_sha` 比对 | 启动同步（`RUNNER_VERSION_PINNED`） |
| runner 执行与 Job 一一对应 | `job_id UNIQUE` | 执行层 |
| deploy/clean 角色仅内置 | — | 注册校验（用户目录声明 `role: deploy|clean` 一律拒绝，§5.1） |

---

## 7. 迁移策略

| 阶段 | 规则 |
|---|---|
| 版本管理 | `golang-migrate`，`NNNN_name.up.sql/.down.sql`；只前进，down 仅供本地 |
| 兼容 | expand（加表/加列/放宽 CHECK）与 contract（删列/收紧 CHECK）**分两个发布**；回滚镜像不需要回滚库 |
| 索引 | 大表索引用 `CREATE INDEX CONCURRENTLY`（迁移里单独文件、非事务） |
| 回填 | 大字段回填用后台任务（游标分批 1000 行），不进迁移事务 |
| 枚举 | 新增状态：先扩 CHECK → 发布代码 → 稳定后再考虑收缩 |
| 执行 | Helm pre-upgrade hook Job 执行 `argusd migrate up`；多副本不得并发迁移 |
| 校验 | 启动时检查 `schema_migrations` 与二进制期望版本一致，不匹配拒绝启动 |

初始迁移建议：`0001_init`（全部表）、`0002_indexes`（并发索引）、后续按需。v1→v2 的表更名
（`runs`→`tasks`、`tasks`→`task_runners`、`attempts`→`task_attempts`、`testers`→`runners`）按
expand/contract 两段式：先建新表双写，历史数据迁移脚本批量改写，稳定后删旧表。

---

## 8. 保留、容量与清理

| 数据 | 保留 | 清理方式 |
|---|---|---|
| `tasks` / `task_attempts` / `task_runners` | 与产物同期（默认 30 天，可配，D-33） | 按 Task 级联删除（`task_attempts` / `task_runners` / `state_events` 级联） |
| `state_events` | 同 Task | 随 Task 删除；`events.jsonl` 是永久副本（文件保留期同产物） |
| `artifacts` | 可重建 | Task 删除时按 `task_id` 清索引；文件由 retention sweeper 删目录 |
| `audit_log` | 365 天（合规） | 定时归档，不随 Task 删除 |
| `runners` | 永久 | 不删；`orphaned` 标记（`registry.Store.MarkRunnerOrphaned` 落库，重启不丢，§5.6.1） |
| `deploy_yaml_entries` / `deploy_yaml_versions` | 永久 | 不物理删除：条目归档（`archived_at`）；已发布过的版本永久不可变，仅最新未发布草稿可原地修改或丢弃（D-99；丢弃唯一草稿版本 = 归档条目）；发布态（D-92）只改 `published_version` 指针，历史版本与审计保留 |
| `skills` / `skill_versions` | 永久 | 已发布版本永久保留；仅最新未发布草稿可修改 / 丢弃，唯一未发布草稿 v1 丢弃会删除草稿 Skill（已发布行 / 版本无物理删除）；`skills.seq` 使用数据库序列，删除后不复用（迁移 0020） |

容量估算（P0，日 100 Task、单 Task 5 runner、attempt 均值 1.2）：

| 表 | 行数/年 | 估算 |
|---|---|---|
| tasks | 3.6 万 | 每行 ~2KB（manifest/resolved/deploy），约 72MB |
| task_attempts | ~4.4 万 | 每行 ~0.3KB，约 13MB |
| task_runners | ~22 万 | 每行 ~1KB，约 220MB |
| state_events | ~250 万 | 每行 ~0.4KB，约 1GB |

> `state_events` 是最大表；超过 5000 万行时按 `task_id` 哈希分区或改归档表，属 P1。

---

## 9. 启动与种子数据

| 数据 | 来源 | 规则 |
|---|---|---|
| Runners | 镜像内 `/app/runners` | 启动扫描 + 校验（只认根目录 `runner.yaml`，§5.5）；有错拒绝启动（K-3）；同版本内容变化拒绝启动（`RUNNER_VERSION_PINNED`）；目录消失的版本标 `orphaned`（`registry.Store.MarkRunnerOrphaned`） |
| 内置 service-deploy / service-clean / endpoint-probe | 随平台发版 | 不接受运行时上传（§12.1） |
| Clusters / Profiles | Helm values 首次 seed + admin API 维护 | values 只做首次插入，之后以库为准（开发/验收环境种子：`cluster-01` + `k8s-npu`，D-42） |
| 试点 Skill（D-91） | 二进制内嵌 `seeds/skills/*.md` | `skills` 表为空时播种两份**已发布** Skill：`genet-deploy`、`aisbench-acc-perf-sla`；部署 YAML 库为空时同时补一份最小 values 模板 `dye_seed_genet_minimal`（供 Skill 的 `deploy_yaml` ref 引用；D-92 起播种时显式发布 v1）；表非空不覆盖 |
| Secret 引用 | admin API 登记 | 只存 `namespace/name/key`，不存值 |
| 平台配置 | 环境变量 / ConfigMap（`AG_*`） | 不落库；见 05 §4 |

---

## 10. 常用查询示例

```sql
-- 调度器取候选（串行管道：每个活跃 attempt 取 seq 最小的非终态 runner；短事务；不加行锁）
SELECT tr.task_id, tr.attempt_no, tr.seq, tr.endpoint_key, tr.endpoint_exclusive
  FROM task_runners tr
 WHERE tr.status = 'queued'
   AND tr.seq = (SELECT min(p.seq) FROM task_runners p
                  WHERE p.task_id = tr.task_id AND p.attempt_no = tr.attempt_no
                    AND p.status IN ('pending','queued'))
 ORDER BY (SELECT t.submitted_at FROM tasks t WHERE t.id = tr.task_id), tr.seq
 LIMIT 50;

-- 逐候选：先锁 Task（统一 Task → runner 顺序，防与取消/abort 死锁）
SELECT id FROM tasks WHERE id = $task_id FOR UPDATE;

-- Task 详情 + 最新 attempt 的 runner 摘要（一条 JOIN，避免 N+1）
SELECT t.*, coalesce(jsonb_agg(jsonb_build_object(
         'seq', r.seq, 'name', r.name, 'role', r.role, 'status', r.status,
         'exit_code', r.exit_code, 'error_code', r.error_code)
       ORDER BY r.seq) FILTER (WHERE r.seq IS NOT NULL), '[]') AS runners
  FROM tasks t LEFT JOIN task_runners r
    ON r.task_id = t.id AND r.attempt_no = t.current_attempt
 WHERE t.id = $1
 GROUP BY t.id;

-- 一致性：Task 终态但仍有非终态 runner（应为 0）
SELECT t.id FROM tasks t JOIN task_runners r ON r.task_id = t.id
 WHERE t.status IN ('succeeded','failed','service_unavailable','canceled')
   AND r.status NOT IN ('succeeded','failed','skipped','canceled')
 GROUP BY t.id;
```

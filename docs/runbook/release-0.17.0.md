# Argus v0.17.0

这一版的主题是 **可版本化 Skill 库、Genet 结构化部署表单重做，以及运行时归因与检索修复**。
平台新增 Skill 库与草稿版本编辑体验（D-91～D-101），部署 YAML 库与 Skill 库统一发布/草稿工作台；
Genet 结构化部署表单改为「方案导航 + 角色页签」并补上存储挂载、可见标签与 PD 分离默认示例；
运行侧修复 OOMKilled / SLA 不可判定归因、retry release 名漂移、exports 公开参数误拦、
Runner 终态产物即时索引、genet-deploy 排队后等待上限，并补上输入约束、资源覆盖、跨分页搜索与窄屏列表。

## 镜像

完整镜像清单（平台 + 全部 Runner，含本次 run 实测 index digest）由 release.yml 自动生成，
见 GitHub Release v0.17.0 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（2 个；镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| aisbench-sla | 0.8.6 → **0.8.7** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.8.7` |
| genet-deploy | 1.0.22 → **1.0.24** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.24` |

其余 10 个 Runner（agentx 1.0.25、aisbench-acc 3.0.4、aisbench-perf 3.0.4、
aisbench-prefix 0.3.2、endpoint-probe 1.0.9、evalscope-acc 1.0.1、exist-deploy 1.0.9、
genet-clean 1.0.8、mock-deploy 1.2.11、sleep 1.0.2）版本不变，镜像随本版 tag 按各自
`runner.yaml.version` 构建。

## 1. Skill 库与草稿版本体验（D-91～D-101，#407）

- 新增可版本化 **Skill 库**：列表 / 详情 / 新建 / 发布 / 废弃，按 Runner、类型、标签、关键字与关联对象检索；
  Runner 目录、提交校验失败提示与相关 Drawer 展示 `related_skills`（仅已发布摘要）。
- 按 Agent Skills 规范支持多文件包：`SKILL.md`（frontmatter + Markdown）+ `scripts/`、`references/`、
  `assets/` 等文本或二进制附件；支持 ZIP / 文件夹导入、ZIP 下载、版本历史、单文件预览与安装 Prompt；
  单包技术上限 10 MiB（`SKILL.md` 200 KiB），Skill 写请求上限 20 MiB，其余 API 仍为 1 MiB。
- 生命周期 `draft → published → deprecated`：发布过的版本永久不可变；只有最新且从未发布过的草稿可
  `PUT` 原地修改或 `DELETE` 丢弃（Skill 唯一草稿 v1 丢弃删除草稿条目；部署 YAML 条目的唯一草稿 v1 丢弃则归档）；
  支持回滚发布旧版本与重新发布废弃 Skill；`has_unpublished_candidate` 由最新版本是否锁定派生。
- 部署 YAML 库与 Skill 库共用 `LibraryWorkbench`（列表、详情抽屉、版本切换、发布、归档 / 废弃、草稿操作）；
  新增 Skill 全页新建 / 编辑页 `/skills/new`、`/skills/:skillId/edit`。
- 新增只读 Agent 面 `/skills/published*`（草稿 / 废弃 / 未发布候选不可见），CLI `argus skills` / `argus skill`
  与 MCP `argus_list_skills` / `argus_get_skill` / `argus_get_skill_file` 只读已发布版本，支持二进制附件原始字节输出。
- 新迁移：`0014_skill_library.sql`、`0015_deploy_yaml_publish.sql`、`0016_skill_package_files.sql`、
  `0017_skill_draft_version_edit.sql`、`0018_deploy_yaml_draft_version_edit.sql`、
  `0019_skill_simplify_and_binary.sql`、`0020_skill_seq_sequence.sql`。

## 2. Genet 结构化部署表单重做（#406）

- `genet-deploy` 的 `uc-stack-v3` 结构化输入改为「方案导航 + 角色页签」：左侧方案关系与角色列表，
  右侧按「运行与镜像 / 存储挂载 / 启动与文件 / 计算资源 / Pod 设置」分区；窄面板页签切换为下拉。
- 核心控件均有可见标签并与控件关联；顶部摘要给出提交前提示（可点击定位）、默认收起的「怎么填」与
  「查看生成的 YAML」；requests / limits 合并成对齐资源表，新增行与已有行同列宽；资源键候选改用站内 Combobox。
- 新增「存储挂载」页签：覆盖 `roles[].storage` 的七种卷来源（emptyDir / hostPath / nfs /
  persistentVolumeClaim / dynamicPVC / staticPVC / csi）常用字段；只写真正改动的键，保留未改动字段的
  原值与类型（包括显式空串、数字、空数组、`readOnly: false`）；未知来源 / 参数留给通用字段树。
- `genet-deploy` 1.0.24：默认 `placeholder` 换成 PD 分离模板（prefill + decode + proxy，UCM），
  decode `engine_id=1`；`environment.queue` 一句改为「由 Genet 按独占池注入」，移除缺 queue 的提交前提示；
  values 预检在角色自己声明 `huawei.com/Ascend910` 时不再误报“未声明加速卡”。

## 3. 运行时归因与稳定性

- **OOMKilled 独立归因与 SLA 不可判定**（#402）：运行中容器 OOM 杀归新错误码
  `EXECUTOR_OOM_KILLED`（502 / 可重试，提示调大 `resources.memory`）；`aisbench-sla` 0.8.7
  区分「SLA 阈值不满足」与「执行异常 / 指标无数据」，后者给 `preflight_unevaluable` /
  `unevaluable` 并指向点日志，不再输出放宽 SLA 的误导提示。
- **retry release 名漂移**（#398）：`RetryTask` 按新 attempt 刷新 `tasks.deploy.release_name`；
  旧 attempt 的延迟 / 收尾 deploy-state 归档不再回写污染当前摘要。
- **exports 凭据保护**（#399）：按执行记录冻结的 Runner env 声明豁免 `secret: false` 的公开参数，
  不再误拦 deploy 接入参数；`secret: true` 或未声明 env 仍拒绝。
- **Runner 终态即时产物索引**（#393）：Runner 进入终态后增量索引本 Runner 产物，Task 运行中
  已完成 Runner 的 `/artifacts` 可见；exports 按 path 去重，增量 / 全量索引按 Task 串行化。
- **genet-deploy 排队完成后的就绪等待上限**（#396）：新增 `AG_DEPLOY_POST_QUEUE_TIMEOUT`
  （秒，默认 3600；`0`/`off` 关闭），仅在实际观测到任务级队列 `running/completed` 后计时；
  超时归 `DEPLOY_BLOCKED / post_queue_not_ready`；总窗口 `AG_DEPLOY_TIMEOUT` 仍优先。
- **Harbor 缺失仓库归因**（#397）：项目存在但 artifacts / 仓库元数据被 401/403 掩码时归
  `not_found`「仓库不存在或当前账号无权访问」，不再提示检查凭据；明确 404 仍为仓库不存在。

## 4. 提交校验、资源覆盖与检索体验

- **deploy / 显式 precheck 输入校验**（#392）：`input_cardinality` 校验覆盖 `task.deploy.input`
  与显式 `task.precheck.input`，`dry_run` 与正式提交一致返回 400 / `TOO_MANY_RECORDS` / 行号。
- **runner 行资源覆盖**（#401）：Manifest 的 `runners[].resources` 可临时提高 `cpu` / `memory` / `shm`
  （K8s quantity 比较，只升不降；`shm` 不超过合并后的 `memory`；未声明 `shm` 下界 64Mi；不支持 GPU 覆盖），
  合并结果冻结进 `resolved.runners[].resources` 供 Job 渲染；同步设计 / OpenAPI / Web 类型。
- **Task 跨分页搜索**（#400）：`GET /api/v1/tasks` 与 `/tasks/facets` 新增 `q`（Task ID / name /
  submitted_by 不区分大小写字面子串，最长 200 字符），与筛选、分页正交；Web 搜索改为服务端并加防抖。
- **窄屏 Task 摘要卡**（#403）：概览 Task 列表在 `<1280px`（含 390 / 768 / 1024 / 1100）使用摘要卡列表，
  保留名称 / ID / 状态 / 进度 / 提交人 / 时间 / 耗时与状态 / 提交人筛选；`≥1280px` 桌面宽表恢复。
- **弹窗编辑器高度**（#395）：YAML / JSONL 编辑器在弹窗内撑满可用高度，行内仍保留 autogrow 与 50vh 上限。

## 升级注意

1. **Helm chart 0.16.0 → 0.17.0**；`server` 与 `mockLlm` 的 `tag` 跟随 `0.17.0`，`digest` 保持为空（按 tag 部署）。
2. **数据库**：本版新增迁移 `0014`～`0020`（Skill 库表、部署 YAML 发布态、Skill 多文件包、草稿 `locked`、
   附件 `bytea`、Skill 序列）。`0015` 会把既有部署 YAML 条目的 `published_version` 回填为
   `latest_version`；之后追加的新版本默认是未发布候选，需显式 `POST /deploy-yamls/{id}/publish` 才生效。
3. **Runner**：`genet-deploy` 1.0.22 → **1.0.24**，`aisbench-sla` 0.8.6 → **0.8.7**；其余 Runner 版本不变。
   `genet-deploy` 新增默认 3600 秒的 `AG_DEPLOY_POST_QUEUE_TIMEOUT`（`0`/`off` 可关闭），部署模板不再要求
   写 `environment.queue`（由 Genet 按独占池注入）；请在部署环境使用本版构建的 Runner 镜像。
4. **Manifest / API 行为变化**：
   - `task.deploy.input` 与显式 `task.precheck.input` 现在按 Runner 的 `input_cardinality` 校验；
     声明 `single` 的 deploy 等若有多条有效记录，`dry_run` 与正式提交都会返回 400 `TOO_MANY_RECORDS`。
   - 新增错误码 `EXECUTOR_OOM_KILLED`（502 / 可重试）；`aisbench-sla` 的执行异常 / 指标无数据改为
     `RUNNER_NONZERO_EXIT` + `detail.tool_status=preflight_unevaluable|unevaluable`，不再归
     `SLA_PRECHECK_FAILED` / `SLA_NO_FEASIBLE_CONCURRENCY`；依赖旧码的告警 / 看板需同步。
   - `GET /api/v1/tasks` 与 `/tasks/facets` 新增 `q` 参数（向后兼容）；提交页的 `deploy_yaml_version`
     URL 参数现已忽略，始终读取当前已发布版本；Skill 库与部署 YAML 列表 / 详情响应新增
     `has_unpublished_candidate`，Skill 文件接口新增 `encoding`（二进制 base64）。
   - Skill 写请求（`POST /skills`、`POST /skills/import`、`POST /skills/{id}/versions`、
     `PUT /skills/{id}/versions/{v}`）上限为 **20 MiB**，其余 API 仍为 **1 MiB**；Skill 单包技术上限仍为
     **10 MiB**（`SKILL.md` 200 KiB）。
   - `genet-deploy` 默认 `placeholder` 换成 PD 分离模板，且 `environment.queue` 不再必写；
     `AG_DEPLOY_POST_QUEUE_TIMEOUT` 到期会提前结束部署等待阶段（服务 ready 后测试 / clean 不受影响）。
5. **Web / Agent**：新增 Skill 库菜单与 `/skills/new`、`/skills/:id/edit` 页面；部署 YAML 库支持最新未发布
   草稿原地编辑 / 丢弃；CLI / MCP 新增 Skill 只读查询（只读已发布面，草稿与废弃不可见）。

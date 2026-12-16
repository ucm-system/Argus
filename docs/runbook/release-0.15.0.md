# Argus v0.15.0

这一版集中升级**日志阅读、部署等待与集群资源观测**，并把 Task 列表与集群概览拆成两个页面：
日志工作台支持主题/字号/换行/行号/筛选/ANSI/未读提示，服务 Pod 页签改为可读短名；
部署等待卡展示任务级 Volcano 队列状态与 Pod 阶段；资源池覆盖 CPU、内存、GPU/NPU 与
按节点独立计算的水位矩阵。同时全局精简用户可见文案、升级用户头像库，并合入部署 YAML
库选择器的分组筛选与操作按钮可见性改进。

## 镜像

完整镜像清单（平台 + 全部 Runner，含实测 index digest）由 release.yml 自动生成，见 GitHub Release
v0.15.0 的「镜像清单」段——清单是机器事实，runbook 不手工维护 digest 表。

本版 **Runner 版本变化（11 个，镜像随本版 tag 重建）**：

| Runner | 版本 | 镜像 tag |
| --- | --- | --- |
| agentx | 1.0.21 → **1.0.22** | `ghcr.io/ucm-system/argus-runner-agentx:1.0.22` |
| aisbench-acc | 3.0.0 → **3.0.1** | `ghcr.io/ucm-system/argus-runner-aisbench-acc:3.0.1` |
| aisbench-perf | 3.0.0 → **3.0.1** | `ghcr.io/ucm-system/argus-runner-aisbench-perf:3.0.1` |
| aisbench-prefix | 0.3.0 → **0.3.1** | `ghcr.io/ucm-system/argus-runner-aisbench-prefix:0.3.1` |
| aisbench-sla | 0.8.3 → **0.8.4** | `ghcr.io/ucm-system/argus-runner-aisbench-sla:0.8.4` |
| endpoint-probe | 1.0.7 → **1.0.8** | `ghcr.io/ucm-system/argus-runner-endpoint-probe:1.0.8` |
| exist-deploy | 1.0.6 → **1.0.8** | `ghcr.io/ucm-system/argus-runner-exist-deploy:1.0.8` |
| genet-clean | 1.0.6 → **1.0.7** | `ghcr.io/ucm-system/argus-runner-genet-clean:1.0.7` |
| genet-deploy | 1.0.17 → **1.0.21** | `ghcr.io/ucm-system/argus-runner-genet-deploy:1.0.21` |
| mock-deploy | 1.2.8 → **1.2.10** | `ghcr.io/ucm-system/argus-runner-mock-deploy:1.2.10` |
| sleep | 1.0.0 → **1.0.1** | `ghcr.io/ucm-system/argus-runner-sleep:1.0.1` |

## 1. 日志阅读工作台

- 新增日志阅读控件：三套主题、字号 11–20、自动换行、行号、筛选、ANSI 解析、暂停跟随与
  未读计数；阅读偏好保存在 localStorage，Runner 与 Pod 日志共用。
- 服务 Pod 日志页签、工具栏日志名、gap/分段标题隐藏 `arg-<随机串>[-用户名]-` 前缀，显示
  `mock-llm-0` 这样的服务后缀；完整 Pod 名仍用于 hover、aria-label、请求和下载文件名。
- 精简部署日志空态与错误提示；原始 `collector_error` / 容器 `log_error` 折叠到「查看诊断信息」。
- 修复空日志占位丢行、Runner 日志回退只读自身 `deploy.log`、终态缺失日志不可重试的
  `stream_absent`、containerd 错误文本误当日志等问题。

## 2. 部署等待与摘要

- Task 级 Volcano 队列状态：genet-deploy 1.0.21 读取 `/api/open/queue` 与
  `/api/open/queue/services`，写入队列名、池类型、状态、位次、等待原因、等待秒数、
  总排队数、PodGroup 与 conditions；旧 Genet 缺端点时只保留全局水位，不伪造位次。
- 任务页 / 摘要 / 执行信息展示调度等待卡，覆盖排队、请求受理、Pod 调度/启动、就绪收尾等阶段；
  移除重复的日志页等待卡与多重黄色竖条。
- 部署成功摘要只保留结论和「查看部署日志」入口，删除重复的后续步骤与 `exports.env` 说明；
  执行事件改为外层一次「展开 / 收起」，展开后直接显示全部事件，不再二次折叠或内嵌滚动。
- 修复部署取消归因被通用 SIGTERM 快照覆盖、导出变量污染、未填 `model_name` 且 `/models`
  多模型时 SIGPIPE 静默退出（exists/mock-deploy 1.0.8/1.2.10）。

## 3. 集群概览与资源池

- Task 列表与集群概览拆成两个页面，侧栏中「集群概览」紧跟「Task 列表」；集群概览包含资源池、
  集群状态、平台并发名额、Volcano 队列与排队中的 Runner。
- 资源池设备卡与队列卡同高对齐；服务列表与阻塞原因直接展开，不再折叠。
- 资源池不再只有加速卡：后端聚合队列里所有参与调度的资源（CPU=millicores、内存=bytes、
  GPU/NPU=count、Genet 份额单独显示），前端统一格式化为核 / GiB / 张；未知仍是 `—`。
- 新加速卡型号（如 `huawei.com/Ascend910C`、`Ascend950`）按资源键自动生成卡片，无需改枚举。
- 新增按节点独立计算的「节点资源」矩阵：每行一个节点、每列一类资源，单元格显示单节点
  `可用 / 总量` 与使用率；Used 只统计已调度到该节点且仍占资源的 Pod requests，
  终态 Pod 不计；Pod 请求未知时保持 `-1`，不冒充 0。
- `/api/v1/pool` 新增 `nodes.items[].resources[]`（total/used/available/group/unit）以及
  `DeviceView.group/unit`；OpenAPI 与前端类型已同步。

## 4. 体验、文案与头像

- 部署 YAML 库选择器（PR #359）：按模型分组，支持模型 / 框架 / UCM / 机型四维筛选、
  多关键字搜索、动态计数与空态；提交页入口、填入按钮与「跳过」按钮改为带边框样式。
- 全局精简用户可见文案：错误说明、部署摘要、资源池降级、提交/管理/令牌/部署 YAML 库等；
  移除重复解释，保留必要风险、下一步与按需诊断。
- 服务 Pod 日志短标签、执行事件单层展开、资源池空态等文案同步收口。
- 用户头像扩充为 32 种形状 × 31 色 × 7 表情 × 4 眼型 = 27,776 种确定性组合，去掉所有
  棕色/土黄色；同一用户同一天稳定、跨天轮换。
- 所有 Runner 的 `runner.yaml` 面向用户描述做精简并同步升版本。

## 升级注意

1. **chart 版本 0.14.2 → 0.15.0**。server 与 mockLlm 的 `tag` 跟随 0.15.0（`digest` 保持空，按 tag 部署）。
2. **Runner 全部升级**：上表 11 个 Runner 均随本版 tag 重建，按各自版本 tag 拉取新镜像；
   平台与 Runner 建议同时升级（旧 Runner 不含队列任务级状态与最新的日志/导出修复）。
3. **页面与导航变化**：`/` 现在是 Task 列表；`/clusters` 是集群概览（资源池 + 集群 + 队列）；
   侧栏「集群概览」在 Task 分组中；旧 `/runs`、`/tasks` 兼容链接仍跳转到 Task 列表。
4. **API 行为**：`/api/v1/pool.devices[]` 现在包含 CPU、内存、加速卡和份额，并新增
   `group` / `unit` 字段；`nodes.items[]` 为按节点独立计算的分资源水位。旧的只读取加速卡的
   集成需要忽略新增资源类型；未知值仍为 `-1`。
5. **数据库**：本版无新增迁移。

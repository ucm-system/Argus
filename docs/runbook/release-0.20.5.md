# Argus v0.20.5

主题：**前端云端主题质感重绘（等比 cover 背景 + 真磨砂玻璃 + 保留原生字标）、日志工作台一体化（级别快筛 / 关键词高亮 / 错误告警着色）与进度可视化升级（分段步骤条 / Runner 进度卡 / 多段任务进度），并补齐三张同画风场景插画。**

## 镜像

- 平台/Chart **0.20.5**；`argus-server:0.20.5`、`argus-web:0.20.5`、`argus-mock-llm:0.20.5`、`argus-swe-bench-service:0.20.5` 随本次 tag 构建（平台镜像另带 `:sha-<12>`）。
- Runner 版本与 0.20.3 相同（各 Runner 仍按自己的 `runner.yaml.version` 打 tag，随本次 tag 一并构建），本次无 Runner 版本变化。
- 完整镜像清单（平台四件 + 全部 Runner）以 GitHub Release v0.20.5 的「镜像清单」段为准，digest 不手改。

## 主要变更

### 前端云端主题与磨砂玻璃材质（PR #453）

- 重绘浅/深同构图云空背景（`bg-light.webp` / `bg-dark.webp`，无内嵌字标与静态人物），背景由 `100% 100%` 改为 `background-size: cover` 等比铺满，非 1.86:1 比例下不再拉伸变形；移除窄屏上下两段截断 hack。
- 侧栏、顶栏、卡片接入 `backdrop-filter` 磨砂玻璃与顶部高光发丝线；恢复侧栏原生可点击 `Argus` 品牌字标；动态看板娘统一落位右下角，不再与背景人物冲突。
- 关闭云端背景时所有令牌、阴影与原生外观原样恢复，动态看板娘开关保持独立。

### 日志预览工作台升级（PR #453）

- `LogViewer` 与 `DeployLogsPanel` 把工具条、筛选条与终端正文收拢为一体化工作台外壳。
- 新增按需出现的错误/告警级别快筛胶囊（0 条时不占位）、关键词匹配高亮（`mark.log-match`）、错误/告警行左色带与柔和底色、行 hover 与行号列分隔线；修复行首时间戳与正文粘连、全局滚动条圆角及深色终端滚动条配色。
- 级别快筛与关键词筛选可叠加，清空筛选同时复位级别；筛选只影响展示，复制全文与下载原始 `.log` 仍走原始数据。

### 进度与执行状态可视化升级（PR #453）

- `TaskWorkspace` 结论卡新增分段步骤进度条（按 Runner 状态着色，hover 看名称/状态/耗时，点击直达对应步骤）；点击热区 32px、视觉条保持 8px（PR #453 评审修复，满足 ui-audit 可点目标下限）。
- `RunnerProgressCard` 升级为 `h-2` 轨道、运行中柔和流光（尊重 `prefers-reduced-motion`）、完成态成功绿与对勾图标，原始统计收进独立等宽信息槽。
- `TasksTable` 进度列升级为多段比例进度条（成功/失败/跳过取消/活跃）；`DeployWaitCard` 调度阶段节点轨道升级；`ClustersPage` 并发水位条加粗。

### 场景插画与空态清理（PR #453）

- 新增 3 张与 `argus-assistant.webp` 同画风的透明 WebP 插画（`empty-ready.webp`、`empty-search.webp`、`empty-waiting.webp`），接入 `EmptyState`、`NotFoundPage`、`TasksTable`、`RunnersPage`、`RunnerResultPanel`、`ClustersPage` 与资源池空态。
- 收口模板感虚线空态框，移除 `DeploySummary` 冗余眉题。

## 验证

- PR #453：web 类型检查 / 构建 / 文案质量门禁 / Playwright（mock，72/72）通过；go build/vet/test、契约、Helm lint/渲染、kind 清单渲染、release PR 构建验证全部通过。
- 评审修复（点击热区 32px）后：`pnpm typecheck`、`pnpm build` 本地通过，PR CI 重新全绿。
- release PR 已运行 Helm lint / 渲染（生产示例与 kind values）。

## 升级注意

- 升级 Chart 到 **0.20.5**，使用 `argus-server` / `argus-web` / `argus-mock-llm` / `argus-swe-bench-service` 的 `0.20.5` 镜像；digest 默认留空、按 tag 部署，需要钉 digest 时从 GitHub Release v0.20.5 镜像清单取值。
- 本版仅前端展示层变化，无数据库迁移、无 API 变化、无 Runner 版本变化；平台镜像不含 `:latest`。
- 云端主题默认开启；用户仍可在用户菜单中独立关闭背景与动态看板娘。新增前端静态资源（`/illustrations/*.webp`、`/theme/argus-sky/bg-*.webp`）随 `argus-web` 镜像内置，无需额外挂载。

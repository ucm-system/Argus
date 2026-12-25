# Argus Web

Argus 的前端（控制台）。规格来源：**接口以 `server/api/openapi.yaml` 为准**（唯一机器契约），
实现方案 `design/impl/web-and-delivery.md`，视觉规格 `docs/research/shadcn-visual-specs.md`。

## 技术栈

| 关注点 | 选型 |
|---|---|
| 构建 | Vite 7（`build.target=chrome110`，产物 `dist/`，由 server `go:embed`，别改路径） |
| 框架 | React 19 + TypeScript 5.9（`strict` + `noUncheckedIndexedAccess`） |
| 样式 | Tailwind CSS v4（`@tailwindcss/vite`），语义 token 在 `src/index.css` 的 `@theme` 里 |
| 组件 | shadcn/ui New York 风格手写基元（`src/components/ui/`），交互底座用 Radix（dialog / popover / select / tooltip / dropdown-menu） |
| 路由 | react-router 7（`BrowserRouter`，路由级 `lazy` 拆包） |
| 图标 | `lucide-react` |
| 表格 | `@tanstack/react-table`（只用表格模型；分页 / 筛选全在服务端） |
| 编辑器 | CodeMirror 6（YAML / JSONL 语法高亮与按行标错）、`yaml` |
| 提示 | sonner（toast） |

## 命令

```bash
pnpm install
pnpm dev        # http://127.0.0.1:5173（strictPort；/api 代理到控制面，默认 8080）
pnpm build      # tsc -b && vite build → dist/
pnpm typecheck  # 只跑 tsc -b
```

测试与审计（都走 mock，不依赖后端）：

```bash
pnpm run test:fast                             # PR 门禁快档（CI 同款；清单见 package.json）
pnpm run test                                  # 全量（夜间 web-regression 同款；自动起 dev server）
node tests/ui-audit.mjs                        # UI 规范审计：P0 > 0 退出码 1（需先 pnpm dev）
UI_AUDIT_PHASE=before node tests/ui-audit.mjs  # 改前基线 → .data/ui-audit/before/
DEMO_BASE=http://127.0.0.1:8133 node tests/layout-audit.mjs   # 外壳坐标 DOM 实测（先 build 再 preview）
```

门禁分层：**PR 上只跑快档**（主流程冒烟 / 角色矩阵 / 请求契约 / 提交写路径 / 深链与命令面板 / 版面纪律 /
外壳结构不变量——`package.json` 的 `test:fast` 是唯一清单）；全量回归由 `.github/workflows/web-regression.yml`
每天夜间 + main push + 手动触发跑，不阻塞 PR。快档漏掉、夜间抓到的回归照样要修。

真后端用例（`tests/real-api.spec.ts`，需控制面可访问）：

```bash
VITE_USE_MOCK=0 TESTPLANE_BACKEND=http://127.0.0.1:8080 pnpm exec playwright test tests/real-api.spec.ts
```

## 环境变量（`.env.local`，参考 `.env.example`）

| 变量 | 默认 | 说明 |
|---|---|---|
| `VITE_USE_MOCK` | `0` | `0` 打真实后端（**默认，别改**：dist 会被 go:embed 进二进制）；`1` 用 `src/api/mock.ts` 的假数据，只在 `.env.local` 里开 |
| `VITE_API_BASE` | `/api/v1` | 接口前缀（07 §1） |
| `VITE_DEV_USER` | `dev` | dev 鉴权的默认 Bearer subject |
| `TESTPLANE_BACKEND` | `http://127.0.0.1:8080` | **仅 vite dev 用**：`server.proxy` 的目标 |

mock 模式用 `localStorage['argus:mock-role']`（`viewer` / `operator` / `admin`）注入角色。

## 目录

```text
src/
├── api/            # client（fetch / 错误归一 / 鉴权头）、contract（Api 接口）、real、mock（种子数据 + 事件模拟）、
│                   # normalize、sse（fetch 流）、types（按 openapi 手写的契约类型）、auth（登录态 / 角色）
├── components/
│   ├── ui/         # 基元：button card badge tag input table data-table pagination facet-filter segmented tabs
│   │               #     dialog drawer toast skeleton states copy-button markdown-view yaml/jsonl-editor
│   │               #     + shadcn/（sidebar / sheet / tooltip / separator）
│   └── app/        # 外壳（AppShell / AppSidebar / SiteHeader / CommandMenu）、页面块（PageHeader / KpiCard /
│                   #     TasksTable / TaskResultView / RunnerResultPanel / LogViewer / DeployLogsPanel / EventTimeline /
│                   #     RunnerDrawer / RunnerParamForm / RunnerStructuredInput / RunnerInputEditor / DeployYamlInput / ArtifactViewer / FormErrorSummary / StatusBadge）
├── hooks/          # useAsync（三态数据）useInterval（可见时才轮询）useTaskEvents（SSE）useLogTail useFollowScroll
│                   # useIdentity useDebouncedValue use-mobile
├── lib/            # status（状态 → 中文 / 语义色 / 进度口径）error-copy（错误码 → 人话）roles utils artifact-groups …
└── pages/          # dashboard task-detail submit runners clusters admin file-viewer docs api not-found
```

## 路由

| 路由 | 页面 | 数据 |
|---|---|---|
| `/` | 概览：KPI 四卡（由 `/tasks` + `/runners` + `/queue-status` 现算）+ 排队摘要 + **全量 Task 表**（真分页 + 表头列筛选，条件全在 URL） | `GET /tasks`、`/tasks/facets`、`/queue-status` |
| `/tasks/:id` | Task 详情：终态默认「结果」（结论 + 主动作 + runner 结果 + 产物），「执行细节」= 执行概览（统计条 + 管道时间线）/ 部署 / runner 详情 / 事件 | `GET /tasks/{id}`、`/tasks/{id}/deploy`、`/attempts/{n}/runners/{seq}/logs`、`/events`(SSE)、`/events/history`、`/artifacts` |
| `/tasks/:id/file?path=&attempt=&seq=` | Task 上下文里的**文件弹窗**（JSON / CSV / HTML sandbox / 文本）；URL 可分享，关闭回到该 Task | `/files?path=` |
| `/submit` | 提交 Task：① 服务来源（平台部署 / 已有服务）② 测试配置 ③ 高级配置 ④ sticky 提交检查 | `GET /runners`、`POST /tasks?dry_run=true`、`POST /tasks` |
| `/runners` | Runner 目录（按 name 聚合，历史版本折叠）；`?open=<name>` 打开详情抽屉 | `GET /runners`、`GET /runners/{name}` |
| `/clusters` | 集群与队列：集群 / 平台槽位 / Volcano 队列 / 排队中的 runner（只读，viewer 可见） | `GET /clusters`、`GET /queue-status` |
| `/admin` | 管理台（**仅 admin**）：Profiles / Clusters / Mounts / Secrets / Audit | `/profiles`、`/admin/*`、`/audit` |
| `/docs` `/api` | 站内文档、API 参考（侧栏底部入口） | 静态内容 + `openapi.yaml` |
| `/runs…` `/testers` `/endpoints` `/tasks/:id/report` | v1 兼容重定向到对应 v2 路由 | — |

## 交互与快捷键

| 能力 | 行为 |
|---|---|
| 详情页深链 | `?tab=result\|detail`、`?attempt=N`、`?node=runner:N` 三个参数**只记录用户显式的选择**，等于缺省值时不出现在 URL 里（刚打开永远是干净的 `/tasks/:id`）。页签切换 push（后退回上一页签），节点 / attempt 用 replace。非法值静默回退并从 URL 清掉 |
| 文件弹窗返回 | 站内打开 → 关闭回到打开前的 URL（页签 / 节点都在）；直接加载的文件链接 → 回到干净的详情地址 |
| 命令面板 | `Ctrl / ⌘ + K` 或页头搜索图标：页面导航、输入 Task ID 直达、最近 6 个 Task、按名称找 Runner（`/runners?open=`）。管理台只对 admin 出现；Esc 两段式（有输入先清空） |
| 跨分页搜索 | 概览页按 `/` 聚焦搜索框，`Esc` 清空；`q` 由服务端跨全部分页搜索 Task ID / 名称 / 提交人（`GET /tasks` 与 `/tasks/facets` 同口径），与状态 / 提交人 / Runner 筛选和分页正交 |
| 概览刷新 | 排队摘要每 30 秒、KPI 每 60 秒自动重拉（页面不可见时不打）；Task 表不自动刷新，页头「刷新」一键重拉三路 |
| Task 行可点 | 鼠标点行内非交互区域直接进详情（行尾常驻 `›`）；键盘走名称链接（`tr` 刻意不加 tabIndex，避免每行两个 Tab 站） |
| 复制 | Task 详情页头一键复制 Task ID；错误摘要里复制 `trace_id`；产物 / 日志路径可直接点进查看器 |
| 终态默认视图 | 终态进详情先看「结果」；执行细节里运行中默认选中正在跑的节点，失败任务默认落在失败的 runner 上 |

### 版面纪律（2026-12-01 识图审计，详见 design/impl/web-and-delivery.md §5）

一卡一层（卡内不嵌染底块）；状态两形态（普通态=色点+文字，注意态=染底胶囊，全屏同状态染底 ≤2 枚）；每项事实全页只出现一次；能点的看起来就能点（行尾 › / 描边按钮 / ↗ 链接），不能点的不装（静态文本不用链接色与胶囊）；一屏一个实心主按钮，顶栏不放「新建 Task」；弹窗初始焦点落在面板而非关闭按钮。`tests/ux-clarity.spec.ts` 把这些规则钉成断言。

## 登录态与权限（OIDC）

判定**不猜**，只有两个信号（`src/api/auth.ts`）：`GET /meta` 的 `version`（像 dev 就先按 dev 处理）与 `GET /me` 的 `csrf_token`（**权威**：有即 OIDC 会话）。

| 行为 | 规则 |
|---|---|
| CSRF | token 只在内存；`api/client.ts` 对写请求自动带 `X-CSRF-Token` |
| 认证头 | OIDC 会话走 Cookie，**不发** Bearer；dev 部署才发 `Authorization: Bearer <subject>` |
| 401 | OIDC 部署 → `location.assign('/auth/login?return=<当前路径+查询串>')`；dev 部署什么都不做；一次会话只跳一次 |
| 403 | 渲染成「无权限：<message>」的 `ErrorState`，**不给重试按钮** |
| 角色 UI | 页头显示 `user` + 角色徽章；viewer 只读（提交 / 取消 / 重试置灰 + `title`）；`/admin` 非 admin 留在原地显示无权限页。下拉里 OIDC 会话有「访问令牌」（PAT 弹层，D-83：生成明文只显示一次 / 列表手动刷新 / 两段确认吊销）。前端只是前置提示，权威判定仍是服务端 403 |

## SSE

`hooks/useTaskEvents.ts` + `api/sse.ts`：首屏 `events/history` 补时间线 → `fetch` + `ReadableStream` 订阅 `/tasks/{id}/events`（带 `Last-Event-ID`）→ seq 去重（断点存 `sessionStorage["argus:sse:<id>"]`）→ 退避 1→2→4→8→30s，连续失败降级为 3s 轮询（页头写明）→ 切后台断开、回来续传；`resync_required` 丢断点重建；终态不订阅只补历史。不用原生 `EventSource`：要带自定义请求头，且 401 时不能静默重连。日志内容不走 SSE，由日志面板自己按游标拉。

## 视觉与设计 token

`src/index.css` 的 `@theme`：shadcn **neutral** oklch 色阶 + 语义别名（`bg-canvas` / `bg-surface[-2|-3]` / `border-line[-soft|-strong]` / `text-fg[-2|-3]`）+ 四谱语义色（`success` / `warn` / `danger` / `primary`，各有 `weak` / `chip` / `text` 三档）。

- **强调色纪律**（web-and-delivery §5）：蓝色（`--color-primary`）是唯一的行动与交互强调色——主按钮、链接、当前导航 / 页签、焦点环；语义色只表达状态；不染卡片、不用渐变。
- **字号标尺**：14（正文 / 表格）≥ 13.5（辅助 / sm 按钮 / 徽标）≥ 12（时间戳 / mono 元信息）；没有 11px。
- **圆角 / 阴影**：`--radius: 0.625rem` 派生；阴影只有 `shadow-xs`（静置面）与 `shadow-overlay`（浮层）两级——业务组件别用 ring / 自定义阴影。
- **外壳**：shadcn `dashboard-01` 骨架——侧栏 256（内层 240，可折叠成 icon rail，`Ctrl+B`，cookie 持久）+ 页头 56 + 主内容封顶 1380 居中；`<main id="main">` 是全页唯一 main。`tests/layout.spec.ts` 把这些坐标钉死。
- **组件纪律**：业务组件只写语义类名（审计抓裸 hex / rgb / oklch）；`Badge` 只给状态（文字 + 图标 + 柔和底），普通元信息用 `Tag`；所有「详情」类轻操作一律 ghost 文字。

### 云端少女装扮（默认开启）

**外观统一收进用户信息下拉**：顶栏不再有独立「装扮」按钮。点右上用户信息后，除身份相关项外只有「主题」三选一（浅色 / 深色 / 跟随系统）与两个单行开关「背景」「看板娘」，没有说明句、脚注或数量徽章。主题与云端两开关正交、立即生效、不关菜单；沿用同一套 ↑↓ / Home / End / Enter / Space / Esc roving。偏好分别写本机 `localStorage['argus:cloud-appearance']` 与 `argus:theme`；关背景恢复原生底色、字标与排版，关看板娘只卸载动画。

- **浅 / 深专用新原画**：`public/theme/argus-sky/` 只有 `bg-light.webp`（49,150 B）与 `bg-dark.webp`（40,752 B），均由用户新提供/优化的 1368×736 背景直接转码（中心留白，周围 Argus 字标/星球/云朵/夹板/印刷少女 + 机器人已缩小）；加上三段透明 WebM 合计约 1.02 MiB。桌面 `body::before` 单层 `100% 100%` 全不透明铺满，`html.dark` 换成深色专用图；不再拆层、不再有独立少女/轮廓层、径向蒙版或自动压暗浅色图。主区域透明，浅色卡片玻璃 alpha 0.60、侧栏 0.28；深色卡片 0.80、侧栏 0.46。开背景时隐藏原生侧栏字标，用原画里的 Argus 标志（头部 104px 让位）。
- **窄屏上下裁切**：`(max-width:767px), (max-aspect-ratio:4/5)` 下用同一张图两次——`body::before` 取原图上半（贴 header 下沿，56px）、`body::after` 取原图下半（贴底），两段 `background-size:100% auto`、各高 `26.9vw`（原图一半高度），中间由 `<html>` 底色填充（浅蓝 / 夜蓝取原画中线色）。主题开启时主内容增加上内边距让出顶部装饰带；关背景或打印时切片隐藏。不再把宽幅原画纵向拉长盖住列表。
- **看板娘**：`ArgusCloudPet` 三段 VP9-alpha 透明 WebM 叠放：待机循环、点击欢呼并冒泡、空闲约 16s 举镜查看，播完回待机；关闭即卸载视频与定时器。开背景时桌面端默认落到左侧栏留白（导航末项与底栏入口之间，视口高度档 1 / 0.86 / 0.72 / 0.58；折叠 icon rail 默认落位隐藏；<768px 左下 0.58），右下留给原画印刷少女；关背景回原生右下。
- **拖动、气泡与让位**：鼠标/笔移到可见轮廓内且身下不是真控件时出现 `grab`，按住拖过 5px 生效；位置 `{x,y}` 存 `localStorage['argus:cloud-pet-position']`，刷新保持、窗口缩小夹回视口，拖后 300ms 吞掉原生 click 防误欢呼；触摸目前只点按不拖动。气泡头顶居中、不随 scaler 缩小且不越出视口。默认落位控件优先（「加载更多」等按钮/链接先响应），自定义位置后关闭控件优先以便再抓住她；轮廓外始终穿透。舞台是原生 `<button>`，聚焦后 Enter / Space 触发欢呼。
- **深色看板娘**：不再加任何背景光晕/投影/底板，只对视频自身 `filter: brightness(.7) contrast(1.03) saturate(.8) hue-rotate(8deg)`，压暗降饱和后融入深色；浅色无滤镜保持原色。filter 不影响命中、拖动或透明抠像。
- **实现位置**：`hooks/use-argus-appearance.tsx`、`components/app/ArgusAppearanceOptions.tsx`、`UserMenu.tsx`、`ArgusCloudPet.tsx`、`styles/argus-cloud.css`、`index.html` 的 pre-paint 脚本、`tests/argus-cloud-theme.spec.ts`。转码脚本、基准截图与验收记录见 [docs/research/argus-cloud-theme](../docs/research/argus-cloud-theme/README.md)。

### UI 规范审计（可当门禁）

`node tests/ui-audit.mjs` 在真实渲染结果上量：字号标尺、裸色值、文本对比度（≥ 4.5:1）、焦点环、圆角 / 阴影 token、可点元素 ≥ 32px（< 24px 记 P0）；输出 6 页 × 3 视口截图与一份 P0/P1/P2 报告到 `.data/ui-audit/`。**有 P0 就退出码 1**。

## 字体（自托管，不赌系统字体）

`web/public/fonts/` + `src/styles/fonts.css`（`font-display: swap`），`--font-sans` = Inter → Noto Sans SC → 系统兜底，运行时零外网请求。Inter（48 KB latin 可变）给 UI 正文与表格数字，Noto Sans SC（151 KB 子集）给中文（数据驱动的中文允许回落系统字体），Albert Sans 只给品牌字标。换字体的一手对比见 `docs/research/shadcn-visual-specs.md` §4。

## 已知偏差 / TODO

| 项 | 现状 | 后续 |
|---|---|---|
| 类型来源 | `api/types.ts` 按 `server/api/openapi.yaml` **手写**（每个类型标注 schema 名） | `openapi-typescript` 生成并入库，CI 校验 diff |
| 数据层 | `useAsync`（无全局缓存）+ 页面级 30s 轮询 | 换 TanStack Query，query key 按 web-and-delivery §3 |
| 全量搜索 | 概览 Task 表与 facets 已支持服务端 `q` 跨分页搜索（Task ID / 名称 / 提交人，不区分大小写） | 命令面板仍用最近 Task 本地过滤，后续可按需接同一 `q` |
| 日志 | 按游标追加；10k 行以上未做虚拟滚动 | `@tanstack/react-virtual` |
| Lint | 无 eslint / prettier | 按 CI 要求补 |

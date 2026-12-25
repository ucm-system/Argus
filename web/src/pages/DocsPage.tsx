import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronRight, ExternalLink, Terminal } from 'lucide-react'
import { api } from '@/api'
import { PageHeader } from '@/components/app/PageHeader'
import { Card } from '@/components/ui/card'
import { MarkdownView } from '@/components/ui/markdown-view'
import { cn } from '@/lib/utils'
import { SPEC_META } from '@/generated/spec-meta'
import { DOC_PROSE } from '@/lib/doc-prose'
import { useAsync } from '@/hooks/useAsync'

/**
 * 文档页（`/docs`）。
 *
 * 定位：**给要用平台的工程师**的一份手册，不是设计文档的副本 —— 用户主流程写在前面，
 * 设计取舍和实现细节收进每节末尾的「开发与设计说明」，需要时再展开或去仓库查看。
 *
 * 结构：左侧页内目录（锚点）+ 右侧正文卡。正文用 `MarkdownView`（react-markdown + remark-gfm）
 * 渲染成组件，所以代码块/表格/列表都是真排版，不是 `<pre>` 里的一坨文本。
 */

const REPO = 'https://github.com/ucm-system/argus/blob/main'

interface DocSection {
  id: string
  title: string
  /** 正文（Markdown 字符串常量）——面向使用者，只用操作语言 */
  body: string
  /** 设计与实现说明（开发者参考，默认折叠） */
  design: { label: string; href: string }
}

const SECTIONS: DocSection[] = [
  {
    id: 'agent',
    title: 'AI Agent 与 MCP',
    design: { label: 'design/impl/agent-integration.md', href: `${REPO}/design/impl/agent-integration.md` },
    body: `Argus 为自动化程序与 AI Agent 提供 REST、CLI、MCP 三种入口，能力一致。机器入口如下：

### 机器可读入口

- **[llms.txt](/llms.txt)** — 给 AI Agent 的使用说明：接入方式、操作流程与文档索引（本站静态提供）；
- **[openapi.yaml](/openapi.yaml)** — 完整接口定义（${SPEC_META.operations} 个操作，schema 2.0）；
- **[GLOSSARY](https://github.com/ucm-system/argus/blob/main/GLOSSARY.md)** — 术语表（Task / Runner / Endpoint）。

### MCP 工具一览（17 个 argus_* 工具，通过 stdio 连接）

| 工具 | 对应 REST | 说明 |
|---|---|---|
| \`argus_submit_task\` | \`POST /tasks\`（\`?dry_run=true\`） | 提交 Task Manifest（YAML 或 JSON，顶层 \`task:\`）；每次提交都会新建 Task |
| \`argus_get_task\` | \`GET /tasks/{task_id}\` | 返回当前状态，不等待 |
| \`argus_wait_task\` | 轮询或订阅事件（\`follow\`） | 等待 Task 结束；超时不是错误 |
| \`argus_cancel_task\` | \`POST /tasks/{task_id}/cancel\` | 取消 Task：先清理服务资源，再标记为已取消 |
| \`argus_retry_task\` | \`POST /tasks/{task_id}/retry\` | 旧版兼容入口；需要再跑一次时，建议修改配置后提交新 Task |
| \`argus_clean_task\` | \`POST /tasks/{task_id}/clean\`（\`?attempt=\`） | 清理一次执行遗留的服务资源；可以重复调用 |
| \`argus_list_runners\` | \`GET /runners\` | 列出 Runner，可按角色或是否已退役筛选 |
| \`argus_get_runner_readme\` | \`GET /runners/{name}/readme\` | 读取 Runner 最新版本的 README 原文（没有 README 时不存在） |
| \`argus_get_report\` | \`GET /tasks/{task_id}/report[.md]\` | 获取 JSON 或 Markdown 报告 |
| \`argus_get_logs\` | \`GET /tasks/{id}/attempts/{n}/runners/{seq}/logs\` | 读取 Runner 日志；返回文本和下一页偏移量。新集成请使用任务中的 Runner 日志接口 |
| \`argus_list_artifacts\` | \`GET /tasks/{id}/artifacts\` 或 Runner 级 | 获取 Task 或单个 Runner 的产物列表 |
| \`argus_get_file\` | \`GET /tasks/{id}/files?path=\` | 返回文件摘要（路径、大小、SHA-256、前 2 KB），不传输二进制内容 |
| \`argus_queue_status\` | \`GET /queue-status\` | 查看平台并发名额、排队与队列状态 |
| \`argus_list_profiles\` | \`GET /profiles\` | 列出执行环境（Profile）与挂载 |
| \`argus_list_skills\` | \`GET /skills/published\` | 列出已发布的 Skill 指南 |
| \`argus_get_skill\` | \`GET /skills/published/{slug}\` | 读取已发布 Skill 的目录与正文 |
| \`argus_get_skill_file\` | \`GET /skills/published/{slug}/files?path=\` | 读取 Skill 包里的附加文件 |

### 用 Agent 跑一次评测

\`\`\`text
1. 选 Runner    argus_list_runners
               → 查看输入格式、参数、示例、README 与可产出的数据，确认能连成一条完整流程
2. 写 Manifest 顶层 task:；deploy 与 service 二选一；runners[] 可填写 1–200 个测试步骤
3. 提交         先用 argus_submit_task { manifest, dry_run: true } 校验（不会创建 Task）
               → 按 issues[].path / line 修正后重试同一请求体
               → 再用 argus_submit_task { manifest } 正式提交，获得 task_id
4. 等待         argus_wait_task { task_id, follow: true }（优先订阅事件，不可用时自动轮询）
               → 终态：succeeded / failed / service_unavailable / canceled
5. 看结果       argus_get_report { task_id, format: "markdown" }
               argus_list_artifacts { task_id } → argus_get_file { task_id, path }
\`\`\`

提交不会去重：同一个 Manifest 提交两次会创建两个 Task。Runner 执行失败后不会自动重试；需要再跑一次时，修改配置并提交**新 Task**，原 Task 与结果会保留。旧记录仍可通过带 \`attempts\` 的接口或目录查看，新流程不需要使用它们。`,
  },
  {
    id: 'quickstart',
    title: '快速开始',
    design: { label: 'design/views/07-api.md', href: `${REPO}/design/views/07-api.md` },
    body: `提交一次 Task 只有三步：**写 Runner → 校验 → 正式提交**。

### 1. 写一份 \`runner.yaml\`

Runner 是平台执行测试的方式：平台启动时扫描 Runner 目录并注册。最少需要 \`name\`、\`role\`、\`entry\`、\`input_format\`、\`image\`：

\`\`\`yaml
name: my-accuracy
version: 1.0.0
display_name: 我的精度评测
role: test              # test（测试）| pre_check（就绪检查）；deploy / clean 由平台内置
on_failure: continue    # continue（继续后续）| abort_task（终止后续）
entry: ["/runner/run.sh"]   # 启动命令，按数组形式填写
input_format: jsonl     # jsonl | yaml | text
image: registry.example.com/argus/my-accuracy:1.0.0
parameters:             # jsonl 输入需要检查的字段
  - name: dataset
    type: string
    required: true
\`\`\`

### 2. 先校验，不创建 Task

\`\`\`bash
curl -sS -X POST "$ARGUS/api/v1/tasks?dry_run=true"   -H "Authorization: Bearer $TOKEN"   -H "Content-Type: application/json"   -d @manifest.json
\`\`\`

返回 \`200\` + \`{valid: true}\`，或者 \`200\` + \`issues[]\`（每条带 \`path\` / \`code\` / \`message\`，jsonl 输入另带 \`line\`）。
**校验不通过时不会创建任何 Task**，控制台的「校验全部配置」按钮走的就是这条请求。

### 3. 正式提交

把 \`?dry_run=true\` 去掉即可，返回 \`202\` + \`{task, runners[]}\`（其中包含平台自动加入的部署、就绪检查和清理步骤的执行顺序）。
平台不会去重：同一个 Manifest 提交两次会创建两个 Task。如需避免重复，可先用 \`GET /api/v1/tasks?submitter=…\` 查询。`,
  },
  {
    id: 'results',
    title: '查看结果与日志',
    design: { label: 'design/impl/web-and-delivery.md', href: `${REPO}/design/impl/web-and-delivery.md` },
    body: `Task 详情按 **Runner** 组织：左侧选择 Runner，右侧在「结果 / 日志 / 文件 / 执行信息」之间切换。

### 怎么找信息

- **看结果**：左侧选择 Runner，右侧默认展示主结果；HTML / CSV / JSON 可切换，JSON 指标可搜索。
- **看日志**：失败 Task 自动打开失败 Runner 的日志，运行中 Task 自动跟随活动 Runner。AISBench 等 Runner 的 tqdm 进度会显示在日志上方的实时进度卡（进度条 + 原始统计行），不把每次刷新写成日志；原始日志仍按行分页，TQDM 兜底折叠只保留最后一次刷新。
- **看文件**：只显示当前 Runner 的文件，可搜索、按类型筛选和分页；不会再混入其它 Runner 的目录。
- **看部署日志**：选择 deploy Runner → 日志 → 服务 Pod 日志，可按 Pod / 容器切换，并查看重启与日志缺口。

### 下载包怎么找结果

下载包顶层直接提供：

\`\`\`text
result/<Runner 名-短哈希>/result.*
input/<Runner 名-短哈希>/params.*
logs/runners/<Runner 名-短哈希>.log
exports/<Runner 名-短哈希>.exports.env
\`\`\`

旧版 Task 可能仍包含 \`attempts/...\` 目录，那是历史记录格式，新 Task 不再使用。需要再跑一次时，用“修改并重新提交”生成**新 Task**，不会覆盖原结果。`,
  },
  {
    id: 'runner-contract',
    title: 'Runner 契约',
    design: { label: 'design/ARCHITECTURE.md', href: `${REPO}/design/ARCHITECTURE.md` },
    body: `一个 Runner 就是一个目录，平台按以下约定加载：

\`\`\`
runners/<name>/
├── runner.yaml          # 声明：输入格式、参数、环境变量、角色、失败后的处理方式
├── run.sh               # entry[0] 指向的入口，必须可执行
└── build/Dockerfile     # 镜像构建
\`\`\`

### 输入怎么传进来

Manifest 里 \`runners[].input\` 是**输入原文**：平台按 Runner 的 \`input_format\` 做语法和结构校验（jsonl 会检查字段类型和必填项，报错带行号），保存为
\`input/<runner>/params.jsonl|yaml\`，再通过 **\`AG_PARAMS_FILE\`** 把文件路径传给 Runner。
启动命令不会自动附加参数，入口脚本需要自己读取这个文件。

\`yaml\` / \`text\` 格式只检查语法，内容由 Runner 自己解释（此时 \`parameters\` 必须为 \`[]\`）。

### 平台注入的环境变量（\`AG_*\`）

| 变量 | 含义 |
|---|---|
| \`AG_TASK_ID\` | 本次 Task 的 ID（\`t-YYYYMMDD-XXXX\`） |
| \`AG_ATTEMPT\` | 执行次数：新 Task 为 1；仅旧版重试接口创建的记录会递增，不影响新 Task 的文件目录 |
| \`AG_RUNNER_SEQ\` | 当前 Runner 的执行顺序号 |
| \`AG_PARAMS_FILE\` | 输入文件在容器内的路径 |
| \`AG_OUTPUT_DIR\` | 产物输出目录（默认 \`/workspace/output\`） |
| \`AG_SERVED_URL\` / \`AG_SERVED_MODEL_NAME\` / \`AG_MODEL_PATH\` | 被测服务地址、模型名与模型路径（由部署步骤生成，接入已有服务时直接填写） |
| \`AG_DEPLOY_REF\` | 部署产生的服务实例名（仅平台部署模式） |

### 产物写在哪

产物写到 **\`/workspace/output\`**，在 \`result.json\` / \`result.html\` / \`result.csv\` 中至少提供一个即可，**不强制要求 result.json**。result.json 使用 schema 2.0（必填 \`schema_version\`/\`task_id\`/\`attempt_no\`/\`runner_seq\`/\`runner\`/\`status\`/\`metrics\`），
指标必须带 \`unit\` 与 \`statistic\`，多组参数用 \`labels\` 区分。

### 改了行为就要升版本

Runner 的 \`version\` 是 Task 引用的一部分（\`name@version\`）。修改参数或行为后**必须**升级版本，
同一个 \`name@version\` 对应不同内容会被拒绝（\`RUNNER_VERSION_PINNED\`）——否则历史 Task 的复现信息就会失真。`,
  },
  {
    id: 'shared-mounts',
    title: '统一共享挂载',
    design: { label: 'design/ARCHITECTURE.md', href: `${REPO}/design/ARCHITECTURE.md` },
    body: `模型、数据集这类大文件不要放进镜像，改用**只读**共享挂载。

- 部署侧：管理员在 chart 的共享挂载声明里配置要挂载哪些 PVC（维护入口 \`/admin/shared-mounts\`）；
- 运行侧：Runner 在 \`runner.yaml.mounts\` 中声明额外挂载；
- 平台保留路径 \`/workspace/output\`、\`/workspace/input\`、\`/tmp\`、\`/runner\` 不能占用，冲突会在提交时返回 400。

### 导出目录的权限

挂载前平台会把导出目录的权限设为 **目录 0755 / 文件 0644**，否则容器里以非 root 用户运行时会读不到。

### \`fsGroup\` 的注意事项

\`fsGroup\` 对**普通 NFS** 无效（NFS 不做 UID 映射）：给 Pod 设置 \`fsGroup\` 也改不了远端文件的属主。
因此共享挂载请一律按只读使用。`,
  },
  {
    id: 'status-semantics',
    title: '状态语义',
    design: { label: 'design/ARCHITECTURE.md', href: `${REPO}/design/ARCHITECTURE.md` },
    body: `界面里最重要的区分是：**跳过不等于失败**。

| Runner 状态 | 含义 | 是否计入失败 |
|---|---|---|
| \`succeeded\` | 运行完成并通过 | 否，计入成功 |
| \`failed\` | 运行完成但没有通过（终态，不会自动重试） | 是，计入失败 |
| \`skipped\` | **没有运行**（前序失败且策略为 \`abort_task\`，或被取消；一定带原因） | 否 |
| \`canceled\` | 被主动取消 | 否 |

- Task 的终态有 \`succeeded\` / \`failed\` / \`service_unavailable\` / \`canceled\` 四种。
- \`canceled\` 与其他终态一样不会再自行变化；取消后平台仍会执行清理步骤，释放已部署的服务资源。
- 页面上的状态由服务端推送（通过事件流 \`/tasks/{id}/events\`），界面只展示收到的状态，不会提前修改。`,
  },
  {
    id: 'cli-ci',
    title: 'CLI 与 CI',
    design: { label: 'design/impl/control-plane.md', href: `${REPO}/design/impl/control-plane.md` },
    body: `仓库提供 \`argus\` 命令行工具（\`cmd/argus\`）以及 REST / Web 控制台。CI 里可以直接用 curl 和 token；下面示例不依赖额外安装。

### 在 CI 里跑一次

\`\`\`bash
set -euo pipefail
ARGUS="$ARGUS_URL"           # 形如 https://argus.example.com
TOKEN="$ARGUS_TOKEN"          # 身份源签发的 token

# 1) 先校验，避免创建无效 Task
curl -sSf -X POST "$ARGUS/api/v1/tasks?dry_run=true"   -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d @manifest.json > dry.json
jq -e '.valid == true' dry.json > /dev/null || { jq '.issues' dry.json; exit 1; }

# 2) 提交，拿 Task ID
TASK_ID=$(curl -sSf -X POST "$ARGUS/api/v1/tasks"   -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d @manifest.json | jq -r '.task.id')

# 3) 轮询到终态（也可以订阅事件: /api/v1/tasks/$TASK_ID/events）
until jq -e '.status | test("succeeded|failed|service_unavailable|canceled")'   <(curl -sSf "$ARGUS/api/v1/tasks/$TASK_ID" -H "Authorization: Bearer $TOKEN"); do
  sleep 5
done
\`\`\`

退出码由 Task 终态决定：\`failed\` / \`service_unavailable\` 应当让流水线失败。
需要再跑一次时，修改 Manifest 后调用 \`POST /tasks\` 创建**新 Task**；不要依赖旧版 retry / attempt 接口。`,
  },
]

export function DocsPage() {
  const [active, setActive] = useState(SECTIONS[0]?.id ?? '')
  const runners = useAsync(() => api.listRunners(), [])
  /** 只有自带 README 的 Runner 才出现在文档目录里（没有 README 就不渲染入口）。 */
  const readmeRunners = useMemo(
    () =>
      (runners.data ?? [])
        .filter((runner) => runner.has_readme)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [runners.data],
  )
  const links = useMemo(
    () => [
      ...SECTIONS.map((section) => ({ id: section.id, title: section.title })),
      ...(readmeRunners.length > 0 ? [{ id: 'runner-readmes', title: 'Runner README' }] : []),
    ],
    [readmeRunners.length],
  )

  // 滚动时点亮目录项（只是提示，不阻塞）
  useEffect(() => {
    const nodes = links.map((section) => document.getElementById(section.id)).filter(
      (node): node is HTMLElement => Boolean(node),
    )
    if (nodes.length === 0) return
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (visible[0]?.target.id) setActive(visible[0].target.id)
      },
      { rootMargin: '-80px 0px -60% 0px', threshold: [0, 1] },
    )
    for (const node of nodes) observer.observe(node)
    return () => observer.disconnect()
  }, [links])

  return (
    <>
      <PageHeader
        title="文档"
      />

      <div
        className="grid gap-5 lg:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] lg:items-start"
        data-testid="docs-page"
      >
        {/* 页内目录：窄屏收到正文上方（换行排布，不横向溢出），宽屏占左列并吸顶 */}
        <Card className="h-fit lg:sticky lg:top-4">
          <div className="px-3 py-4">
            <p className="px-2.5 text-2xs font-medium tracking-[0.06em] text-fg-3">本页目录</p>
            <nav aria-label="文档目录" className="mt-2">
              <ul className="flex flex-wrap gap-1 lg:flex-col lg:flex-nowrap lg:gap-0.5">
                {links.map((link) => (
                  <li key={link.id}>
                    <a
                      href={`#${link.id}`}
                      data-testid={`doc-toc-${link.id}`}
                      aria-current={active === link.id ? 'location' : undefined}
                      className={cn(
                        'block rounded-md px-2.5 py-1.5 text-xs leading-5 transition-colors duration-150 outline-none',
                        'focus-visible:ring-[3px] focus-visible:ring-ring/50',
                        active === link.id
                          ? 'bg-primary-weak font-medium text-primary-text'
                          : 'text-fg-2 hover:bg-surface-2 hover:text-fg',
                      )}
                    >
                      {link.title}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
            <div className="mt-3 border-t border-line-soft px-2.5 pt-2.5">
              <Link
                to="/api"
                className="inline-flex items-center gap-1.5 rounded-sm text-2xs text-fg-3 outline-none transition-colors hover:text-fg-2 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <Terminal className="size-3.5" aria-hidden />
                API 参考
              </Link>
            </div>
          </div>
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          {SECTIONS.map((section, index) => (
            <Card key={section.id} id={section.id} className="scroll-mt-4">
              <header className="flex items-baseline gap-3 border-b border-line-soft px-5 py-4 sm:px-6">
                <span aria-hidden className="font-mono text-2xs tabular-nums text-fg-4">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <h2 className="min-w-0 text-lg font-semibold leading-[26px] tracking-[-0.015em] text-fg">
                  {section.title}
                </h2>
              </header>
              <div className="px-5 py-5 sm:px-6">
                {/* MarkdownView 自带 max-h + 内滚，这里要整段铺开：覆盖成阅读版式 */}
                <MarkdownView source={section.body} data-testid={`doc-section-${section.id}`} className={DOC_PROSE} />
                {/* 实现细节与设计取舍不占用户主流程，默认折叠 */}
                <details className="group mt-5 border-t border-line-soft pt-3" data-testid={`doc-design-${section.id}`}>
                  <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-2xs text-fg-3 outline-none transition-colors hover:text-fg-2 focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className="size-3 shrink-0 transition-transform duration-150 group-open:rotate-90"
                      aria-hidden
                    />
                    开发与设计说明
                  </summary>
                  <p className="mt-2 text-2xs leading-5 text-fg-3">实现细节与设计取舍见仓库文档（供开发与排查参考）：</p>
                  <a
                    href={section.design.href}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1 inline-flex items-center gap-1 break-all text-2xs text-primary-text hover:underline"
                  >
                    在仓库里看完整设计：{section.design.label}
                    <ExternalLink className="size-3 shrink-0" aria-hidden />
                  </a>
                </details>
              </div>
            </Card>
          ))}

          {/* Runner 自带 README 的站内入口：只有存在 README 时才渲染（D-102）。 */}
          {readmeRunners.length > 0 ? (
            <Card
              id="runner-readmes"
              className="scroll-mt-4"
              data-testid="doc-section-runner-readmes"
            >
              <header className="flex items-baseline gap-3 border-b border-line-soft px-5 py-4 sm:px-6">
                <span aria-hidden className="font-mono text-2xs tabular-nums text-fg-4">
                  {String(SECTIONS.length + 1).padStart(2, '0')}
                </span>
                <h2 className="min-w-0 text-lg font-semibold leading-[26px] tracking-[-0.015em] text-fg">
                  Runner README
                </h2>
              </header>
              <div className="px-5 py-5 sm:px-6">
                <p className="mb-2 text-sm leading-6 text-fg-3">
                  各个 Runner 自带的使用说明，由平台站内渲染；内网环境也可以直接查阅。
                </p>
                <ul className="flex flex-col divide-y divide-line-soft">
                  {readmeRunners.map((runner) => (
                    <li key={runner.name}>
                      <Link
                        to={`/docs/runners/${encodeURIComponent(runner.name)}`}
                        data-testid={`doc-runner-readme-${runner.name}`}
                        className="group flex items-center gap-3 rounded-md py-2.5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium leading-5 text-fg group-hover:text-primary-text group-hover:underline">
                            {runner.display_name || runner.name}
                          </span>
                          <span className="block truncate font-mono text-2xs leading-4 text-fg-3">
                            {runner.name}@{runner.version}
                          </span>
                        </span>
                        <ChevronRight className="size-4 shrink-0 text-fg-3" aria-hidden />
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </Card>
          ) : null}
        </div>
      </div>
    </>
  )
}

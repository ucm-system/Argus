import { Link, useLocation } from 'react-router-dom'
import { ChevronRight, Search } from 'lucide-react'
import { useCommandMenu } from '@/components/app/CommandMenu'
import { UserMenu } from '@/components/app/UserMenu'
import { SidebarTrigger } from '@/components/ui/shadcn/sidebar'
import { cn } from '@/lib/utils'

/** 路由 → 页头标题（页面级信息在页头，操作也在页头）。 */
const TITLES: Array<{ test: (path: string) => boolean; title: string; sub: string }> = [
  // Task 列表与集群概览分开：/ = 全部 Task；/clusters = 资源池、队列与集群。
  { test: (p) => p === '/', title: 'Task 列表', sub: '查看全部 Task（可筛可翻页）' },
  // /tasks 与 /runs 只做兼容重定向（D-62/D-73），落地页是 Task 列表
  { test: (p) => p === '/tasks' || p === '/runs', title: 'Task 列表', sub: '正在打开全部 Task…' },
  // 报告页必须排在 `/tasks/` 之前：否则 `/tasks/:id/report` 会被「Task 详情」先命中（B1）
  { test: (p) => /^\/tasks\/[^/]+\/report$/.test(p), title: '报告', sub: 'report.json 与产物' },
  { test: (p) => p.startsWith('/tasks/'), title: 'Task 详情', sub: '查看执行进度、结果与诊断' },
  { test: (p) => p === '/submit', title: '提交 Task', sub: '部署（Genet YAML）与外接（url / model_name / model_path）二选一' },
  { test: (p) => p === '/runners' || p === '/testers', title: 'Runner 目录', sub: '平台启动时自动发现可用的 Runner' },
  { test: (p) => p === '/clusters', title: '集群概览', sub: '资源池、队列与集群状态' },
  { test: (p) => p === '/deploy-yamls', title: '部署 YAML 库', sub: '序号 / 模型 / 框架 / UCM / 机型 + 多版本部署 yaml（只增不改）' },
  { test: (p) => p === '/skills/new', title: '新建 Skill', sub: '上传 ZIP / 文件夹或手动填写' },
  { test: (p) => /^\/skills\/[^/]+\/edit$/.test(p), title: '编辑 Skill', sub: '修改基础信息与 Skill 内容' },
  { test: (p) => p === '/skills', title: 'Skill 库', sub: '可版本化的操作指南；发布后 Agent 可按 Runner 检索' },
  { test: (p) => p === '/admin', title: '管理台', sub: 'Profile / 集群 / Secret 引用 / 审计（仅 admin）' },
  { test: (p) => p === '/404', title: '页面不存在', sub: '这个地址没有对应的页面' },
  // 文档与 API：只给标题，不给副标题（用户要求页头不再自说自话）
  { test: (p) => p === '/docs' || p.startsWith('/docs/'), title: '文档', sub: '' },
  { test: (p) => p === '/api', title: 'API', sub: '' },
]

function titleFor(pathname: string): { title: string; sub: string } {
  const hit = TITLES.find((item) => item.test(pathname))
  // 没命中任何已知路由 = 404：面包屑写「页面不存在」，不要退化成品牌名
  // （否则页头会出现「Argus › Argus」，看起来像面包屑坏了）
  return hit ?? { title: '页面不存在', sub: '' }
}

/**
 * 站点页头（quiet precision 版，仍沿用 shadcn `dashboard-01` 的 SiteHeader 骨架）：
 * `sticky top-0`、h-14、发丝下边界。它 `main` 的兄弟，常驻；`sticky` 只是兜底。
 *
 * 左起：侧栏折叠按钮（移动端就是汉堡，点开 sheet）→ 面包屑（`Argus › 当前页`，唯一的 h1）。
 * 移动端不再塞品牌字标：品牌在侧栏抽屉里，面包屑的当前页名因此有完整宽度（此前 390px 宽时
 * 标题会被字标挤没）。右端：命令面板入口（lg 起是一枚带「搜索 + Ctrl K」的输入框样式按钮，
 * 更窄时收成 32px 图标）→ 用户菜单。「新建 Task」不在顶栏（页面自己的主操作不被抢）。
 */
export function SiteHeader() {
  const { pathname } = useLocation()
  const { title } = titleFor(pathname)
  const commandMenu = useCommandMenu()
  return (
    <header
      data-argus-glass="header"
      className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b border-line-soft bg-background px-3 sm:gap-2.5 sm:px-4"
    >
      <SidebarTrigger className="-ml-0.5" />
      <nav aria-label="面包屑" className="min-w-0 flex-1">
        <ol className="flex min-w-0 items-center gap-1.5 text-sm">
          <li className="hidden shrink-0 sm:block">
            <Link to="/" className="rounded-sm text-fg-3 transition-colors duration-150 hover:text-fg">
              Argus
            </Link>
          </li>
          <li aria-hidden className="hidden shrink-0 items-center sm:flex">
            <ChevronRight className="size-3.5 text-fg-4" />
          </li>
          <li className="min-w-0">
            {/* 页头保留唯一的 h1（当前页名）：面包屑的最后一段就是页面标题 */}
            <h1 aria-current="page" className="truncate text-sm font-medium leading-5 text-fg">
              {title}
            </h1>
          </li>
        </ol>
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        {/* 命令面板（Ctrl/⌘+K）：宽屏显示出搜索框的样子（可发现），窄屏收成图标；aria-label 不变。
            不放第二颗「新建 Task」——顶栏的蓝色按钮会在管理台 / Runner 目录这些页抢走页内主操作。 */}
        <button
          type="button"
          data-testid="command-menu-trigger"
          aria-label="打开命令面板（Ctrl+K）"
          title="命令面板（Ctrl+K）"
          onClick={() => commandMenu?.open()}
          className={cn(
            'inline-flex h-8 w-8 shrink-0 items-center justify-center gap-2 rounded-md border border-line bg-surface text-fg-3 shadow-xs',
            /* 展开成输入框样式只在 ≥1024：更窄时右侧还有用户菜单，展开会把面包屑挤没 */
            'lg:w-56 lg:justify-start lg:px-2.5 xl:w-64',
            'transition-colors duration-150 hover:border-line-strong hover:bg-surface-2 hover:text-fg',
            'outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
          )}
        >
          <Search className="size-4 shrink-0" aria-hidden />
          <span className="hidden text-xs lg:inline">搜索</span>
          <kbd className="ml-auto hidden h-5 items-center rounded-sm border border-line-soft bg-surface-2 px-1.5 font-mono text-2xs leading-none text-fg-3 lg:inline-flex">
            Ctrl K
          </kbd>
        </button>
        <UserMenu />
      </div>
    </header>
  )
}

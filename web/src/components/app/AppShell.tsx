import { Suspense } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { AppSidebar } from '@/components/app/AppSidebar'
import { ArgusCloudPet } from '@/components/app/ArgusCloudPet'
import { CommandMenuProvider } from '@/components/app/CommandMenu'
import { SiteHeader } from '@/components/app/SiteHeader'
import { SidebarInset, SidebarProvider } from '@/components/ui/shadcn/sidebar'
import { ErrorBoundary } from '@/components/ui/error-boundary'
import { KpiSkeleton, Skeleton, TableSkeleton } from '@/components/ui/skeleton'

/**
 * 控制台外壳（shadcn `dashboard-01` 骨架）：
 *
 * ```
 * <SidebarProvider>
 *   <AppSidebar variant="inset" />   ← 可折叠 256px ↔ icon rail，Ctrl/Cmd+B
 *   <SidebarInset>
 *     <SiteHeader />                 ← sticky h-14：面包屑 + 命令面板入口 + 新建 Task + 用户菜单
 *     <main id="main">…</main>
 *   </SidebarInset>
 * </SidebarProvider>
 * ```
 *
 * 两条**结构**纪律：
 *  1. 侧栏在 DOM 里先于主内容（shadcn 的骨架如此；移动端侧栏收进 Radix Dialog 的 sheet，
 *     键盘顺序是：跳转链接 → 折叠按钮 → 面包屑 → 主内容）；
 *  2. 右栏（288px）全站取消（D-62）：`data-rail="off"` 保留给布局断言（layout.spec.ts /
 *     ux-shell-rail.spec.ts / layout-audit.mjs 都在断言它），但**不要再在这里重新引入右栏**，
 *     页面容器与内容层也不要因为外壳改造而改结构。
 *
 * `SidebarInset` 在 registry 里是 `<main>`，这里渲染成 `div`，真正的 landmark 是下面这个
 * `<main id="main">`（全页唯一 main；测试与读屏都按这个来）。
 *
 * `CommandMenuProvider` 包在外壳上：命令面板（Ctrl/⌘+K）是全站的，切路由不丢；
 * 它内部要用 `useNavigate`，所以必须在 `<BrowserRouter>` 之内（外壳是路由元素，天然满足）。
 */
export function AppShell() {
  const { pathname } = useLocation()
  // 淡入动画的 key 用**页面身份**而不是整个 pathname（#176）：`/tasks/:id` 与 `/tasks/:id/file`
  // 是同一条路由（详情 + 叠加的文件弹窗），若 key 跟着变，打开弹窗就会把整棵子树（含详情页）
  // 卸载重挂——产物分组的展开态 / 滚动位置 / 选中节点全丢。只剥 `/file` 后缀，别的照旧。
  const pageKey = pathname.replace(/\/file\/?$/, '') || '/'

  return (
    <SidebarProvider data-rail="off">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-[70] focus:rounded-md focus:bg-surface focus:px-3 focus:py-1.5 focus:text-xs focus:shadow-overlay"
      >
        跳到主内容
      </a>

      <CommandMenuProvider>
        <AppSidebar />

        <SidebarInset>
          <SiteHeader />

          {/* tabIndex=-1：「跳到主内容」跳过来时焦点真的落在内容区（否则浏览器只移动顺序焦点起点，
              activeElement 还是 body，下一次 Tab 又回到侧栏——跳链等于没跳）。
              不给焦点环：这是一整块内容区域，一圈框只会是噪音。 */}
          <main id="main" tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto outline-none">
            {/* 内容封顶居中（对齐 design/prototype/shadcn-ux-reference 的 .container: 1380px）：
                宽屏不再横向铺满，信息密度回到 shadcn dashboard 的舒适区。
                按 pathname 作 key + 150ms 淡入：换页时内容"落定"而不是硬切；
                `motion-safe` 让系统开了"减少动效"的用户直接看到终态。 */}
            <div
              key={pageKey}
              className="mx-auto flex w-full max-w-[1380px] flex-col gap-5 p-7 motion-safe:animate-fade-in max-[768px]:p-4 [&>*]:shrink-0"
            >
              <Suspense
                /* 路由懒加载的兜底用骨架而不是一行「页面加载中…」：骨架的版式与真实页面接近，
                   chunk 到了以后内容是"落进"原位，而不是从一行字跳成整页。 */
                fallback={
                  <div className="flex flex-col gap-5" role="status" aria-label="页面加载中">
                    {/* 形似通用页面：标题区（标题 + 说明 + 两个动作位）→ 指标卡 → 表格卡 */}
                    <div className="flex flex-wrap items-start gap-x-5 gap-y-3 pb-1">
                      <div className="min-w-0 flex-1">
                        <Skeleton className="h-7 w-40" />
                        <Skeleton className="mt-2.5 h-4 w-72 max-w-full" />
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Skeleton className="h-9 w-20 rounded-md" />
                        <Skeleton className="h-9 w-24 rounded-md" />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
                      {Array.from({ length: 4 }).map((_, index) => (
                        <KpiSkeleton key={index} />
                      ))}
                    </div>
                    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
                      <div className="flex h-14 items-center justify-between gap-3 border-b border-line-soft px-5">
                        <Skeleton className="h-4 w-24" />
                        <Skeleton className="h-8 w-44 max-w-[50%] rounded-md" />
                      </div>
                      <TableSkeleton rows={6} cols={5} />
                    </div>
                  </div>
                }
              >
                {/* 单页渲染抛错 / lazy chunk 加载失败：只换掉这一块，外壳与侧栏不连坐（否则整页白屏） */}
                <ErrorBoundary resetKeys={[pathname]}>
                  <Outlet />
                </ErrorBoundary>
              </Suspense>
            </div>
          </main>
        </SidebarInset>
        <ArgusCloudPet />
      </CommandMenuProvider>
    </SidebarProvider>
  )
}

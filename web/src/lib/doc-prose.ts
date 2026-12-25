/**
 * 文档正文排版（`/docs` 与 Runner README 页共用）：在 MarkdownView 的默认长文样式上
 * 覆盖一档更松的阅读节奏（标题段前距、正文 28px 行高、表头更轻、行内代码与代码块更安静）。
 * 直接传给 MarkdownView（它内部用 cn 合并），所以不必改共享组件。
 */
export const DOC_PROSE = [
  'max-h-none overflow-visible text-sm leading-7 text-fg-2',
  '[&>*:first-child]:mt-0',
  '[&_h1]:mb-2 [&_h1]:mt-8 [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:tracking-tight [&_h1]:text-fg',
  '[&_h2]:mb-2 [&_h2]:mt-8 [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:tracking-tight [&_h2]:text-fg',
  '[&_h3]:mb-2 [&_h3]:mt-7 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:tracking-tight [&_h3]:text-fg',
  '[&_p]:my-3 [&_p]:leading-7 [&_p]:text-fg-2',
  '[&_ul]:my-3 [&_ul]:pl-5 [&_ol]:my-3 [&_ol]:pl-5',
  '[&_li]:my-1.5 [&_li]:leading-7 [&_li]:text-fg-2',
  '[&_strong]:font-semibold [&_strong]:text-fg',
  '[&_a]:text-primary-text [&_a]:underline [&_a]:decoration-primary/30 [&_a]:underline-offset-[3px] [&_a:hover]:decoration-primary',
  '[&_code]:rounded-[5px] [&_code]:bg-surface-2 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-2xs [&_code]:text-fg',
  '[&_pre]:my-4 [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-line [&_pre]:bg-surface-2 [&_pre]:p-4 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-6 [&_pre]:text-fg-2',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-inherit',
  // 表格单独成为横向滚动容器：窄屏下长表格可以在表内横滚，不会被卡片的 overflow-hidden 裁掉
  '[&_table]:my-4 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:w-full [&_table]:border-collapse [&_table]:text-xs [&_table]:leading-6',
  '[&_th]:border-b [&_th]:border-line [&_th]:px-2.5 [&_th]:py-2 [&_th]:text-left [&_th]:font-medium [&_th]:text-fg-3',
  '[&_td]:border-b [&_td]:border-line-soft [&_td]:px-2.5 [&_td]:py-2.5 [&_td]:align-top [&_td]:text-fg-2',
  // 窄屏表格不挤压列：单元格保持单行、表内横滚；宽屏再把单元格交还给正常换行
  '[&_th]:whitespace-nowrap [&_td]:whitespace-nowrap lg:[&_th]:whitespace-normal lg:[&_td]:whitespace-normal',
  '[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-3 [&_blockquote]:text-fg-3',
  '[&_hr]:my-5 [&_hr]:border-line',
].join(' ')

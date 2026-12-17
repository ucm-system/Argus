import { ChevronRight } from 'lucide-react'
import type { BlockedItem } from '@/api/types'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/ui/copy-button'
import { formatClock } from '@/lib/utils'
import { KIND_LABEL, LAYER_LABEL } from './model'

/**
 * 一条阻塞诊断：面向用户的 kind 徽标 + hint + 可展开的原始 reason / evidence + 复制诊断 JSON。
 * 服务详情抽屉与 Task 详情共用；集群概览不再有独立的阻塞面板。
 * 原文（reason / evidence）不做翻译，平台只补中文 hint。
 */
export function BlockedReasonRow({ item, testId = 'pool-blocked-item' }: { item: BlockedItem; testId?: string }) {
  const hint = item.blocked.hint?.trim()
  return (
    // 注意态用柔和底色 + 徽标表达，不再靠彩色左竖条
    <div data-testid={testId} className="rounded-lg border border-warn/20 bg-warn-chip/25 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="warn">{KIND_LABEL[item.kind] ?? item.kind}</Badge>
        <span className="text-2xs text-fg-3">{LAYER_LABEL[item.layer] ?? item.layer}</span>
        {item.subject ? <span className="break-all font-mono text-xs text-fg">{item.subject}</span> : <span className="text-xs text-fg-3">（池级）</span>}
        {item.namespace ? <span className="text-xs text-fg-3">{item.namespace}</span> : null}
        <span className="ml-auto">
          <CopyButton value={JSON.stringify(item.blocked, null, 2)} label="复制诊断 JSON" copiedLabel="已复制诊断 JSON" />
        </span>
      </div>
      {hint ? <p className="mt-1 break-words text-xs leading-5 text-fg-2">{hint}</p> : null}
      {item.blocked.reason || item.blocked.evidence.length > 0 ? (
        <details className="group mt-1.5">
          <summary
            className="inline-flex h-8 cursor-pointer list-none items-center gap-1 text-xs text-fg-3 hover:text-fg-2 [&::-webkit-details-marker]:hidden"
            data-testid="pool-evidence-toggle"
          >
            <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
            查看原始诊断（原因{item.blocked.evidence.length > 0 ? `与 ${item.blocked.evidence.length} 条证据` : ''}）
          </summary>
          <div className="mt-1 flex flex-col gap-1.5">
            <p className="break-all font-mono text-xs leading-5 text-fg-3">
              <span className="text-fg-2">原因原文：</span>
              {item.blocked.reason || '（无原文）'}
            </p>
            {item.blocked.evidence.length > 0 ? (
              <ul className="flex flex-col gap-1" data-testid="pool-evidence">
                {item.blocked.evidence.map((e, i) => (
                  <li key={i} className="break-all font-mono text-xs leading-5 text-fg-3">
                    <span className="text-fg-2">[{e.source}]</span>
                    {e.at ? <span className="ml-1.5 whitespace-nowrap">{formatClock(e.at)}</span> : null}
                    <span className="ml-1.5 break-all">{e.text}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  )
}

import { useCallback, useState } from 'react'
import { Maximize2, Minimize2 } from 'lucide-react'
import { DeployYamlInput } from '@/components/app/DeployYamlInput'
import { StackValuesInput } from '@/components/app/StackValuesInput'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Segmented } from '@/components/ui/segmented'
import { useToast } from '@/components/ui/toast'
import type { YamlEditorError } from '@/components/ui/yaml-editor'
import { stackView } from '@/lib/yaml-doc'

export type StackInputMode = 'structured' | 'raw'

/**
 * 声明了 `input_view: uc-stack-v3` 的 deploy runner 的输入工作区（D-90）。
 *
 * 与 `RunnerInputEditor`（jsonl 双模式）同一套口径：**默认视图是原文 YAML**，结构化是可选切换，
 * 切换有解析护栏（原文解析失败 / 顶层不是映射 / `roles` 不是具名映射列表时禁止切入并提示），
 * 两种模式读写的是同一个 `deploy.input` 原文。
 *
 * 展开时只保留弹窗内一份编辑器（工具栏也搬进弹窗，否则会被遮罩挡住点不到）。
 */
export function DeployStackInput({
  value,
  onChange,
  lintPos,
  position,
  errorMessage,
}: {
  value: string
  onChange: (next: string) => void
  lintPos: YamlEditorError | null
  position: YamlEditorError | null
  errorMessage: string | null
}) {
  const toast = useToast()
  const [mode, setMode] = useState<StackInputMode>('raw')
  const [expanded, setExpanded] = useState(false)

  const backToRaw = useCallback(() => setMode('raw'), [])

  const changeMode = (next: StackInputMode) => {
    if (next === 'structured') {
      const parsed = stackView(value)
      if (!parsed.ok) {
        toast({
          title: '暂时无法切换为结构化',
          description: `第 ${parsed.line} 行第 ${parsed.col} 列：${parsed.message}。请先在原文 YAML 中修正。`,
          tone: 'warn',
        })
        return
      }
      if (parsed.view.rolesError) {
        toast({
          title: '暂时无法切换为结构化',
          description: `${parsed.view.rolesError}。请先在原文 YAML 中修正。`,
          tone: 'warn',
        })
        return
      }
    }
    setMode(next)
  }

  const closeDialog = () => {
    setExpanded(false)
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLButtonElement>('[data-testid="deploy-stack-expand"]')?.focus({ preventScroll: true })
    })
  }

  const toolbar = (inDialog: boolean) => (
    <div className="flex flex-wrap items-center gap-1.5">
      <Segmented
        value={mode}
        onChange={changeMode}
        options={[
          { value: 'structured', label: '结构化' },
          { value: 'raw', label: '原文 YAML' },
        ]}
        ariaLabel={inDialog ? '展开 部署描述编辑模式' : '部署描述编辑模式'}
        testId={inDialog ? 'expanded-deploy-input-mode' : 'deploy-input-mode'}
      />
      {mode === 'structured' ? (
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          aria-label={inDialog ? '收起部署描述编辑器' : '展开部署描述编辑器'}
          data-testid={inDialog ? 'expanded-deploy-stack-collapse' : 'deploy-stack-expand'}
          icon={inDialog ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
          onClick={inDialog ? closeDialog : () => setExpanded(true)}
        >
          {inDialog ? '收起' : '展开'}
        </Button>
      ) : null}
    </div>
  )

  // 原文模式：编辑与展开都交给 DeployYamlInput（它自带大窗）。
  if (mode === 'raw') {
    return (
      <div className="flex flex-col gap-2">
        {toolbar(false)}
        <DeployYamlInput value={value} onChange={onChange} lintPos={lintPos} position={position} errorMessage={errorMessage} />
      </div>
    )
  }

  const structured = (
    <StackValuesInput
      value={value}
      onChange={onChange}
      testId={expanded ? 'expanded-stack-values-input' : 'stack-values-input'}
      ariaLabel={expanded ? '展开 部署描述结构化编辑' : '部署描述结构化编辑'}
      onInvalidValue={backToRaw}
    />
  )

  if (!expanded) {
    return (
      <div className="flex flex-col gap-2">
        {toolbar(false)}
        {structured}
      </div>
    )
  }

  return (
    <Dialog
      open
      onClose={closeDialog}
      size="xl"
      initialFocus="panel"
      title="deploy.input"
      description="部署描述 · 结构化编辑 · 内容实时同步到服务来源草稿"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto">
        {toolbar(true)}
        {structured}
      </div>
    </Dialog>
  )
}

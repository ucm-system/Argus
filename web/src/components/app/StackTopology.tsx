import { Gauge, GitFork, Link2, Network } from 'lucide-react'
import { StackFieldTree } from '@/components/app/StackFieldTree'
import {
  StackCheck,
  StackChecks,
  StackField,
  StackGrid,
  StackPaneHeading,
  StackTask,
  examplePlaceholder,
} from '@/components/app/stack-form'
import { MANAGED_TOP_KEYS, TOP_FIELD_COPY } from '@/components/app/stack-field-copy'
import type { StackExample } from '@/components/app/stack-guidance'
import { Input, Select } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { StackRole, YamlChange } from '@/lib/yaml-doc'

/**
 * 「方案关系」面板：角色之间怎么连——对外服务入口、调度与监控、启动依赖。
 * 整个方案的默认值（`podDefaults` / `podOverrides` / `environment` / 其他顶层键）收在最后的「高级设置」里。
 *
 * 语义不变：每个控件仍是往同一份 `deploy.input` 原文上打 `YamlChange`。
 */
export function StackTopology({
  roles,
  values,
  commit,
  testId,
  example,
}: {
  roles: StackRole[]
  values: Record<string, unknown>
  commit: (changes: YamlChange[]) => void
  testId: string
  /** runner.yaml placeholder 解析出的示例（示例值来源） */
  example: StackExample | null
}) {
  const roleNames = roles.map((role) => role.name)
  const service = asObject(values['service'])
  const serviceRole = typeof service['role'] === 'string' ? (service['role'] as string) : ''
  const monitoring = asObject(values['monitoring'])
  const serviceMonitor = asObject(monitoring['serviceMonitor'])
  const environment = asObject(values['environment'])
  const gang = Array.isArray(values['gang']) ? (values['gang'] as unknown[]) : []
  const monitoringRoles = Array.isArray(monitoring['roles']) ? (monitoring['roles'] as unknown[]) : []

  const toggleInList = (path: YamlChange['path'], list: unknown[], name: string, checked: boolean) => {
    const next = checked ? [...list, name] : list.filter((item) => item !== name)
    commit([{ path, value: next }])
  }

  return (
    <div className="flex flex-col gap-4">
      <StackPaneHeading title="方案关系" />

      {roleNames.length === 0 ? (
        <p className="text-xs text-fg-3">添加角色后，才能选择服务入口、联合调度成员和启动依赖。</p>
      ) : null}

      <StackTask
        title="对外服务入口"
        description="平台按它找到对外提供服务的那个角色；不声明的话部署会一直等不到就绪。"
        icon={<Network />}
        summary={
          <span className={cn('inline-flex items-center gap-1', serviceRole ? 'text-primary-text' : 'text-warn-text')}>
            <Link2 className="size-3" aria-hidden />
            {routePreview(roles, service)}
          </span>
        }
      >
        <StackGrid className="@2xl:grid-cols-3">
          <StackField
            label="服务入口角色"
            required
            missing={roleNames.length > 0 && !serviceRole}
            hint={topCopy('service').hint}
            hintName="service"
            controlId={`${testId}-service-role`}
            note={roleNames.length === 0 ? '先在「角色」里添加角色' : undefined}
          >
            <Select
              id={`${testId}-service-role`}
              aria-label="服务入口角色"
              data-testid={`${testId}-service-role`}
              value={typeof service['role'] === 'string' ? (service['role'] as string) : ''}
              onChange={(event) =>
                commit([
                  {
                    path: ['service', 'role'],
                    value: event.target.value === '' ? undefined : event.target.value,
                  },
                ])
              }
            >
              <option value="">（未声明）</option>
              {roleNames.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </Select>
          </StackField>
          <StackField label="Service 类型">
            <Input
              aria-label="Service 类型"
              placeholder={examplePlaceholder(exampleTextOf(example?.view.values['service'], 'type'), 'ClusterIP')}
              value={typeof service['type'] === 'string' ? (service['type'] as string) : ''}
              onChange={(event) =>
                commit([{ path: ['service', 'type'], value: event.target.value === '' ? undefined : event.target.value }])
              }
            />
          </StackField>
          <StackField label="Service 端口">
            <Input
              aria-label="Service 端口"
              inputMode="numeric"
              placeholder={examplePlaceholder(exampleTextOf(example?.view.values['service'], 'port'), '80')}
              value={service['port'] === undefined || service['port'] === null ? '' : String(service['port'])}
              onChange={(event) => {
                const raw = event.target.value.trim()
                if (raw === '') {
                  commit([{ path: ['service', 'port'], value: undefined }])
                  return
                }
                const numeric = Number(raw)
                if (Number.isNaN(numeric)) return
                commit([{ path: ['service', 'port'], value: numeric }])
              }}
            />
          </StackField>
        </StackGrid>
      </StackTask>

      <StackTask title="调度与监控" description="队列决定 Pod 提交到哪；联合调度成员必须同时启动。" icon={<Gauge />}>
        <StackGrid>
          <StackField
            label={topCopy('queue').label}
            required
            missing={typeof environment['queue'] !== 'string' || !environment['queue']}
            hint={topCopy('queue').hint}
            hintName="environment.queue"
            controlId={`${testId}-queue`}
          >
            <Input
              id={`${testId}-queue`}
              aria-label="Volcano 队列"
              data-testid={`${testId}-queue`}
              placeholder={examplePlaceholder(exampleTextOf(example?.view.values['environment'], 'queue'), topCopy('queue').placeholder)}
              value={typeof environment['queue'] === 'string' ? (environment['queue'] as string) : ''}
              onChange={(event) =>
                commit([{ path: ['environment', 'queue'], value: event.target.value === '' ? undefined : event.target.value }])
              }
            />
          </StackField>
          <StackField group label={topCopy('gang').label} hint={topCopy('gang').hint} hintName="gang">
            <StackChecks>
              {roleNames.length === 0 ? <span className="text-2xs text-fg-3">—</span> : null}
              {roleNames.map((name) => (
                <StackCheck key={name} checked={gang.includes(name)} onChange={(checked) => toggleInList(['gang'], gang, name, checked)}>
                  {name}
                </StackCheck>
              ))}
            </StackChecks>
          </StackField>
          <StackField group label={topCopy('monitoring').label} hint={topCopy('monitoring').hint} hintName="monitoring">
            <StackChecks>
              {roleNames.length === 0 ? <span className="text-2xs text-fg-3">—</span> : null}
              {roleNames.map((name) => (
                <StackCheck
                  key={name}
                  checked={monitoringRoles.includes(name)}
                  onChange={(checked) => toggleInList(['monitoring', 'roles'], monitoringRoles, name, checked)}
                >
                  {name}
                </StackCheck>
              ))}
              <StackCheck
                checked={serviceMonitor['enabled'] === true}
                onChange={(checked) => commit([{ path: ['monitoring', 'serviceMonitor', 'enabled'], value: checked }])}
              >
                创建 ServiceMonitor
              </StackCheck>
            </StackChecks>
          </StackField>
        </StackGrid>
      </StackTask>

      <StackTask title="启动依赖" description="一个角色要等哪些角色先起来；PD 分离的 proxy 通常依赖 prefill 与 decode。" icon={<GitFork />}>
        {roles.length === 0 ? (
          <p className="text-xs text-fg-3">—</p>
        ) : roles.length === 1 ? (
          <p className="text-xs text-fg-3">只有这一个角色，无可依赖对象。</p>
        ) : (
          <StackGrid>
            {roles.map((role, roleIndex) => {
              const dependencies = Array.isArray(role['dependencies']) ? (role['dependencies'] as unknown[]) : []
              return (
                <StackField key={role.name} group label={`${role.name} 依赖`}>
                  <StackChecks>
                    {roleNames
                      .filter((name) => name !== role.name)
                      .map((name) => (
                        <StackCheck
                          key={name}
                          checked={dependencies.includes(name)}
                          onChange={(checked) => {
                            const next = checked
                              ? [...dependencies, name]
                              : dependencies.filter((item) => item !== name)
                            commit([{ path: ['roles', roleIndex, 'dependencies'], value: next }])
                          }}
                        >
                          {name}
                        </StackCheck>
                      ))}
                  </StackChecks>
                </StackField>
              )
            })}
          </StackGrid>
        )}
      </StackTask>

      {/* 高级设置：没有专用控件的字段都走通用字段树，默认折叠 */}
      <details className="border-t border-line-soft pt-4" data-testid={`${testId}-advanced`}>
        <summary className="cursor-pointer text-xs text-fg-2">高级设置 · 整个方案的默认值</summary>
        <div className="mt-2 flex flex-col divide-y divide-line-soft">
          {(['podDefaults', 'podOverrides', 'environment'] as const).map((key) => (
            <details key={key} className="py-2" data-testid={`${testId}-${key}`}>
              <summary className="flex cursor-pointer items-center gap-1 text-xs text-fg-2">
                <span>{topCopy(key).label}</span>
                <code className="font-mono text-2xs text-fg-3">{key}</code>
              </summary>
              <div className="mt-2">
                <StackFieldTree
                  name={key}
                  path={[key]}
                  value={values[key]}
                  commit={commit}
                  hint={topCopy(key).hint}
                  excluded={key === 'environment' ? ['queue'] : []}
                  testId={`${testId}-${key}-tree`}
                />
              </div>
            </details>
          ))}

          <details className="py-2" data-testid={`${testId}-other`}>
            <summary className="cursor-pointer text-xs text-fg-2">其他顶层字段（不在上面表单里的键）</summary>
            <div className="mt-2">
              <StackFieldTree
                name="顶层"
                path={[]}
                value={values}
                commit={commit}
                excluded={MANAGED_TOP_KEYS}
                root
                testId={`${testId}-root-tree`}
              />
            </div>
          </details>
        </div>
      </details>
    </div>
  )
}

/** noUncheckedIndexedAccess：文案表按 key 取，缺项回退到键名（不猜语义）。 */
function topCopy(key: string) {
  return TOP_FIELD_COPY[key] ?? { label: key, hint: '' }
}

/** 从示例对象里取一个键的可读文本（示例值优先于手写 placeholder）。 */
function exampleTextOf(container: unknown, key: string): string | undefined {
  if (typeof container !== 'object' || container === null || Array.isArray(container)) return undefined
  const value = (container as Record<string, unknown>)[key]
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

/** 服务入口的实时路由：Service 端口 → 入口角色的第一个 HTTP 端口。 */
function routePreview(roles: StackRole[], service: Record<string, unknown>): string {
  const name = typeof service['role'] === 'string' ? (service['role'] as string) : ''
  if (!name) return '未声明'
  const role = roles.find((item) => item.name === name)
  if (!role) return `${name} 不在角色列表里`
  const ports = asObject(role['http'])['ports']
  const target = Array.isArray(ports) && ports.length > 0 ? String(ports[0]) : '未填端口'
  const port = service['port'] === undefined || service['port'] === null ? '未填' : String(service['port'])
  return `Service ${port} → ${name}:${target}`
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

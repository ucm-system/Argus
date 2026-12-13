/**
 * 用户展示名目录（issue #322：身份继续用工号，UI 展示 IdP 姓名）。
 *
 * - 模块级缓存：登录态就绪后拉一次 `GET /api/v1/users`（全量；行数量级 = 组织内
 *   用过 Argus 的人数），登录态变化（重新登录/模式切换）时失效重拉；
 * - `nameOf(subOrActor)`：剥掉 `user:` / `system:` 前缀后查表，查不到**原样返回**
 *   （历史提交人 / dev / 服务账号回落工号，不出现空白或 null）；
 * - 展示名只用于 UI，不参与鉴权与筛选取值（筛选仍提交工号）。
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '@/api'
import { getAuthState, subscribeAuth } from '@/api/auth'
import type { UserDirectoryEntry } from '@/api/types'

let cache: Map<string, string> | null = null
let loadedOnce = false
let inflight: Promise<void> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** 剥掉 actor 前缀（user:xxx / system:xxx）取工号。 */
function bareSubject(value: string): string {
  const trimmed = value.trim()
  const idx = trimmed.indexOf(':')
  return idx > 0 ? trimmed.slice(idx + 1).trim() : trimmed
}

/** 目录未拉过时静默拉取；登录态未探测完（ready=false）时等广播后再来。 */
function ensureLoaded(): void {
  if (inflight || loadedOnce) return
  if (!getAuthState().ready) return
  inflight = api
    .listUsers()
    .then((items: UserDirectoryEntry[]) => {
      const map = new Map<string, string>()
      for (const it of items) map.set(it.sub, it.display_name)
      cache = map
      loadedOnce = true
      emit()
    })
    .catch(() => {
      // 目录拉不到不影响功能：nameOf 原样返回工号。
      cache = null
      loadedOnce = true
      emit()
    })
    .finally(() => {
      inflight = null
    })
}

export function useUserNames(): { nameOf: (subOrActor: string | undefined | null) => string } {
  const [version, setVersion] = useState(0)
  useEffect(() => {
    const bump = (): void => setVersion((n) => n + 1)
    const offAuth = subscribeAuth(() => {
      // 登录态变化（重新登录 / 模式切换）→ 目录失效重拉。
      cache = null
      loadedOnce = false
      ensureLoaded()
      bump()
    })
    listeners.add(bump)
    ensureLoaded()
    return () => {
      listeners.delete(bump)
      offAuth()
    }
  }, [])
  const nameOf = useCallback(
    (subOrActor: string | undefined | null): string => {
      void version // 订阅缓存更新（nameOf 读模块级 Map，依赖 version 触发重渲染）
      if (!subOrActor) return ''
      const sub = bareSubject(subOrActor)
      return cache?.get(sub) ?? subOrActor
    },
    [version],
  )
  return { nameOf }
}

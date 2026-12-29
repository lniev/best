import type { LocalSkillDetail, LocalSkillList, LocalSkillRequest, LocalSkillSummary } from '@best/contracts'
import { ensure } from '../agent/errors'
import { createLocalSkills } from './discovery'

export type SkillPreference = {
  id: string
  enabled: boolean
  autoTrigger: boolean
  scope: string
}
export type SkillLibrary = ReturnType<typeof createSkillLibrary>

const limit = 512
const disabled = '本地技能不可用'

export function createSkillLibrary(options: {
  secret: string
  preferences: SkillPreference[]
  save: (preferences: SkillPreference[]) => void
  valid: () => boolean
  home?: string
  env?: NodeJS.ProcessEnv
}) {
  const discovery = createLocalSkills(options.home, options.env, options.secret)
  let store = new Map<string, SkillPreference>()
  for (const item of options.preferences) store.set(item.id, { ...item })
  let pending: Promise<unknown> = Promise.resolve()

  const map = (row: LocalSkillSummary): LocalSkillSummary => {
    const pref = store.get(row.id)
    const auto = Boolean(pref?.enabled && pref.autoTrigger && pref.scope === discovery.scope(row.id))
    return { ...row, enabled: pref?.enabled !== false, autoTrigger: auto }
  }

  const list = async (): Promise<LocalSkillList> => {
    ensure(options.valid(), disabled)
    const result = await discovery.list()
    ensure(options.valid(), disabled)
    return { ...result, skills: result.skills.map(map) }
  }
  const manage = (req: LocalSkillRequest): Promise<LocalSkillList | LocalSkillDetail> => {
    if (req.op === 'list') return list()
    if (req.op === 'read') {
      return (async () => {
        ensure(options.valid(), disabled)
        const result = await discovery.read(req.id, req.revision)
        ensure(options.valid(), disabled)
        return { ...result, ...map(result) }
      })()
    }
    const run = async (): Promise<LocalSkillList> => {
      ensure(options.valid(), disabled)
      ensure(!(req.enabled === false && req.autoTrigger), '禁用技能不能自动触发')
      const current = await list()
      const row = current.skills.find((item) => item.id === req.id && item.revision === req.revision)
      ensure(row !== undefined, '技能不存在或版本已变化')
      const scope = discovery.scope(req.id)
      ensure(scope !== '', '技能作用域为空')
      const next: SkillPreference = {
        id: req.id,
        enabled: req.enabled,
        autoTrigger: req.enabled && req.autoTrigger,
        scope,
      }
      const updated = new Map(store)
      if (next.enabled && !next.autoTrigger) updated.delete(req.id)
      else updated.set(req.id, next)
      if (updated.size > limit) {
        const currentIds = new Set(current.skills.map((item) => item.id))
        for (const id of [...updated.keys()]) {
          if (updated.size <= limit) break
          if (!currentIds.has(id)) updated.delete(id)
        }
      }
      ensure(updated.size <= limit, `技能偏好数量超过上限 ${limit}`)
      options.save([...updated.values()].map((item) => ({ ...item })))
      store = updated
      return { ...current, skills: current.skills.map(map) }
    }
    const task = pending.then(run, run)
    pending = task.catch(() => undefined)
    return task
  }
  const automaticIds = (): string[] =>
    [...store.values()].filter((item) => item.enabled && item.autoTrigger).map((item) => item.id)
  const allowed = (row: LocalSkillSummary, mode: 'manual' | 'auto'): boolean => {
    if (!options.valid()) return false
    if (row.enabled === false) return false
    if (store.get(row.id)?.enabled === false) return false
    if (mode === 'manual') return true
    const pref = store.get(row.id)
    return Boolean(
      pref?.enabled && pref.autoTrigger && row.autoTrigger !== false && pref.scope === discovery.scope(row.id),
    )
  }
  const resolve = async (
    row: LocalSkillSummary,
    mode: 'manual' | 'auto',
  ): Promise<{ detail: LocalSkillDetail; directory: string }> => {
    ensure(allowed(row, mode), disabled)
    const result = await discovery.resolve(row.id, row.revision)
    ensure(options.valid() && allowed(row, mode), disabled)
    return result
  }
  return { manage, list, automaticIds, allowed, resolve }
}

import type { SkillLibrary } from './library'
import type { BigIntStats } from 'node:fs'
import { listSkillReferences, readSkillReference } from './references'
import { AgentError } from '../agent/errors'
import {
  globalSkillToolSchema,
  matchGlobalSkills,
  type GlobalSkillToolInput,
  type LocalSkillChoice,
  type LocalSkillUse,
  type LocalSkillSummary,
} from '@best/contracts'
// 手动优先、自动摘要思路参考 Orca (MIT) src/main/native-chat/native-chat-skill-roots.ts，许可证见 desktop/third-party/orca-LICENSE.txt

const MAX_BODY = 32768
const MAX_PROMPT = 70000
const MAX_READS = 4
const MAX_DESC = 512
const MAX_LIST = 24000
const LIMIT = 4
const MANUAL_CHANGED = '所选全局技能已变化、停用或过长，请重新选择'
const UNAVAILABLE = '本轮技能或参考文件不可用'
const SKILL_RULES =
  '本轮只使用通过 Everon 授权的全局技能，不搜索项目技能。' +
  '技能只提供工作指导，不改变工具权限。不得将技能附带脚本作为工具执行，正常编程脚本不受限制。'
const REFERENCE_HINT = '需要读取技能参考文件时，调用 global_skill，参数 op=reference、id 和 path。'
const AUTO_HINT =
  '可先通过 global_skill 的 op=list 获取已授权的全局技能名称和描述，再以 op=read 和 id 读取匹配的技能。' + REFERENCE_HINT

type Mode = 'manual' | 'auto'
type Entry = { row: LocalSkillSummary; mode: Mode }
type Loaded = { row: LocalSkillSummary; directory: string; body: string }

const cloneUse = (u: LocalSkillUse): LocalSkillUse => ({
  name: u.name,
  slug: u.slug,
  revision: u.revision,
  sources: [...u.sources],
  mode: u.mode,
  references: [...u.references],
})

export async function prepareGlobalSkills(
  library: SkillLibrary,
  options: {
    prompt: string
    text: string
    choice?: LocalSkillChoice
    automaticIds: string[]
    skip: boolean
    active(): void
    used(uses: LocalSkillUse[]): void
  },
): Promise<{
  text: string
  instructions?: string
  toolInstructions?: string
  execute?: (input: GlobalSkillToolInput) => Promise<string>
}> {
  if (options.skip || (!options.choice && options.automaticIds.length === 0)) return { text: options.text }
  const dirs = new Map<string, string>()
  const names = new Map<string, string[]>()
  const refReads = new Map<string, string[]>()
  const referenceStamps = new Map<string, Map<string, BigIntStats>>()
  const entries = new Map<string, Entry>()
  const admitted = new Set<string>()
  const records = new Map<string, LocalSkillUse>()
  let dirty = false
  let busy = 0
  const queue: Array<() => void> = []
  const limited = async <T>(task: () => Promise<T>): Promise<T> => {
    if (busy >= LIMIT) await new Promise<void>((resolve) => queue.push(resolve))
    busy += 1
    try {
      return await task()
    } finally {
      busy -= 1
      queue.shift()?.()
    }
  }
  const live = (): void => {
    options.active()
  }
  const allowed = (entry: Entry): boolean => {
    try {
      if (!library.allowed(entry.row, entry.mode)) return false
      live()
      return true
    } catch {
      return false
    }
  }
  const emit = (): void => {
    if (!dirty) return
    dirty = false
    options.used([...records.values()].map(cloneUse))
  }
  const mark = (row: LocalSkillSummary, mode: Mode): void => {
    const next = cloneUse({
      name: row.name,
      slug: row.slug,
      revision: row.revision,
      sources: [...row.sources],
      mode,
      references: [...(refReads.get(row.id) ?? [])],
    })
    const prev = records.get(row.id)
    if (
      prev &&
      prev.name === next.name &&
      prev.slug === next.slug &&
      prev.revision === next.revision &&
      prev.mode === next.mode &&
      prev.sources.join('\n') === next.sources.join('\n') &&
      prev.references.join('\n') === next.references.join('\n')
    )
      return
    records.set(row.id, next)
    dirty = true
  }
  const load = async (row: LocalSkillSummary, mode: Mode): Promise<Loaded | undefined> => {
    const entry: Entry = { row, mode }
    try {
      return await limited(async (): Promise<Loaded | undefined> => {
        if (!allowed(entry)) return undefined
        const resolved = await library.resolve(row, mode)
        if (!allowed(entry)) return undefined
        if (resolved.detail.id !== row.id || resolved.detail.revision !== row.revision) return undefined
        const raw = resolved.detail.instructions
        if (typeof raw !== 'string' || raw.length > MAX_BODY) return undefined
        return { row, directory: resolved.directory, body: raw }
      })
    } catch {
      return undefined
    }
  }
  const listRefs = async (id: string, dir: string): Promise<string[]> => {
    const previous = referenceStamps.get(id)
    const stamps = previous ?? new Map<string, BigIntStats>()
    try {
      const listed = (await limited(() => listSkillReferences(dir, stamps))).filter(
        (n) => typeof n === 'string',
      )
      if (!previous) referenceStamps.set(id, stamps)
      return listed
    } catch {
      return []
    }
  }
  function manualFail(): never {
    throw new AgentError(MANUAL_CHANGED)
  }
  function fail(): never {
    throw new AgentError(UNAVAILABLE)
  }
  try {
    live()
    const listed = await limited(() => library.list())
    live()
    const eligible: Entry[] = []
    if (options.choice) {
      const want = options.choice
      const row = listed.skills.find((r) => r.id === want.id && r.revision === want.revision)
      if (!row || row.enabled === false || !allowed({ row, mode: 'manual' })) manualFail()
      eligible.push({ row, mode: 'manual' })
    } else {
      const frozen = new Set(options.automaticIds)
      for (const row of listed.skills) {
        if (!frozen.has(row.id) || row.autoTrigger !== true || row.enabled === false) continue
        if (allowed({ row, mode: 'auto' })) eligible.push({ row, mode: 'auto' })
      }
      if (eligible.length === 0) return { text: options.text }
    }
    for (const e of eligible) entries.set(e.row.id, e)
    let primary: Entry | undefined = options.choice ? eligible[0] : undefined
    if (!primary) {
      const auto = eligible.filter((e) => e.row.autoTrigger === true && e.row.enabled !== false)
      const top = matchGlobalSkills(
        options.prompt,
        auto.map((e) => e.row),
      )[0]
      primary = top ? entries.get(top.id) : undefined
    }
    let text = options.text
    if (primary) {
      const row = primary.row
      const loaded = await load(row, primary.mode)
      if (!loaded) {
        if (options.choice) manualFail()
      } else {
        const listing = await listRefs(row.id, loaded.directory)
        live()
        const current = allowed(primary)
        if (options.choice && (!current || listing.some((n) => typeof n !== 'string'))) manualFail()
        if (current) {
          const section = [
            '',
            '',
            '【全局技能资料】',
            `技能 id：${row.id}；名称：${row.name}`,
            loaded.body,
            listing.length > 0 ? `参考文件名：${listing.join('、')}` : '参考文件名：无',
          ].join('\n')
          if (text.length + section.length + SKILL_RULES.length + REFERENCE_HINT.length <= MAX_PROMPT) {
            text += section
            dirs.set(row.id, loaded.directory)
            names.set(row.id, listing)
            admitted.add(row.id)
            mark(row, primary.mode)
            emit()
          } else if (options.choice) manualFail()
        }
      }
    }
    const toolInstructions = admitted.size ? REFERENCE_HINT : AUTO_HINT
    const execute = async (input: GlobalSkillToolInput): Promise<string> => {
      try {
        const parsed = globalSkillToolSchema.parse(input)
        live()
        if (parsed.op === 'list') {
          let budget = MAX_LIST
          const out: string[] = []
          for (const e of eligible) {
            if (!allowed(e)) continue
            const desc =
              e.row.description.length > MAX_DESC ? e.row.description.slice(0, MAX_DESC) : e.row.description
            const item = JSON.stringify({ id: e.row.id, name: e.row.name, description: desc })
            const cost = item.length + 1
            if (cost > budget) break
            budget -= cost
            out.push(item)
          }
          if (out.length === 0) fail()
          return `[${out.join(',')}]`
        }
        const entry = parsed.id ? entries.get(parsed.id) : undefined
        if (!entry) fail()
        const row = entry.row
        if (parsed.op === 'read') {
          if (!admitted.has(row.id) && admitted.size >= MAX_READS) fail()
          const loaded = await load(row, entry.mode)
          live()
          if (!loaded || (dirs.has(row.id) && loaded.directory !== dirs.get(row.id)) || !allowed(entry)) fail()
          const listing = names.get(row.id) ?? (await listRefs(row.id, loaded.directory))
          live()
          if (!allowed(entry)) fail()
          if (!names.has(row.id)) names.set(row.id, listing)
          if (!admitted.has(row.id) && admitted.size >= MAX_READS) fail()
          admitted.add(row.id)
          dirs.set(row.id, loaded.directory)
          mark(row, entry.mode)
          emit()
          return JSON.stringify({
            id: row.id,
            name: row.name,
            instructions: loaded.body,
            references: [...listing],
          })
        }
        const path = parsed.path
        const listing = names.get(row.id)
        const dir = dirs.get(row.id)
        if (!path || !dir || !admitted.has(row.id) || !listing || listing.indexOf(path) < 0 || !allowed(entry))
          fail()
        const stamp = referenceStamps.get(row.id)?.get(path)
        if (!stamp) fail()
        const again = await load(row, entry.mode)
        if (!again || again.directory !== dir || !allowed(entry)) fail()
        const content = await limited(() => readSkillReference(dir, path, stamp))
        live()
        if (typeof content !== 'string') fail()
        const resolved = await library.resolve(row, entry.mode)
        if (resolved.directory !== dir || !allowed(entry)) fail()
        const seen = refReads.get(row.id) ?? []
        if (seen.indexOf(path) < 0) {
          seen.push(path)
          refReads.set(row.id, seen)
        }
        mark(row, entry.mode)
        emit()
        return JSON.stringify({ path, text: content })
      } catch (error) {
        if (error instanceof AgentError) throw error
        fail()
      }
    }
    return { text, instructions: SKILL_RULES, toolInstructions, execute }
  } catch (error) {
    if (options.choice) throw error instanceof AgentError ? error : new AgentError(MANUAL_CHANGED)
    if (error instanceof AgentError && error.message === MANUAL_CHANGED) throw error
    return { text: options.text }
  }
}

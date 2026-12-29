import { createHmac, randomBytes } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  localSkillDetailSchema,
  localSkillListSchema,
  localSkillSummarySchema,
  type LocalSkillDetail,
  type LocalSkillList,
  type LocalSkillSummary,
} from '@best/contracts'
import { AgentError, ensure } from '../agent/errors'
import { readSkillFile } from './reader'
import { skillRoots, type SkillRoot } from './sources'
import { allowedSkillDirectory, walkSkills, type Candidate } from './walk'

export function createLocalSkills(
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  secret: string | Buffer = randomBytes(32),
) {
  let records = new Map<string, { summary: LocalSkillSummary; locations: Candidate[] }>()
  let pending: Promise<LocalSkillList> | undefined
  const rootsMatching = (roots: SkillRoot[], root: SkillRoot) =>
    roots.some((item) => item.path === root.path && item.label === root.label)
  const rootExists = (entry: Candidate, roots: SkillRoot[]) => rootsMatching(roots, entry.root)
  const instructionsLost = '技能已变化，请刷新重试'

  // 路径去重参考 Orca src/main/skills/discovery/skill-native-discovery.ts (MIT desktop/third-party/orca-LICENSE.txt)
  async function list(): Promise<LocalSkillList> {
    const run = async (): Promise<LocalSkillList> => {
      const scanned = await walkSkills(await skillRoots(home, env), home)
      const groups = new Map<string, { locations: Candidate[] }>()
      for (const candidate of scanned.candidates) {
        const group = groups.get(candidate.physical)
        if (group) group.locations.push(candidate)
        else groups.set(candidate.physical, { locations: [candidate] })
      }
      const next = new Map<string, { summary: LocalSkillSummary; locations: Candidate[] }>()
      const warnings: string[] = []
      let damaged = 0
      let overflow = false
      for (const [physical, group] of [...groups].sort(([, a], [, b]) =>
        a.locations[0].logical.localeCompare(b.locations[0].logical),
      )) {
        if (next.size >= 512) {
          overflow = true
          break
        }
        let file
        try {
          file = await readSkillFile(physical)
        } catch {
          damaged++
          continue
        }
        if (!file) {
          damaged++
          continue
        }
        const id = createHmac('sha256', secret)
          .update(JSON.stringify([file.slug, file.name, file.revision]))
          .digest('hex')
        const labels = [...new Set(group.locations.map((item) => item.root.label))]
        const existing = next.get(id)
        if (existing) {
          const merged = [...new Set([...existing.summary.sources, ...labels])]
          if (merged.length > 64) overflow = true
          const summary = localSkillSummarySchema.safeParse({
            ...existing.summary,
            sources: merged.slice(0, 64),
          })
          if (!summary.success) {
            damaged++
            continue
          }
          next.set(id, { summary: summary.data, locations: [...existing.locations, ...group.locations] })
          continue
        }
        if (labels.length > 64) overflow = true
        const summary = localSkillSummarySchema.safeParse({
          id,
          revision: file.revision,
          name: file.name,
          slug: file.slug,
          description: file.description,
          sources: labels.slice(0, 64),
        })
        if (!summary.success) {
          damaged++
          continue
        }
        next.set(id, { summary: summary.data, locations: group.locations })
      }
      const skills = [...next.values()]
        .map((record) => record.summary)
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 512)
      if (damaged) warnings.push(`发现 ${damaged} 个技能缺失或已损坏`)
      if (scanned.unreadable) warnings.push(`有 ${scanned.unreadable} 个技能目录无法读取`)
      if (scanned.truncated || overflow) warnings.push('技能数量超出限制，部分技能未显示')
      const result = localSkillListSchema.parse({ skills, warnings, truncated: scanned.truncated || overflow })
      records = new Map(skills.map((summary) => [summary.id, next.get(summary.id)!]))
      return result
    }
    if (!pending)
      pending = run().finally(() => {
        pending = undefined
      })
    return pending
  }

  async function resolve(
    id: string,
    revision: string,
  ): Promise<{ detail: LocalSkillDetail; directory: string }> {
    const record = records.get(id)
    ensure(record && record.summary.revision === revision, instructionsLost)
    const roots = await skillRoots(home, env)
    for (const entry of record.locations) {
      const rootValid = rootExists(entry, roots)
      if (!rootValid || !allowedSkillDirectory(entry.physical, roots, home)) continue
      const resolved = await realpath(entry.logical).catch(() => undefined)
      if (resolved !== entry.physical) continue
      const file = await readSkillFile(entry.physical).catch(() => undefined)
      if (!file || file.revision !== revision) continue
      const recheck = await realpath(entry.logical).catch(() => undefined)
      const current = records.get(id)
      const entryValid = recheck === entry.physical
      const currentValid =
        current !== undefined &&
        current.summary.revision === revision &&
        current.locations.some(
          (item) =>
            item.logical === entry.logical && item.physical === entry.physical && rootExists(item, roots),
        )
      if (!entryValid || !currentValid) continue
      return {
        detail: localSkillDetailSchema.parse({ ...current.summary, instructions: file.instructions }),
        directory: entry.physical,
      }
    }
    throw new AgentError(instructionsLost)
  }

  async function read(id: string, revision: string): Promise<LocalSkillDetail> {
    return (await resolve(id, revision)).detail
  }

  function scope(id: string): string {
    const record = records.get(id)
    if (!record) return ''
    const dirs = [...new Set(record.locations.map((item) => item.physical))].sort()
    return createHmac('sha256', secret).update(JSON.stringify([id, dirs])).digest('hex')
  }

  return { list, read, resolve, scope }
}

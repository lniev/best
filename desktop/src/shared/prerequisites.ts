import type { GuideOverview, GuideTopic } from '@best/contracts'
import { DirectedGraph } from 'graphology'

/** 前置学习计划：`known` 为已掌握且无需复习的前置，`gaps` 为未学过/未掌握/待复习的前置。 */
export type PrerequisitePlan = { known: string[]; gaps: string[] }

/** 从目标向前追溯的前置深度上限（不含目标自身）。 */
const MAX_DEPTH = 2
/** 输出的前置概念总数上限。 */
const MAX_TOTAL = 4

/** 概念名归一化键：trim + NFKC + 小写 + 折叠空白；空串视为无效。 */
export function normalizeConceptName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 概念可用名称：唯一原名与 definition.aliases（不含 sources.name 等其它名称）。 */
function topicNames(topic: GuideTopic): Set<string> {
  const keys = new Set<string>()
  const add = (value: string | undefined): void => {
    const key = value ? normalizeConceptName(value) : ''
    if (key) keys.add(key)
  }
  add(topic.concept)
  for (const alias of topic.definition?.aliases ?? []) add(alias)
  return keys
}

/** 主题是否「已掌握且无到期复习」。 */
function isMasteredNow(topic: GuideTopic): boolean {
  if (topic.status !== 'known') return false
  // 带到期时间且已到期时仍需要复习，不算已掌握。
  if (typeof topic.due === 'number' && Number.isFinite(topic.due) && topic.due <= Date.now()) return false
  return true
}

/** 声明的前置（去重、排除自身）；`key` 用于匹配，`name` 用于输出（trim 后的声明原文）。 */
function declared(target: GuideTopic): { key: string; name: string }[] {
  const self = normalizeConceptName(target.concept)
  const seen = new Map<string, string>()
  for (const raw of target.definition?.prerequisites ?? []) {
    const key = normalizeConceptName(raw)
    if (key && key !== self && !seen.has(key)) seen.set(key, raw.trim())
  }
  return [...seen].map(([key, name]) => ({ key, name }))
}

/**
 * 计算目标主题的前置学习计划。
 *
 * 仅依据概念声明的 `definition.prerequisites`，按名字与本地概念（唯一原名或别名）匹配；
 * 有声明但本地未收录或多义的前置仅放入 `gaps` 且不展开；结果较基础的在前，深度 ≤ 2、总数 ≤ 4。
 */
export function prerequisitePlan(overview: GuideOverview, targets: readonly GuideTopic[]): PrerequisitePlan {
  if (!targets.some(t=>t.definition?.prerequisites?.length)) return {known:[],gaps:[]}
  const topics = overview.topics
  // 全部名字（唯一原名与别名）-> 唯一 Topic 序号；同名多义记为 null。
  const index = new Map<string, number | null>()
  for (const [i, topic] of topics.entries()) {
    for (const name of topicNames(topic)) {
      const cur = index.get(name)
      index.set(name, cur === undefined || cur === i ? i : null)
    }
  }
  const uniqueOf = (key: string): number | undefined => {
    const id = index.get(key)
    return typeof id === 'number' ? id : undefined
  }
  // 懒构图：节点 id 为 Topic 序号；仅访问目标和展开的前置时合并节点与邻接边（指向更基础前置）。
  const graph = new DirectedGraph()
  const expand = (id: number): void => {
    graph.mergeNode(id)
    for (const pre of declared(topics[id]!)) {
      const preId = uniqueOf(pre.key)
      if (preId !== undefined) graph.mergeDirectedEdge(id, preId)
    }
  }

  // id 为 Topic 序号；-1 表示未收录/多义前置（只进 gaps，不展开）。
  type Item = { key: string; name: string; id: number; depth: number }
  const chosen = new Map<string, Item>()
  const seen = new Set(targets.map((target) => normalizeConceptName(target.concept)))
  const add = (key: string, name: string, depth: number): Item => {
    const id = uniqueOf(key) ?? -1
    if(id>=0) key = normalizeConceptName(topics[id].concept)
    const existing = chosen.get(key)
    if (existing) return existing
    const entry = { key, name: id < 0 ? name : topics[id]!.concept, id, depth }
    if (!seen.has(key)) {
      seen.add(key)
      chosen.set(key, entry)
    }
    return entry
  }
  let frontier: Item[] = []
  for (const target of targets) {
    for (const pre of declared(target)) {
      const item = add(pre.key, pre.name, 1)
      if (item.id >= 0 && chosen.has(item.key)) frontier.push(item)
    }
  }
  const visited = new Set<number>()
  for (let depth = 1; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next: Item[] = []
    for (const { id } of frontier) {
      if (visited.has(id)) continue
      visited.add(id)
      for (const pre of declared(topics[id]!)) {
        if (uniqueOf(pre.key) === undefined) add(pre.key, pre.name, depth + 1)
      }
      expand(id)
      for (const preId of graph.outNeighbors(id)) {
        const pre = topics[Number(preId)]!
        const item = add(normalizeConceptName(pre.concept), pre.concept, depth + 1)
        if (item.id >= 0 && depth + 1 < MAX_DEPTH) next.push(item)
      }
    }
    frontier = next
  }
  const ordered = [...chosen.values()].sort((a, b) => b.depth - a.depth)
  const known: string[] = []
  const gaps: string[] = []
  for (const item of ordered) {
    if (known.length + gaps.length >= MAX_TOTAL) break
    const topic = item.id < 0 ? undefined : topics[item.id]
    if (topic && isMasteredNow(topic)) known.push(item.name)
    else gaps.push(item.name)
  }
  return { known, gaps }
}

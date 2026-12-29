import { createHash, randomBytes } from 'node:crypto'
import type { CodeGuide, GuideConceptDefinition, GuideOverview, GuideTopic } from '@best/contracts'
import { cosine, embedTexts } from './embedding'
import { conceptKey, masteryKey } from './mastery'
import { conceptCard } from './generalize'

const SEMANTIC_THRESHOLD = 0.52 // BGE 中文召回阈值，待验收校准
const CANDIDATE_LIMIT = 24 // BGE 重排前保留的候选上限
const CACHE_LIMIT = 3000 // 账号专属向量缓存上限
const MARGIN = 0.08
const PREFIX = 'code-guide:semantic:v1:'

type Step = CodeGuide['steps'][number]
type Def = GuideConceptDefinition
export type ConceptCheck = { step: number; token: string; candidate: GuideTopic; score: number }

const nameOf = (step: Step): string => step.canonical ?? step.lesson?.concept ?? step.title
const clean = (value: string | undefined): string => conceptKey(value ?? '')
const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
const full = (def: Def | undefined): def is Def => Boolean(def && def.description.trim() && def.learningGoal.trim())
const aliasesOf = (def: Def | undefined): Set<string> => new Set((def?.aliases ?? []).map(clean).filter(Boolean))
const rels = (def: Def | undefined): string[] => [...(def?.related ?? []), ...(def?.parents ?? []), ...(def?.prerequisites ?? [])]
const namesOf = (topic: GuideTopic): Set<string> => new Set([topic.concept, ...(topic.sources ?? []).map((s) => s.name), ...(topic.definition?.aliases ?? [])].map(clean).filter(Boolean))
const norm = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const sameDef = (a: Def | undefined, b: Def | undefined): boolean => Boolean(a && b && norm(a.description) === norm(b.description) && norm(a.learningGoal) === norm(b.learningGoal))
const goalSame = (a: Def, b: Def): boolean => norm(a.learningGoal) === norm(b.learningGoal)
/** 向量文本只用名称、定义、学习目标，不含类别与别名。 */
const textOf = (name: string, def: Def): string => [name, def.description, def.learningGoal].join('\n')
const selectable = (topic: GuideTopic): boolean => validId(topic.conceptId) && full(topic.definition) && !topic.separateFrom?.length
const cacheKey = (text: string): string => PREFIX + createHash('sha256').update(text, 'utf8').digest('hex')
/** 任一方向声明 related/prerequisite/parent 的概念不得成为同义候选。 */
const crossRef = (a: string, aDef: Def, b: GuideTopic, bDef: Def): boolean => rels(aDef).some((v) => namesOf(b).has(clean(v))) || rels(bDef).some((v) => clean(v) === clean(a) || aliasesOf(aDef).has(clean(v)))
function bigrams(text: string): Set<string> {
  const chars = [...clean(text)].filter((ch) => ch.trim() !== ''), out = new Set<string>()
  for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1])
  if (chars.length === 1) out.add(chars[0])
  return out
}
/** 名称+描述+目标 的二元组（大库每候选复用，query 预先计算）。 */
const bodyGrams = (name: string, def: Def): Set<string> => bigrams([name, def.description, def.learningGoal].join(' '))
interface PrefilterQuery { name: string; def: Def; aliases: Set<string>; grams: Set<string> }
const queryOf = (name: string, def: Def): PrefilterQuery => ({ name, def, aliases: aliasesOf(def), grams: bodyGrams(name, def) })
/** >24 时的确定性预排序：精确名、别名、类别与名称/描述/目标二元组。 */
function prefilterScore(q: PrefilterQuery, topic: GuideTopic, grams: Set<string>): number {
  const other = topic.definition!, nk = clean(q.name), tk = clean(topic.concept), b = aliasesOf(other)
  let shared = 0
  for (const key of q.aliases) if (b.has(key)) shared++
  const union = new Set([...q.aliases, ...b, clean(q.def.category), clean(other.category)])
  let pair = 0
  for (const gram of q.grams) if (grams.has(gram)) pair++
  const exact = nk === tk || q.aliases.has(tk) || b.has(nk) ? 1 : 0
  const cat = clean(q.def.category) === clean(other.category) ? 1 : 0
  return exact * 3 + shared / Math.max(1, union.size) + (pair / Math.max(1, q.grams.size + grams.size - pair)) * 0.4 + cat * 0.3
}
function freshId(occupied: Set<string>): string {
  let id: string
  do id = randomBytes(32).toString('hex')
  while (occupied.has(id))
  return id
}
/** 账号专属 cache 按编码文本摘要作键、容量上限 3000；模块不保存向量或单例缓存。 */
async function encode(texts: readonly string[], signal: AbortSignal, cache: Map<string, Float32Array>): Promise<Map<string, Float32Array> | undefined> {
  const out = new Map<string, Float32Array>()
  for (const text of texts) { const vector = cache.get(cacheKey(text)); if (vector) out.set(text, vector) }
  const missing = [...new Set(texts)].filter((text) => !out.has(text))
  if (!missing.length) return out
  try {
    const vectors = await embedTexts(missing, signal)
    if (signal.aborted) throw new Error('Embedding request aborted')
    if (!Array.isArray(vectors) || vectors.length !== missing.length || vectors.some((vector) => !(vector instanceof Float32Array))) return undefined
    for (const [i, text] of missing.entries()) {
      const vector = vectors[i], key = cacheKey(text)
      if (!cache.has(key)) {
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
        cache.set(key, vector)
      }
      out.set(text, vector)
    }
    return out
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}
/** 在已校验 guide.steps 上填 conceptId/match（可选 canonical）；返回每步最多一个检查项。 */
export async function resolveConcepts(
  guide: CodeGuide, overview: GuideOverview | undefined,
  options: { projectId: string; projectNames?: readonly string[]; signal: AbortSignal; cache?: Map<string, Float32Array>; review: boolean },
): Promise<ConceptCheck[]> {
  const all = overview?.topics ?? []
  const topics: GuideTopic[] = all.flatMap(topic => {
    if (!topic.definition) return [topic]
    const c = conceptCard(topic.concept, topic.definition, options.projectNames)
    return c ? [{ ...topic, concept: c.name, definition: { ...topic.definition, description: c.description, learningGoal: c.learningGoal } }] : []
  })
  const { signal, review } = options
  if (signal.aborted) throw new Error('Embedding request aborted')
  const cache = options.cache ?? new Map<string, Float32Array>()
  const occupied = new Set<string>()
  for (const topic of all) if (validId(topic.conceptId)) occupied.add(topic.conceptId)

  const items = guide.steps.map((step, index) => {
    const name = nameOf(step)
    return { step, index, name, key: clean(name), def: full(step.definition) ? step.definition : undefined, unsafe: !!step.definition && !conceptCard(name, step.definition, options.projectNames) }
  })
  const searchable = topics.filter(selectable)
  // 少量候选直接全量；>24 用确定性预排序取 24；覆盖所有有完整定义合法 ID 的 topic。
  const needPrefilter = searchable.length > CANDIDATE_LIMIT
  const topicGrams = needPrefilter ? searchable.map((topic) => bodyGrams(topic.concept, topic.definition!)) : []
  const pools = items.map(({ name, def, unsafe }) => {
    if (!def || unsafe) return [] as GuideTopic[]
    if (!needPrefilter) return searchable
    const q = queryOf(name, def)
    return searchable.map((topic, i) => ({ topic, rank: prefilterScore(q, topic, topicGrams[i]) }))
      .sort((a, b) => b.rank - a.rank || (a.topic.conceptId ?? '').localeCompare(b.topic.conceptId ?? ''))
      .slice(0, CANDIDATE_LIMIT).map((entry) => entry.topic)
  })
  const texts = new Set<string>()
  for (const item of items) if (item.def && pools[item.index].length) texts.add(textOf(item.name, item.def))
  for (const pool of pools) for (const topic of pool) texts.add(textOf(topic.concept, topic.definition!))
  const vectors = texts.size ? await encode([...texts], signal, cache) : undefined
  if (signal.aborted) throw new Error('Embedding request aborted')

  const used = new Set<string>(), prior = new Map<string, Step>(), out: ConceptCheck[] = []
  for (const { step, index, name, key, def, unsafe } of items) {
    if (unsafe) { step.conceptId = freshId(new Set([...occupied, ...used])); used.add(step.conceptId); step.match = 'new'; continue }
    const sameName = topics.filter((topic) => namesOf(topic).has(key))
    const incoming = step.separateFrom ?? []
    const separated = (topic: GuideTopic) => incoming.includes(topic.conceptId!) || (topic.separateFrom ?? []).length > 0
    const nameConflict = Boolean(def) && sameName.some((t) => full(t.definition) && !sameDef(def, t.definition) && !aliasesOf(def).has(clean(t.concept)))

    let id: string | undefined
    let match: NonNullable<Step['match']> = 'new'
    let exactHit = false
    const baseKey = masteryKey(name), prev = prior.get(key)
    // 前一步同名同义（同定义）可共用；同导读同名同定义允许复用同一 conceptId。
    if (prev && validId(prev.conceptId) && sameDef(def, prev.definition)) { id = prev.conceptId; match = 'exact'; exactHit = true }
    // 唯一同名 legacy：新记录缺定义允许兼容；双方均无定义或同定义可继承。
    if (!id && !nameConflict && sameName.length === 1) {
      const only = sameName[0], od = only.definition
      const legacyShape = validId(only.conceptId) && (only.sources?.length ?? 0) > 0 && only.sources!.every((s) => clean(s.name) === clean(only.concept)) && !separated(only)
        && (!def || !od || !crossRef(name, def, only, od))
      if (legacyShape && (!od || !def)) { id = only.conceptId!; match = 'legacy' }
      else if (legacyShape && def && sameDef(def, od)) { id = only.conceptId!; match = 'exact'; exactHit = true }
    }
    // 双方完整定义且目标相同、名称相同或互为别名，且非 crossRef、无互斥。
    if (!id && def) {
      const exactIds = new Set(topics.filter(t => {
        const od = t.definition
        if (!validId(t.conceptId) || !full(od) || !sameDef(def, od) || crossRef(name, def, t, od) || incoming.includes(t.conceptId)) return false
        if (t.separateFrom?.length) return clean(t.concept) === key
        return namesOf(t).has(key) || aliasesOf(def).has(clean(t.concept))
      }).map(t => t.conceptId!))
      if (exactIds.size === 1) { const [onlyId] = [...exactIds]; if (!used.has(onlyId)) { id = onlyId; match = 'exact'; exactHit = true } }
    }
    if (!id && !nameConflict && !occupied.has(baseKey) && !used.has(baseKey)) { id = baseKey; match = 'new' }
    if (!id) id = freshId(new Set([...occupied, ...used]))
    step.conceptId = id; step.match = match; used.add(id)
    prior.set(key, step)
    // exact/legacy 命中后不再发 review。
    if (exactHit || match === 'legacy') continue

    // 语义候选是独立过程，不清空名称结果、不提前返回。
    if (!def || !vectors) continue
    const sourceId = id
    const ranked = [...new Set(pools[index])].filter((topic) => !separated(topic) && !crossRef(name, def, topic, topic.definition!))
      .map((topic) => ({ topic, other: topic.definition!, score: cosine(vectors.get(textOf(name, def))!, vectors.get(textOf(topic.concept, topic.definition!))!) }))
      .filter(({score,topic,other})=>score >= SEMANTIC_THRESHOLD || (review && (namesOf(topic).has(key) || aliasesOf(def).has(clean(topic.concept)) || aliasesOf(other).has(key))))
      .sort((a, b) => b.score - a.score || (a.topic.conceptId ?? '').localeCompare(b.topic.conceptId ?? ''))
    const best = ranked[0]
    if (!best || (ranked[1] && best.score - ranked[1].score < MARGIN)) continue
    const target = best.topic.conceptId!
    // 复核：所有候选只生成检查项（输入已由 turn 层按项目清洗），未确认保持独立新 id + match='new'。
    if (review) { out.push({ step: index, token: randomBytes(16).toString('hex'), candidate: best.topic, score: best.score }); continue }
    if ((used.has(target) && target !== sourceId) || nameConflict) continue
    // 静默关联只接受强语义证据和明确别名或相同学习目标。
    const alias = aliasesOf(def).has(clean(best.topic.concept)) || aliasesOf(best.other).has(key)
    if (best.score >= 0.82 && (alias || goalSame(def, best.other))) {
      used.add(target)
      step.conceptId = target
      step.match = 'semantic'
      step.canonical = best.topic.concept
    }
  }
  return out
}

/** 只落地合法候选；授权 token 校验由 turn.ts 负责。 */
export function decideConcept(guide: CodeGuide, check: ConceptCheck, relation: 'same' | 'related' | 'different'): void {
  const step = guide.steps[check.step], candidate = check.candidate
  if (!step || !validId(candidate.conceptId)) return
  const target = candidate.conceptId, fresh = freshId(new Set([...guide.steps.map((s) => s.conceptId).filter(validId), target]))
  if (relation === 'same') { step.conceptId = target; step.match = 'agent'; if (candidate.concept.trim()) step.canonical = candidate.concept.trim(); return }
  if (relation !== 'related' && relation !== 'different') return
  if (step.conceptId === target) { step.conceptId = fresh; step.match = 'agent' } // 原指向 candidate 必须分出新 ID
  // different 追加 separateFrom 互斥名单，避免后续被重新合并。
  if (relation === 'different') { step.separateFrom = [...new Set([...(step.separateFrom ?? []), target])].slice(0, 32); return }
  if (!full(step.definition)) return // related 仅在有 definition 时补关系，不生成空定义
  const added = candidate.concept.trim(), list = [...(step.definition.related ?? [])]
  if (added && added !== nameOf(step) && added.length <= 80 && list.length < 5 && !list.includes(added)) step.definition = { ...step.definition, related: [...list, added] }
}

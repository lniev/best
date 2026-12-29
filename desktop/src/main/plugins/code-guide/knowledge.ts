import type {
  CodeGuide,
  CodeGuideProgress,
  GuideConceptDefinition,
  GuideConceptSource,
  GuideGrade,
  GuideLearningRequest,
  GuideOverview,
  GuideReview,
  GuideSettings,
  GuideTopic,
  LocalTask,
} from '@best/contracts'
import { type Card, createEmptyCard, fsrs, Rating, type Grade } from 'ts-fsrs'
import { AgentError } from '../../agent/errors'
import type { StoredKnowledge } from '../../storage/persistence'
import { conceptKey, masteryKey, rememberReview, stepConceptId, type Mastery } from './mastery'

export { conceptKey }

export const defaultGuideSettings: GuideSettings = { auto: 'off', depth: 'adaptive' }

const scheduler = fsrs({ enable_fuzz: false })
const grades: readonly GuideGrade[] = ['again', 'hard', 'good', 'easy']
const ratings: Record<GuideGrade, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
}

type Step = CodeGuide['steps'][number]
type Match = NonNullable<GuideTopic['match']>

function lessonConcept(item: Step): string {
  return item.lesson?.concept ?? item.title
}

/** 本次构建的 overview 对应的主进程记忆；只挂在 WeakMap，绝不写入 overview 或序列化。 */
const boundMemory = new WeakMap<GuideOverview, { memory: Mastery; now: number }>()

type Source = {
  task: LocalTask
  guide: CodeGuide
  step: number
  concept: string
  item: Step
  file: Step['files'][number]
  line: number
}
type ReviewLike = Omit<GuideReview, 'step'>

type Aggregate = {
  id: string
  sources: Source[]
  occurrences: number
  reviews: GuideReview[]
  explicit?: { at: number; known: boolean }
}

/** 来源对应的文件与行；复用既有 file/note 索引与 noteLine 校验，无效来源不进入聚合。 */
function locate(step: Step): { file: Step['files'][number]; line: number } | undefined {
  const file = step.files[indexOf(step.lesson?.file, step.files.length) ?? 0]
  if (!file) return
  const note = file.notes[indexOf(step.lesson?.note, file.notes.length) ?? 0]
  return { file, line: noteLine(note, file) }
}

/** 同一次聚合中，同一概念（按稳定 ID）的全部来源与复习（已去掉非 completed 记录）。 */
function aggregate(tasks: readonly LocalTask[]): Map<string, Aggregate> {
  const map = new Map<string, Aggregate>()
  for (const task of tasks) {
    if (task.status !== 'completed') continue
    for (const guide of task.codeGuides ?? []) {
      const reviews = guide.reviews ?? []
      for (const [step, item] of guide.steps.entries()) {
        const key = stepConceptId(item)
        if (!key) continue
        const located = locate(item)
        if (!located) continue
        const source: Source = {
          task,
          guide,
          step,
          concept: lessonConcept(item),
          item,
          file: located.file,
          line: located.line,
        }
        let entry = map.get(key)
        if (!entry) {
          entry = { id: key, sources: [], occurrences: 0, reviews: [] }
          map.set(key, entry)
        }
        entry.sources.push(source)
        entry.occurrences += 1
        let stepReview: GuideReview | undefined
        for (const review of reviews) {
          if (review.step !== step) continue
          if (!stepReview || review.last_review > stepReview.last_review) stepReview = review
          entry.reviews.push(review)
        }
        const known = guide.progress?.known?.includes(step) === true
        const revisit = guide.progress?.revisit?.includes(step) === true
        if (known !== revisit) {
          const at = stepReview?.last_review ?? task.createdAt
          if (!entry.explicit || at >= entry.explicit.at) entry.explicit = { at, known }
        }
      }
    }
  }
  return map
}

const better = (next: ReviewLike, current: ReviewLike | undefined): boolean => {
  if (!current) return true
  if (next.last_review !== current.last_review) return next.last_review > current.last_review
  return (next.reps ?? 0) > (current.reps ?? 0)
}

/** 全局最新复习：比较源 guide 的历史与 memory 中的记录，取最新（同时间 reps 高优先）。 */
function latestReview(entry: Aggregate | undefined, stored: StoredKnowledge | undefined): ReviewLike | undefined {
  let latest: ReviewLike | undefined
  for (const review of entry?.reviews ?? []) if (better(review, latest)) latest = review
  if (stored?.review && better(stored.review, latest)) latest = stored.review
  return latest
}

function indexOf(value: number | undefined, length: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= length
    ? value - 1
    : undefined
}

function noteLine(note: { line: number } | undefined, file: { startLine: number; code: string }): number {
  const start = file.startLine
  const end = start + file.code.split('\n').length - 1
  const line = note?.line
  return typeof line === 'number' && Number.isInteger(line) && line >= start && line <= end ? line : start
}

/** 来源优先当前 projectId，同级取最新任务；topic.projectId 永远取真实来源任务的项目。 */
function sourceFor(entry: Aggregate, projectId: string): Source | undefined {
  let chosen: Source | undefined
  for (const source of entry.sources) {
    if (!chosen) {
      chosen = source
      continue
    }
    const a = source.task.projectId === projectId ? 1 : 0
    const b = chosen.task.projectId === projectId ? 1 : 0
    if (a !== b ? a > b : source.task.createdAt >= chosen.task.createdAt) chosen = source
  }
  return chosen
}

/** 手工规范名：优先任何 match:'manual' 的 canonical（同级最新），否则最新 canonical，再无则取选中 source.concept。 */
function canonicalName(entry: Aggregate, source: Source): string {
  let manual: { at: number; name: string } | undefined
  let latest: { at: number; name: string } | undefined
  for (const current of entry.sources) {
    const canonical = current.item.canonical?.trim()
    if (!canonical) continue
    const at = current.task.createdAt
    if (!latest || at >= latest.at) latest = { at, name: canonical }
    if (current.item.match === 'manual' && (!manual || at >= manual.at)) manual = { at, name: canonical }
  }
  return manual?.name ?? latest?.name ?? source.concept
}

/** 选中的 match：优先选中 source 的 step.match，默认 legacy。 */
function matchOf(source: Source): Match {
  return source.item.match ?? 'legacy'
}

function cleanList(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values ?? []) {
    const text = raw.trim()
    const key = conceptKey(text)
    if (!text || !key || seen.has(key)) continue
    seen.add(key)
    result.push(text)
  }
  return result
}

function cleanIds(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const text = raw.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

function mergeNames(displayName: string, source: Source, entries: readonly Source[]): string[] {
  const excluded = new Set<string>()
  const displayKey = conceptKey(displayName)
  if (displayKey) excluded.add(displayKey)
  const seen = new Set<string>()
  const result: string[] = []
  const push = (raw: string | undefined) => {
    if (result.length >= 8) return
    const text = raw?.trim()
    if (!text) return
    const key = conceptKey(text)
    if (!key || excluded.has(key) || seen.has(key)) return
    if (text.length > 64) return
    seen.add(key)
    result.push(text)
  }
  // 选中来源优先，其次最新来源
  const ordered = [
    source,
    ...entries.filter((item) => item !== source).sort((a, b) => b.task.createdAt - a.task.createdAt),
  ]
  for (const item of ordered) {
    push(item.concept)
    for (const alias of item.item.definition?.aliases ?? []) push(alias)
  }
  return result
}

/** definition 从所有可见来源合并：优先按原名匹配 canonical，其次选中 source 的 definition，最后取最近可用定义。 */
function definitionOf(
  source: Source,
  entries: readonly Source[],
  canonical: string,
): GuideConceptDefinition | undefined {
  const ordered = [...entries].sort((a, b) => b.task.createdAt - a.task.createdAt)
  const canonicalKey = conceptKey(canonical)
  const matching = ordered
    .filter((item) => conceptKey(item.concept) === canonicalKey)
    .map((item) => item.item.definition)
    .find((item): item is GuideConceptDefinition => item !== undefined)
  const fallback = ordered
    .map((item) => item.item.definition)
    .find((item): item is GuideConceptDefinition => item !== undefined)
  const chosen = matching ?? source.item.definition ?? fallback
  if (!chosen) return
  const excluded = new Set<string>()
  const exclude = (value: string | undefined) => {
    const key = value ? conceptKey(value) : ''
    if (key) excluded.add(key)
  }
  exclude(canonical)
  for (const item of entries) {
    exclude(item.concept)
    for (const alias of item.item.definition?.aliases ?? []) exclude(alias)
  }
  const definition: GuideConceptDefinition = {
    description: chosen.description,
    learningGoal: chosen.learningGoal,
    category: chosen.category,
  }
  const relations = (name: 'parents' | 'prerequisites' | 'related', max: number): void => {
    const list = cleanList(ordered.flatMap((item) => item.item.definition?.[name] ?? []))
      .filter((value) => value.length <= 80 && !excluded.has(conceptKey(value)))
      .slice(0, max)
    if (list.length) definition[name] = list
  }
  relations('parents', 3)
  relations('prerequisites', 5)
  relations('related', 5)
  return definition
}

/** 所有真实来源，选中 source 最前。 */
function sourcesOf(source: Source, entries: readonly Source[]): GuideConceptSource[] {
  const ordered = [
    source,
    ...entries.filter((item) => item !== source).sort((a, b) => b.task.createdAt - a.task.createdAt),
  ]
  return ordered.map((item) => ({
    projectId: item.task.projectId,
    conversationId: item.task.conversationId,
    taskId: item.task.id,
    guideId: item.guide.id,
    step: item.step,
    name: item.concept,
    title: item.guide.title,
    path: item.file.path,
    line: item.line,
  }))
}

function topicFrom(
  projectId: string,
  entry: Aggregate,
  memory: Mastery | undefined,
  now: number,
): GuideTopic | undefined {
  const source = sourceFor(entry, projectId)
  if (!source) return
  const file = source.file
  const canonical = canonicalName(entry, source)
  const displayName = canonical
  const stored = memory?.get(entry.id)
  const review = latestReview(entry, stored)
  let latestAt = entry.explicit?.at ?? Number.NEGATIVE_INFINITY
  let legacyKnown = entry.explicit?.known
  if (review) legacyKnown = undefined
  else if (stored && (stored.review || stored.known !== undefined) && stored.updatedAt >= latestAt) {
    legacyKnown = stored.known === true
  }
  const status: GuideTopic['status'] = review
    ? review.due <= now
      ? 'review'
      : review.grade === 'good' || review.grade === 'easy'
        ? 'known'
        : 'learning'
    : legacyKnown === true
      ? 'known'
      : legacyKnown === false
        ? 'review'
        : 'new'
  const definition = definitionOf(source, entry.sources, canonical)
  const aliases = mergeNames(displayName, source, entry.sources)
  if (definition && aliases.length) definition.aliases = aliases
  const topic: GuideTopic = {
    projectId: source.task.projectId,
    conversationId: source.task.conversationId,
    taskId: source.task.id,
    guideId: source.guide.id,
    step: source.step,
    concept: displayName,
    title: source.guide.title,
    status,
    reps: review?.reps ?? 0,
    occurrences: entry.occurrences,
    path: file.path,
    line: source.line,
    automatic: source.guide.automatic === true,
    updatedAt: Math.max(source.task.createdAt, review?.last_review ?? 0),
    conceptId: entry.id,
    match: matchOf(source),
    sources: sourcesOf(source, entry.sources),
  }
  const separateFrom = cleanIds(
    entry.sources.flatMap((item) => item.item.separateFrom ?? []).filter((id) => id !== entry.id),
  ).slice(0, 32)
  if (separateFrom.length) topic.separateFrom = separateFrom
  if (definition) topic.definition = definition
  if (review) {
    topic.grade = review.grade
    topic.due = review.due
    topic.reviewedAt = review.last_review
  }
  return topic
}

export function knowledgeOverview(
  tasks: readonly LocalTask[],
  projectId: string,
  settings: GuideSettings,
  now = Date.now(),
  memory?: Mastery,
): GuideOverview {
  const topics: GuideTopic[] = []
  for (const entry of aggregate(tasks).values()) {
    const topic = topicFrom(projectId, entry, memory, now)
    if (topic) topics.push(topic)
  }
  /** 清理带 separateFrom 的 topic 别名：去掉会匹配对方真实原名及 canonical 名的 alias，避免拆分后又合并。 */
  const byId = new Map<string, GuideTopic>()
  for (const topic of topics) if (topic.conceptId) byId.set(topic.conceptId, topic)
  for (const topic of topics) {
    if (!topic.separateFrom?.length || !topic.definition?.aliases?.length) continue
    const blocked = new Set<string>()
    for (const id of topic.separateFrom) {
      const other = byId.get(id)
      if (!other) continue
      const keys = [other.concept, ...(other.sources ?? []).map((source) => source.name)]
      for (const key of keys) {
        const normalized = conceptKey(key)
        if (normalized) blocked.add(normalized)
      }
    }
    if (!blocked.size) continue
    const aliases = topic.definition.aliases.filter((alias) => !blocked.has(conceptKey(alias)))
    if (aliases.length) topic.definition.aliases = aliases
    else delete topic.definition.aliases
  }
  topics.sort((a, b) => {
    if (a.status === 'review' || b.status === 'review') {
      if (a.status !== b.status) return a.status === 'review' ? -1 : 1
      const due = (a.due ?? 0) - (b.due ?? 0)
      if (due) return due
    }
    return b.updatedAt - a.updatedAt
  })
  const overview: GuideOverview = {
    settings: { auto: settings.auto, depth: settings.depth },
    topics,
    total: topics.length,
    due: topics.filter((topic) => topic.status === 'review').length,
  }
  if (memory) boundMemory.set(overview, { memory, now })
  return overview
}

/** 主题可命中的真实名称：显示名称、全部来源名与定义别名（按 conceptKey 去重）。 */
function topicNames(topic: GuideTopic): Set<string> {
  const names = new Set<string>()
  const add = (value: string | undefined) => {
    const key = value ? conceptKey(value) : ''
    if (key) names.add(key)
  }
  add(topic.concept)
  for (const source of topic.sources ?? []) add(source.name)
  for (const alias of topic.definition?.aliases ?? []) add(alias)
  return names
}

/** 同概念的全局已掌握判定。同名不同 ID 有多个命中时保守返回 false；无命中回退 memory 旧兼容查找。 */
export function isMastered(overview: GuideOverview, concept: string): boolean {
  const key = conceptKey(concept)
  if (!key) return false
  const matches = overview.topics.filter((item) => topicNames(item).has(key))
  if (matches.length > 1) return false
  if (matches.length === 1) return matches[0].status === 'known'
  const bound = boundMemory.get(overview)
  if (!bound) return false
  const entry = bound.memory.get(masteryKey(concept))
  if (!entry) return false
  if (entry.review) {
    const review = entry.review
    if (review.due <= bound.now) return false
    return review.grade === 'good' || review.grade === 'easy'
  }
  return entry.known === true
}

function nextProgress(progress: CodeGuideProgress | undefined, known: boolean, step: number): CodeGuideProgress {
  const result: CodeGuideProgress = {}
  if (progress?.study !== undefined) result.study = progress.study
  if (progress?.phase !== undefined) result.phase = progress.phase
  if (progress?.practiceDone !== undefined) result.practiceDone = progress.practiceDone
  const knownSteps = new Set((progress?.known ?? []).filter((item) => item !== step))
  const revisitSteps = new Set((progress?.revisit ?? []).filter((item) => item !== step))
  if (known) knownSteps.add(step)
  else revisitSteps.add(step)
  for (const item of knownSteps) revisitSteps.delete(item)
  if (knownSteps.size) result.known = [...knownSteps].sort((a, b) => a - b)
  if (revisitSteps.size) result.revisit = [...revisitSteps].sort((a, b) => a - b)
  return result
}

export function rateKnowledge(
  tasks: readonly LocalTask[],
  request: Extract<GuideLearningRequest, { op: 'rate' }>,
  now = Date.now(),
  memory?: Mastery,
): () => void {
  const { projectId, conversationId, taskId, guideId, step, grade, expectedReview } = request
  if (!grades.includes(grade)) throw new AgentError('无效的评分')
  const task = tasks.find(
    (item) =>
      item.id === taskId &&
      item.projectId === projectId &&
      item.conversationId === conversationId &&
      item.status === 'completed',
  )
  const guide = task?.codeGuides?.find((item) => item.id === guideId)
  if (!task || !guide || !Number.isInteger(step) || step < 0 || step >= guide.steps.length) {
    throw new AgentError('无效的复习目标')
  }
  const target = guide.steps[step]
  const concept = lessonConcept(target)
  const key = target.conceptId ?? masteryKey(lessonConcept(target))
  if (!key) throw new AgentError('无效的复习目标')
  const aggregated = aggregate(tasks)
  const entry = aggregated.get(key)
  const previous = latestReview(entry, memory?.get(key))
  const lastReview = previous?.last_review ?? 0
  if (expectedReview !== lastReview) throw new AgentError('复习进度已更新，请刷新后重试')
  const actualNow = Math.max(now, lastReview + 1)
  const before = previous ? { ...previous, step } : createEmptyCard<Card>(actualNow)
  const card = scheduler.next(before, new Date(actualNow), ratings[grade]).card
  const review: GuideReview = {
    step,
    grade,
    due: card.due.getTime(),
    last_review: actualNow,
    stability: card.stability,
    difficulty: card.difficulty,
    elapsed_days: card.elapsed_days,
    scheduled_days: card.scheduled_days,
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
  }
  const reviews = [...(guide.reviews ?? []).filter((item) => item.step !== step), review]
  const progress = nextProgress(guide.progress, grade === 'good' || grade === 'easy', step)
  const original = task.codeGuides
  const guides = [...(original ?? [])]
  guides[guides.findIndex((item) => item.id === guideId)] = { ...guide, reviews, progress }
  task.codeGuides = guides
  const rollbackMemory = memory ? rememberReview(memory, concept, review, key) : undefined
  return () => {
    task.codeGuides = original
    rollbackMemory?.()
  }
}

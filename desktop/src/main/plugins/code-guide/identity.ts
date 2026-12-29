import { randomBytes } from 'node:crypto'
import { ensure } from '../../agent/errors'
import {
  guideLearningRequestSchema,
  type CodeGuide,
  type LocalTask,
  type GuideLearningRequest,
} from '@best/contracts'
import { conceptKey, stepConceptId, type Mastery } from './mastery'
import { editMemory } from './identity-memory'

type Step = CodeGuide['steps'][number]
type Hit = { task: LocalTask; guideIndex: number; stepIndex: number; item: Step; id: string }

const MAX_LINKS = 32
const CONTROL = /[\p{Cc}\p{Cf}]/u

function unique(values: readonly string[], drop: readonly string[]): string[] {
  const excluded = new Set(drop)
  return [...new Set(values)].filter((value) => !excluded.has(value))
}

function namesOf(hit: Hit): string[] {
  const out: string[] = []
  for (const value of [hit.item.lesson?.concept ?? hit.item.title, hit.item.canonical]) {
    if (value) out.push(value)
  }
  return out
}

function stripAliases(item: Step, drop: ReadonlySet<string>): Step {
  if (!item.definition?.aliases) return item
  const kept = item.definition.aliases.filter((value) => !drop.has(conceptKey(value)))
  if (kept.length === item.definition.aliases.length) return item
  const definition = { ...item.definition }
  if (kept.length) definition.aliases = kept
  else delete definition.aliases
  return { ...item, definition }
}

export function editConcepts(
  tasks: readonly LocalTask[],
  request: Extract<GuideLearningRequest, { op: 'merge' | 'split' }>,
  memory: Mastery,
): () => void {
  const parsed = guideLearningRequestSchema.safeParse(request)
  ensure(parsed.success && (parsed.data.op === 'merge' || parsed.data.op === 'split'), '概念编辑请求无效')
  const req = parsed.data
  const hits: Hit[] = []
  for (const task of tasks) {
    if (task.status !== 'completed') continue
    for (const [guideIndex, guide] of (task.codeGuides ?? []).entries()) {
      for (const [stepIndex, item] of guide.steps.entries()) {
        hits.push({ task, guideIndex, stepIndex, item, id: stepConceptId(item) })
      }
    }
  }
  const plans = new Map<LocalTask, CodeGuide[]>()
  const update = (hit: Hit, nextStep: Step): void => {
    const guides = plans.get(hit.task) ?? hit.task.codeGuides ?? []
    const guide = guides[hit.guideIndex]
    const steps = guide.steps.slice()
    steps[hit.stepIndex] = nextStep
    const nextGuides = guides.slice()
    nextGuides[hit.guideIndex] = { ...guide, steps }
    plans.set(hit.task, nextGuides)
  }
  const group = (id: string): Hit[] => hits.filter((hit) => hit.id === id)
  let from: string
  let into: string
  if (req.op === 'merge') {
    from = req.from
    into = req.into
    ensure(from !== into, '不能把同一概念合并到自身')
    const fromGroup = group(from)
    const intoGroup = group(into)
    ensure(
      fromGroup.length === req.fromCount && intoGroup.length === req.intoCount,
      '概念来源数量已变化，请重新打开',
    )
    ensure(
      fromGroup.some((hit) => hit.task.projectId === req.projectId) ||
        intoGroup.some((hit) => hit.task.projectId === req.projectId),
      '请求的项目不属于这两个概念',
    )
    const ordered = intoGroup.slice().sort((a, b) => b.task.createdAt - a.task.createdAt)
    const canonicalOf = (hit: Hit): string | undefined => hit.item.canonical?.trim() || undefined
    const manualCanonical = ordered.find((hit) => hit.item.match === 'manual' && canonicalOf(hit))
    const latestCanonical = ordered.find((hit) => canonicalOf(hit))
    const latestName = ordered.find((hit) => hit.item.lesson?.concept ?? hit.item.title)
    const targetName =
      (manualCanonical && canonicalOf(manualCanonical)) ??
      (latestCanonical && canonicalOf(latestCanonical)) ??
      (latestName && (latestName.item.lesson?.concept ?? latestName.item.title))
    ensure(targetName, '目标概念缺少可用名称')
    const links = unique(
      [
        ...fromGroup.flatMap((hit) => hit.item.separateFrom ?? []),
        ...intoGroup.flatMap((hit) => hit.item.separateFrom ?? []),
      ],
      [from, into],
    )
    ensure(links.length <= MAX_LINKS, `概念的分离关系超过 ${MAX_LINKS} 条，无法合并`)
    for (const hit of hits) {
      if (hit.id === from || hit.id === into) {
        const next: Step = {
          ...hit.item,
          conceptId: into,
          match: 'manual',
          canonical: targetName,
        }
        if (links.length) next.separateFrom = links.slice()
        else delete next.separateFrom
        update(hit, next)
        continue
      }
      if (!(hit.item.separateFrom ?? []).includes(from)) continue
      const nextLinks = unique(
        (hit.item.separateFrom ?? []).map((value) => (value === from ? into : value)),
        [],
      )
      update(hit, { ...hit.item, separateFrom: nextLinks })
    }
  } else {
    from = req.conceptId
    const all = group(from)
    ensure(req.count === all.length && all.length >= 2, '概念来源数量已变化，请重新打开')
    const name = req.name.trim()
    ensure(name.length > 0 && !CONTROL.test(req.name) && !/\p{Cs}/u.test(req.name), '拆分名称无效')
    const existingIds = new Set<string>([...hits.map((hit) => hit.id), ...memory.keys()])
    do {
      into = randomBytes(32).toString('hex')
    } while (existingIds.has(into))
    const targetHits = all.filter(
      (hit) =>
        hit.task.projectId === req.projectId &&
        hit.task.id === req.taskId &&
        hit.task.conversationId === req.conversationId &&
        hit.task.codeGuides?.[hit.guideIndex]?.id === req.guideId &&
        hit.stepIndex === req.step,
    )
    ensure(targetHits.length === 1, '要拆出的来源步骤不唯一')
    const target = targetHits[0]
    const rest = all.filter((hit) => hit !== target)
    const oldKeys = new Set(rest.flatMap(namesOf).map(conceptKey))
    const newKeys = new Set([conceptKey(name), conceptKey(target.item.lesson?.concept ?? target.item.title)])
    const sourceLinks = unique(
      all.flatMap((hit) => hit.item.separateFrom ?? []),
      [from, into],
    )
    ensure(sourceLinks.length < MAX_LINKS, '分离规则已达上限')
    for (const hit of all) {
      const isTarget = hit === target
      const next: Step = {
        ...hit.item,
        conceptId: isTarget ? into : from,
        match: 'manual',
        separateFrom: [...sourceLinks, isTarget ? from : into],
      }
      if (isTarget) next.canonical = name
      update(hit, stripAliases(next, isTarget ? oldKeys : newKeys))
    }
  }
  const staged = tasks.map((task) => (plans.has(task) ? { ...task, codeGuides: plans.get(task) } : task))
  const undoMemory = editMemory(staged, memory, req.op, from, into)
  const backup = [...plans].map(([task, guides]) => ({ task, previous: task.codeGuides, next: guides }))
  for (const entry of backup) entry.task.codeGuides = entry.next
  return () => {
    for (const entry of backup) entry.task.codeGuides = entry.previous
    undoMemory()
  }
}

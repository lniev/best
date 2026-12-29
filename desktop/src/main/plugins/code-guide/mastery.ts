import { createHash } from 'node:crypto'
import type { CodeGuide, GuideReview, LocalTask } from '@best/contracts'
import type { StoredKnowledge } from '../../storage/persistence'

export type Mastery = Map<string, StoredKnowledge>

const KNOWLEDGE_LIMIT = 24000

export function conceptKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function masteryKey(concept: string): string {
  return createHash('sha256').update(conceptKey(concept), 'utf8').digest('hex')
}

export function stepConceptId(item: CodeGuide['steps'][number]): string {
  return item.conceptId ?? masteryKey(item.lesson?.concept ?? item.title)
}

function reviewOf(review: GuideReview): StoredKnowledge['review'] {
  const { step: _step, ...rest } = review
  return rest
}

function prefersReview(next: NonNullable<StoredKnowledge['review']>, current: NonNullable<StoredKnowledge['review']>): boolean {
  if (next.last_review !== current.last_review) return next.last_review > current.last_review
  return (next.reps ?? 0) > (current.reps ?? 0)
}

export function mergeMastery(target: Mastery, entry: StoredKnowledge): void {
  const current = target.get(entry.key)
  let next: StoredKnowledge
  if (entry.review) {
    if (current?.review && !prefersReview(entry.review, current.review)) return
    next = { key: entry.key, updatedAt: entry.updatedAt, ...(entry.known !== undefined && { known: entry.known }), review: entry.review }
  } else if (entry.known !== undefined) {
    if (current?.review || (current?.known !== undefined && current.updatedAt > entry.updatedAt)) return
    next = { key: entry.key, updatedAt: entry.updatedAt, known: entry.known }
  } else return
  target.set(entry.key, next)
}

export function loadMastery(tasks: Iterable<LocalTask>, saved: readonly StoredKnowledge[] = []): Mastery {
  const memory: Mastery = new Map()
  for (const item of saved) mergeMastery(memory, item)
  for (const task of tasks) {
    if (task.status !== 'completed') continue
    for (const guide of task.codeGuides ?? []) {
      for (const [step, item] of guide.steps.entries()) {
        const concept = conceptKey(item.lesson?.concept ?? item.title)
        if (!concept) continue
        const key = stepConceptId(item)
        let review: GuideReview | undefined
        for (const item of guide.reviews ?? []) {
          if (item.step !== step) continue
          if (!review || prefersReview(item, review)) review = item
        }
        const known = guide.progress?.known?.includes(step) === true
        const revisit = guide.progress?.revisit?.includes(step) === true
        if (!review && known === revisit) continue
        if (review) {
          mergeMastery(memory, { key, updatedAt: review.last_review, review: reviewOf(review) })
        } else if (known !== revisit) {
          mergeMastery(memory, { key, updatedAt: task.createdAt, known })
        }
      }
    }
  }
  return memory
}

export function rememberReview(memory: Mastery, concept: string, review: GuideReview, conceptId?: string): () => void {
  const key = conceptId ?? masteryKey(concept)
  const previous = memory.get(key)
  mergeMastery(memory, {
    key,
    updatedAt: review.last_review,
    known: review.grade === 'good' || review.grade === 'easy',
    review: reviewOf(review),
  })
  return () => {
    if (previous) memory.set(key, previous)
    else memory.delete(key)
  }
}

export function savedMastery(memory: Mastery): StoredKnowledge[] {
  const all = [...memory.values()]
  if (all.length <= KNOWLEDGE_LIMIT) return all
  return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, KNOWLEDGE_LIMIT)
}

import type { LocalTask } from '@best/contracts'
import { loadMastery, mergeMastery, type Mastery } from './mastery'

export function editMemory(
  tasks: readonly LocalTask[],
  memory: Mastery,
  operation: 'merge' | 'split',
  from: string,
  into: string,
): () => void {
  const evidence = loadMastery(tasks)
  const old = memory.get(from)
  const existing = memory.get(into)
  if (operation === 'merge') {
    if (old) mergeMastery(evidence, { ...old, key: into })
    if (existing) mergeMastery(evidence, existing)
    evidence.delete(from)
  } else {
    const moved = evidence.get(into)
    const a = old?.review
    const b = moved?.review
    const same =
      Boolean(old && moved) &&
      (a || b
        ? Boolean(a && b && a.last_review === b.last_review && a.grade === b.grade && a.reps === b.reps)
        : old!.updatedAt === moved!.updatedAt && old!.known === moved!.known)
    if (!same && old) mergeMastery(evidence, old)
  }
  const a = evidence.get(from)
  if (a) memory.set(from, a)
  else memory.delete(from)
  const b = evidence.get(into)
  if (b) memory.set(into, b)
  else memory.delete(into)
  return () => {
    if (old) memory.set(from, old)
    else memory.delete(from)
    if (existing) memory.set(into, existing)
    else memory.delete(into)
  }
}

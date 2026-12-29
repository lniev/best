import { codeGuideProgressSchema, type CodeGuide, type CodeGuideProgress, type LocalTask, type WorkbenchLayout } from '@best/contracts'

type ProgressKey = keyof CodeGuideProgress

const progressKeys: readonly ProgressKey[] = ['study', 'known', 'revisit', 'phase', 'practiceDone']

const goodGrades = new Set(['good', 'easy'])

// Extracts only learning progress fields present on a tab position, bounded by the guide's step count.
function pickProgress(
  position: Record<string, unknown>,
  stepCount: number,
  reviews: CodeGuide['reviews'],
  existing?: CodeGuideProgress,
): CodeGuideProgress | undefined {
  const raw: Record<string, unknown> = {}
  for (const key of progressKeys) {
    if (position[key] !== undefined) raw[key] = position[key]
  }
  if (!Object.keys(raw).length) return undefined
  for (const key of ['known', 'revisit'] as const) {
    const value = raw[key]
    if (Array.isArray(value)) {
      raw[key] = (value as unknown[]).filter(
        (item): item is number => typeof item === 'number' && Number.isInteger(item) && item >= 0 && item < stepCount,
      )
    }
  }
  const parsed = codeGuideProgressSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const data = parsed.data
  if (data.study !== undefined && data.study >= stepCount) delete data.study
  const existingKnown = new Set(
    (existing?.known ?? []).filter((item) => Number.isInteger(item) && item >= 0 && item < stepCount),
  )
  const existingRevisit = new Set(
    (existing?.revisit ?? []).filter((item) => Number.isInteger(item) && item >= 0 && item < stepCount),
  )
  const submittedKnown = new Set(data.known ?? [])
  const submittedRevisit = new Set(data.revisit ?? [])
  // Rated steps take precedence over stale known/revisit markers from the tab layout.
  const rated = new Map<number, boolean>()
  for (const review of reviews ?? []) {
    if (Number.isInteger(review.step) && review.step >= 0 && review.step < stepCount) {
      rated.set(review.step, goodGrades.has(review.grade))
    }
  }
  const hasRated = rated.size > 0
  // Existing markers left out by the tab layout are recovered only when the guide has ratings.
  const carriedKnown = hasRated ? [...existingKnown].filter((item) => !submittedRevisit.has(item)) : []
  const carriedRevisit = hasRated ? [...existingRevisit].filter((item) => !submittedKnown.has(item)) : []
  const legacyKnown = [...new Set([...(data.known ?? []), ...carriedKnown])].filter((item) => !rated.has(item))
  const legacyRevisit = [...new Set([...(data.revisit ?? []), ...carriedRevisit])].filter((item) => !rated.has(item))
  const known = [...new Set([...legacyKnown, ...[...rated].filter(([, good]) => good).map(([step]) => step)])].sort(
    (a, b) => a - b,
  )
  const knownSet = new Set(known ?? [])
  const revisit = [
    ...new Set([...legacyRevisit, ...[...rated].filter(([, good]) => !good).map(([step]) => step)]),
  ]
    .filter((item) => !knownSet.has(item))
    .sort((a, b) => a - b)
  const progress: CodeGuideProgress = { ...data }
  if (known?.length) progress.known = known
  else delete progress.known
  if (revisit?.length) progress.revisit = revisit
  else delete progress.revisit
  return progress
}

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => item === b[i])
  return a === b
}

function changed(prev: CodeGuideProgress | undefined, next: CodeGuideProgress): boolean {
  return progressKeys.some((key) => !same(prev?.[key], next[key]))
}

// Syncs learning progress from authorized guide tabs into their completed task guides.
// Returns a rollback that restores the previous task records on persist failure.
export function saveGuideProgress(
  layout: WorkbenchLayout,
  tasks: ReadonlyMap<string, LocalTask>,
  authorized: (projectId: string) => boolean,
): () => void {
  const undo: Array<{ task: LocalTask; guides: CodeGuide[] | undefined }> = []
  for (const group of layout.toolGroups ?? []) {
    if (!group.projectId || !authorized(group.projectId)) continue
    for (const tool of group.tools) {
      if (tool.kind !== 'guide') continue
      const task = tasks.get(tool.taskId)
      if (!task || task.status !== 'completed' || task.projectId !== group.projectId) continue
      const guides = task.codeGuides
      const index = guides?.findIndex((guide) => guide.id === tool.guideId) ?? -1
      if (!guides || index < 0) continue
      const guide = guides[index]
      const progress = pickProgress(tool.position as Record<string, unknown>, guide.steps.length, guide.reviews, guide.progress)
      if (!progress) continue
      if (!changed(guide.progress, progress)) continue
      if (!undo.some((entry) => entry.task === task)) {
        undo.push({ task, guides: task.codeGuides ? [...task.codeGuides] : undefined })
      }
      const nextGuides = [...guides]
      nextGuides[index] = { ...guide, progress }
      task.codeGuides = nextGuides
    }
  }
  return () => {
    for (const entry of undo) entry.task.codeGuides = entry.guides
  }
}

import { describe, expect, it } from 'vitest'
import type { CodeGuide, LocalTask, WorkbenchLayout } from '@best/contracts'
import { saveGuideProgress } from '../../../../../src/main/plugins/code-guide/progress'

const projectId = '11111111-1111-4111-8111-111111111111'
const taskId = '22222222-2222-4222-8222-222222222222'
const guideId = '33333333-3333-4333-8333-333333333333'
const conversationId = '44444444-4444-4444-8444-444444444444'

function guide(value?: CodeGuide['progress'] & { reviews?: CodeGuide['reviews'] }): CodeGuide {
  const { reviews, ...progress } = value ?? {}
  const step = {
    title: '步骤',
    summary: '说明',
    files: [{ path: 'src/a.ts', startLine: 1, code: 'x', notes: [{ line: 1, title: 't', body: 'b' }] }],
  }
  return {
    id: guideId,
    title: '导读',
    steps: Array.from({ length: 6 }, () => step),
    ...(Object.keys(progress).length ? { progress } : {}),
    ...(reviews && { reviews }),
  }
}

function makeTask(status: LocalTask['status'] = 'completed', codeGuides: CodeGuide[] = [guide()]): LocalTask {
  return {
    id: taskId,
    projectId,
    conversationId,
    agentId: 'acp',
    modelId: 'default',
    prompt: '/guide',
    createdAt: 1,
    status,
    events: [],
    changes: [],
    codeGuides,
  }
}

function layout(
  position: Record<string, unknown>,
  overrides: { open?: boolean; taskId?: string; guideId?: string } = {},
): WorkbenchLayout {
  return {
    tabs: [],
    side: 'hidden',
    width: 400,
    height: 300,
    toolGroups: [
      {
        projectId,
        open: overrides.open ?? true,
        ratio: 400,
        active: 0,
        tools: [{ kind: 'guide', taskId: overrides.taskId ?? taskId, guideId: overrides.guideId ?? guideId, position: position as never }],
      },
    ],
  }
}

function map(...tasks: LocalTask[]): Map<string, LocalTask> {
  return new Map(tasks.map((task) => [task.id, task]))
}

const authorized = () => true

describe('saveGuideProgress', () => {
  it('copies only learning progress fields into the matching guide', () => {
    const task = makeTask()
    const tasks = map(task)
    const base = { step: 1, file: 0, note: 0, mode: 'diff', study: 2, known: [1], revisit: [3], phase: 'apply', practiceDone: true }
    saveGuideProgress(layout({ ...base, idea: '思路', notes: '其他' }), tasks, authorized)
    expect(task.codeGuides?.[0].progress).toEqual({ study: 2, known: [1], revisit: [3], phase: 'apply', practiceDone: true })
    expect(Object.keys(task.codeGuides?.[0].progress ?? {})).toEqual(['study', 'known', 'revisit', 'phase', 'practiceDone'])
  })

  it('filters out-of-range indices, deduplicates, and keeps known and revisit disjoint', () => {
    const task = makeTask()
    const tasks = map(task)
    saveGuideProgress(
      layout({ step: 0, file: 0, note: 0, mode: 'diff', study: 0, known: [2, 2, 1, 9], revisit: [2, 3, 3, 1, -1] }),
      tasks,
      authorized,
    )
    expect(task.codeGuides?.[0].progress).toEqual({ study: 0, known: [1, 2], revisit: [3] })
  })

  it('drops known and revisit indices beyond the guide steps', () => {
    const task = makeTask()
    const tasks = map(task)
    saveGuideProgress(layout({ step: 0, file: 0, note: 0, mode: 'diff', known: [5, 6, 6], revisit: [7] }), tasks, authorized)
    expect(task.codeGuides?.[0].progress).toEqual({ known: [5] })
  })

  it('treats a study index beyond the guide steps as undefined', () => {
    const task = makeTask('completed', [guide({ study: 2, phase: 'apply' })])
    const tasks = map(task)
    saveGuideProgress(layout({ step: 0, file: 0, note: 0, mode: 'diff', study: 6, phase: 'apply' }), tasks, authorized)
    expect(task.codeGuides?.[0].progress).toEqual({ phase: 'apply' })
  })

  it('skips tabs without progress fields and does not mutate unchanged records', () => {
    const initial = guide({ study: 1 })
    const task = makeTask('completed', [initial])
    const tasks = map(task)
    saveGuideProgress(layout({ step: 1, file: 0, note: 0, mode: 'diff' }), tasks, authorized)
    expect(task.codeGuides).toEqual([initial])
    expect(task.codeGuides?.[0]).toBe(initial)
    saveGuideProgress(layout({ step: 1, file: 0, note: 0, mode: 'diff', study: 1 }), tasks, authorized)
    expect(task.codeGuides?.[0]).toBe(initial)
  })

  it('requires an authorized project, completed matching task and matching guide', () => {
    const running = makeTask('running')
    const other = makeTask('completed')
    other.projectId = '55555555-5555-4555-8555-555555555555'
    const tasks = map(running, other)
    const position = { step: 0, file: 0, note: 0, mode: 'diff', study: 3 }
    saveGuideProgress(layout(position), tasks, () => false)
    expect(running.codeGuides?.[0].progress).toBeUndefined()
    expect(other.codeGuides?.[0].progress).toBeUndefined()
    saveGuideProgress(layout(position, { taskId: other.id }), tasks, authorized)
    expect(other.codeGuides?.[0].progress).toBeUndefined()
    saveGuideProgress(layout(position, { guideId: '66666666-6666-4666-8666-666666666666' }), tasks, authorized)
    expect(running.codeGuides?.[0].progress).toBeUndefined()
    const completed = makeTask('completed')
    saveGuideProgress(layout(position), map(completed), () => false)
    expect(completed.codeGuides?.[0].progress).toBeUndefined()
  })

  it('keeps saved progress when the guide tab is closed or reopened without progress', () => {
    const task = makeTask('completed', [guide({ study: 4, phase: 'explain' })])
    const tasks = map(task)
    const closed: WorkbenchLayout = { tabs: [], side: 'hidden', width: 400, height: 300 }
    saveGuideProgress(closed, tasks, authorized)
    saveGuideProgress(layout({ step: 0, file: 0, note: 0, mode: 'diff' }), tasks, authorized)
    expect(task.codeGuides?.[0].progress).toEqual({ study: 4, phase: 'explain' })
  })

  it('restores the original learning record on rollback', () => {
    const original = guide({ study: 1, known: [0] })
    const task = makeTask('completed', [original])
    const tasks = map(task)
    const rollback = saveGuideProgress(
      layout({ step: 0, file: 0, note: 0, mode: 'diff', study: 5, known: [2, 3], revisit: [2], phase: 'apply' }),
      tasks,
      authorized,
    )
    expect(task.codeGuides?.[0].progress?.study).toBe(5)
    rollback()
    expect(task.codeGuides).toEqual([original])
    expect(task.codeGuides?.[0]).toBe(original)
  })

  it('preserves FSRS-reviewed steps when stale tab labels submit the opposite state', () => {
    const review = (step: number, grade: 'again' | 'hard' | 'good' | 'easy', due: number) => ({
      step,
      grade,
      due,
      last_review: 1000,
      stability: 2.5,
      difficulty: 5,
      elapsed_days: 0,
      scheduled_days: 3,
      learning_steps: 0,
      reps: 1,
      lapses: 0,
      state: 2 as const,
    })
    const original = guide({
      known: [1],
      revisit: [2],
      reviews: [review(1, 'good', 100000), review(2, 'again', 20000), review(4, 'easy', 300000), review(5, 'hard', 5000)],
    })
    const task = makeTask('completed', [original])
    const tasks = map(task)
    saveGuideProgress(
      layout({ step: 0, file: 0, note: 0, mode: 'diff', known: [0, 2, 5], revisit: [1, 4, 3] }),
      tasks,
      authorized,
    )
    expect(task.codeGuides?.[0].progress).toEqual({
      known: [0, 1, 4],
      revisit: [2, 3, 5],
    })
    expect(task.codeGuides?.[0].reviews).toEqual(original.reviews)
    expect(task.codeGuides?.[0].reviews?.[0].due).toBe(100000)
    expect(task.codeGuides?.[0].reviews?.[1].due).toBe(20000)
  })

  it('still removes rated steps from stale markers even when tab submits only matching labels', () => {
    const original = guide({
      reviews: [
        {
          step: 1,
          grade: 'good',
          due: 100000,
          last_review: 1000,
          stability: 2.5,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 3,
          learning_steps: 0,
          reps: 1,
          lapses: 0,
          state: 2,
        },
      ],
    })
    const task = makeTask('completed', [original])
    const tasks = map(task)
    saveGuideProgress(layout({ step: 0, file: 0, note: 0, mode: 'diff', known: [1], revisit: [1] }), tasks, authorized)
    expect(task.codeGuides?.[0].progress).toEqual({ known: [1] })
  })

  it('rolls back rated step progress when persistence fails', () => {
    const original = guide({
      known: [0],
      reviews: [
        {
          step: 1,
          grade: 'again',
          due: 50000,
          last_review: 1000,
          stability: 2.5,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 3,
          learning_steps: 0,
          reps: 1,
          lapses: 0,
          state: 2,
        },
      ],
    })
    const task = makeTask('completed', [original])
    const tasks = map(task)
    const rollback = saveGuideProgress(
      layout({ step: 0, file: 0, note: 0, mode: 'diff', known: [1, 2], revisit: [1] }),
      tasks,
      authorized,
    )
    expect(task.codeGuides?.[0].progress).toEqual({ known: [0, 2], revisit: [1] })
    rollback()
    expect(task.codeGuides?.[0]).toBe(original)
    expect(task.codeGuides?.[0].reviews?.[0].due).toBe(50000)
  })
})

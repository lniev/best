import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { afterEach, expect, it } from 'vitest'
import { codeGuideSchema, type CodeGuide, type GuideOverview, type LocalTask } from '@best/contracts'
import {
  localToolsAvailable,
  openProject,
  releaseProject,
  type Project,
} from '../../../../../src/main/projects/access'
import {
  acceptAutomaticGuide,
  buildAutomaticGuide,
} from '../../../../../src/main/plugins/code-guide/automatic'
import { knowledgeOverview } from '../../../../../src/main/plugins/code-guide/knowledge'
import { masteryKey } from '../../../../../src/main/plugins/code-guide/mastery'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
const projects: Project[] = []

afterEach(() => {
  for (const project of projects.splice(0)) releaseProject(project)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const uid = (suffix: string) => `00000000-0000-4000-8000-0000000000${suffix}`
const sig = () => new AbortController().signal

const SRC_OLD = [
  '// pricing module',
  'export function applyDiscount(price: number, rate: number): number {',
  '  if (rate < 0 || rate > 1) {',
  "    throw new Error('invalid discount rate')",
  '  }',
  '  return price * (1 - rate)',
  '}',
  '',
  'export function unreachable() {',
  '  return 1',
  '}',
  '',
].join('\n')
const SRC_NEW = SRC_OLD.replace(
  "  if (rate < 0 || rate > 1) {\n    throw new Error('invalid discount rate')\n  }",
  "  if (!Number.isFinite(price) || !Number.isFinite(rate)) {\n    throw new Error('invalid input')\n  }\n  if (rate < 0 || rate > 1) {\n    throw new Error('invalid discount rate')\n  }",
)
const PATCH = createTwoFilesPatch('a/src/pricing.ts', 'b/src/pricing.ts', SRC_OLD, SRC_NEW, '', '', {
  context: 3,
})

const SECRET = 'UNIQUE_SECRET_PROMPT_zq81_do_not_leak'

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-code-guide-auto-'))
  roots.push(root)
  const project = await openProject(root)
  projects.push(project)
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return { root, project, write }
}

function task(
  changes: LocalTask['changes'],
  overrides: Partial<LocalTask> = {},
): LocalTask {
  return {
    id: uid('10'),
    projectId: uid('01'),
    conversationId: uid('02'),
    agentId: 'acp',
    modelId: 'default',
    prompt: SECRET,
    createdAt: 1,
    status: 'running',
    events: [],
    changes,
    ...overrides,
  }
}

const change = (
  path: string,
  diff: string,
  extra: Partial<LocalTask['changes'][number]> = {},
): LocalTask['changes'][number] => ({
  id: uid('21'),
  path,
  diff,
  canUndo: true,
  undone: false,
  ...extra,
})

function overview(
  auto: GuideOverview['settings']['auto'],
  topics: GuideOverview['topics'] = [],
): GuideOverview {
  return {
    settings: { auto, depth: 'standard' },
    topics,
    total: topics.length,
    due: 0,
  }
}

function topic(
  path: string,
  extra: Partial<GuideOverview['topics'][number]> = {},
): GuideOverview['topics'][number] {
  return {
    projectId: uid('01'),
    conversationId: uid('02'),
    taskId: uid('10'),
    guideId: uid('30'),
    step: 0,
    concept: 'applyDiscount',
    title: '折扣计算',
    status: 'known',
    reps: 1,
    occurrences: 1,
    path,
    line: 3,
    automatic: true,
    updatedAt: 1,
    ...extra,
  }
}

const mentionsSecret = (guide: CodeGuide) => {
  const texts = [
    guide.title,
    ...guide.steps.flatMap((step) => [
      step.title,
      step.summary,
      ...step.files.flatMap((file) => file.notes.flatMap((note) => [note.title, note.body, note.detail ?? ''])),
    ]),
  ]
  return texts.some((text) => text.includes(SECRET))
}

mac('builds and accepts an automatic guide pointing at the modified function lines without leaking prompt', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', SRC_NEW)
  const running = task([change('src/pricing.ts', PATCH)])
  const guide = await buildAutomaticGuide(running, project, [running], overview('all'), sig())
  expect(guide).toBeDefined()
  if (!guide) return
  expect(codeGuideSchema.safeParse(guide).success).toBe(true)
  expect(guide.automatic).toBe(true)
  expect(mentionsSecret(guide)).toBe(false)
  const files = guide.steps.flatMap((step) => step.files)
  expect(files.length).toBeGreaterThan(0)
  const target = files.find((file) => file.path === 'src/pricing.ts')
  expect(target).toBeDefined()
  if (!target) return
  const added = target.code.split('\n').findIndex((line) => line.includes('Number.isFinite'))
  expect(added).toBeGreaterThanOrEqual(0)
  expect(target.startLine + added).toBe(target.notes[0].line)
  expect(target.before?.source).toBe('turn')
  expect(target.code).toContain('applyDiscount')
  expect(JSON.stringify(target.notes)).toContain('applyDiscount')
  expect(acceptAutomaticGuide(guide, running, overview('all'), project)).toBe(true)
})

mac('rejects undone, unverifiable, ordinary unchanged files and stale code or line numbers', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', SRC_NEW)
  write('src/ordinary.ts', 'export const untouched = 1\n')

  const undoneTask = task([change('src/pricing.ts', PATCH, { undone: true })])
  const undoneGuide = await buildAutomaticGuide(undoneTask, project, [undoneTask], overview('all'), sig())
  expect(undoneGuide).toBeUndefined()

  const unverifiableTask = task([change('src/ordinary.ts', 'irrelevant diff\n', { canUndo: false })])
  const unverifiableGuide = await buildAutomaticGuide(
    unverifiableTask,
    project,
    [unverifiableTask],
    overview('all'),
    sig(),
  )
  expect(unverifiableGuide).toBeUndefined()

  const ordinaryTask = task([])
  const ordinaryGuide = await buildAutomaticGuide(ordinaryTask, project, [ordinaryTask], overview('all'), sig())
  expect(ordinaryGuide).toBeUndefined()

  const validTask = task([change('src/pricing.ts', PATCH)])
  const valid = await buildAutomaticGuide(validTask, project, [validTask], overview('all'), sig())
  expect(valid).toBeDefined()
  if (!valid) return
  expect(acceptAutomaticGuide(valid, validTask, overview('all'), project)).toBe(true)

  write('src/pricing.ts', SRC_NEW.replace('Number.isFinite(price)', 'check(price)'))
  expect(acceptAutomaticGuide(valid, validTask, overview('all'), project)).toBe(false)
  const changed = await buildAutomaticGuide(validTask, project, [validTask], overview('all'), sig())
  expect(changed).toBeUndefined()

  write('src/pricing.ts', SRC_NEW)
  expect(acceptAutomaticGuide(valid, validTask, overview('all'), project)).toBe(true)

  const shifted = structuredClone(valid)
  const file = shifted.steps.flatMap((step) => step.files).find((f) => f.path === 'src/pricing.ts')!
  file.startLine += 25
  file.notes = file.notes.map((note) => ({ ...note, line: note.line + 25 }))
  expect(acceptAutomaticGuide(shifted, validTask, overview('all'), project)).toBe(false)

  const forged = structuredClone(valid)
  const forgedFile = forged.steps.flatMap((step) => step.files).find((f) => f.path === 'src/pricing.ts')!
  forgedFile.code = forgedFile.code.replace('applyDiscount', 'applyDiscount_')
  expect(acceptAutomaticGuide(forged, validTask, overview('all'), project)).toBe(false)
})

mac('honours auto off/all/new, skips known files and same concept in other files under new only', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', SRC_NEW)
  write('src/other.ts', SRC_NEW)
  const other = createTwoFilesPatch('a/src/other.ts', 'b/src/other.ts', SRC_OLD, SRC_NEW, '', '', { context: 3 })
  const running = task([change('src/pricing.ts', PATCH), change('src/other.ts', other, { id: uid('22') })])

  const off = await buildAutomaticGuide(running, project, [running], overview('off'), sig())
  expect(off).toBeUndefined()

  const allUnknown = await buildAutomaticGuide(
    running,
    project,
    [running],
    overview('all', [topic('src/pricing.ts')]),
    sig(),
  )
  expect(allUnknown).toBeDefined()
  if (allUnknown) {
    expect(allUnknown.steps.flatMap((s) => s.files).some((f) => f.path === 'src/pricing.ts')).toBe(true)
    expect(acceptAutomaticGuide(allUnknown, running, overview('all', [topic('src/pricing.ts')]), project)).toBe(true)
  }

  const newKnown = await buildAutomaticGuide(
    running,
    project,
    [running],
    overview('new', [topic('src/pricing.ts')]),
    sig(),
  )
  if (newKnown) {
    const paths = newKnown.steps.flatMap((s) => s.files).map((f) => f.path)
    expect(paths).not.toContain('src/pricing.ts')
    expect(paths).toContain('src/other.ts')
  }
  expect(
    newKnown === undefined || acceptAutomaticGuide(newKnown, running, overview('new', [topic('src/pricing.ts')]), project),
  ).toBe(true)

  const concept = allUnknown?.steps[0]?.lesson?.concept
  expect(concept).toBeTruthy()
  const sameConcept = overview('new', [topic('src/other.ts', { concept })])
  expect(await buildAutomaticGuide(running, project, [running], sameConcept, sig())).toBeUndefined()

  const newSamePathOnly = await buildAutomaticGuide(
    running,
    project,
    [running],
    overview('new', [topic('src/other.ts', { concept: 'applyDiscount' })]),
    sig(),
  )
  if (newSamePathOnly) {
    const files = newSamePathOnly.steps.flatMap((s) => s.files)
    expect(files.some((f) => f.path === 'src/pricing.ts')).toBe(true)
    expect(files.some((f) => f.path === 'src/other.ts')).toBe(false)
  }

  const newOtherProject = await buildAutomaticGuide(
    running,
    project,
    [running],
    overview('new', [topic('src/pricing.ts', { projectId: uid('99') })]),
    sig(),
  )
  expect(newOtherProject).toBeDefined()
  if (newOtherProject) {
    expect(newOtherProject.steps.flatMap((s) => s.files).some((f) => f.path === 'src/pricing.ts')).toBe(true)
    expect(
      acceptAutomaticGuide(newOtherProject, running, overview('new', [topic('src/pricing.ts', { projectId: uid('99') })]), project),
    ).toBe(true)
  }
})

mac('returns undefined without throwing when aborted, released or patch mismatches', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', SRC_NEW)
  const running = task([change('src/pricing.ts', PATCH)])
  const controller = new AbortController()
  controller.abort()
  await expect(
    buildAutomaticGuide(running, project, [running], overview('all'), controller.signal),
  ).resolves.toBeUndefined()

  const tampered = task([change('src/pricing.ts', PATCH.replace('+', '+// forged\n'))])
  await expect(
    buildAutomaticGuide(tampered, project, [tampered], overview('all'), sig()),
  ).resolves.toBeUndefined()
  await expect(
    buildAutomaticGuide(running, project, [running], overview('all'), sig()),
  ).resolves.toBeDefined()

  write('src/pricing.ts', SRC_OLD)
  await expect(
    buildAutomaticGuide(running, project, [running], overview('all'), sig()),
  ).resolves.toBeUndefined()

  write('src/pricing.ts', SRC_NEW)
  releaseProject(project)
  await expect(
    buildAutomaticGuide(running, project, [running], overview('all'), sig()),
  ).resolves.toBeUndefined()
})

mac('builds an automatic guide for a temporary new file created from /dev/null', async () => {
  const { project, write } = await setup()
  const line = 'export const inc = (n: number) => n+1'
  write('src/inc.ts', `${line}\n`)
  const diff = createTwoFilesPatch('/dev/null', 'b/src/inc.ts', '', `${line}\n`, '', '', { context: 3 })
  const newFile = task([change('src/inc.ts', diff)])
  const guide = await buildAutomaticGuide(newFile, project, [newFile], overview('all'), sig())
  expect(guide).toBeDefined()
  if (!guide) return
  expect(codeGuideSchema.safeParse(guide).success).toBe(true)
  const target = guide.steps.flatMap((s) => s.files).find((f) => f.path === 'src/inc.ts')
  expect(target).toBeDefined()
  if (!target) return
  expect(target.before?.code).toBe('')
  expect(acceptAutomaticGuide(guide, newFile, overview('all'), project)).toBe(true)
})

mac('hidden mastered concept still filters new even with empty visible topics', async () => {
  const { project, write } = await setup()
  write('src/pricing.ts', SRC_NEW)
  const running = task([change('src/pricing.ts', PATCH)])
  const all = knowledgeOverview([], running.projectId, overview('all').settings, Date.now())
  const guide = await buildAutomaticGuide(running, project, [running], all, sig())
  expect(guide).toBeDefined()
  if (!guide) return
  const concept = guide.steps[0].lesson?.concept
  expect(concept).toBeTruthy()
  if (!concept) return

  const known = overview('new', [topic('src/other.ts', { projectId: uid('99'), concept, status: 'known' })])
  expect(acceptAutomaticGuide(guide, running, known, project)).toBe(false)
  expect(await buildAutomaticGuide(running, project, [running], known, sig())).toBeUndefined()

  const different = overview('new', [topic('src/pricing.ts', { projectId: uid('99'), concept: '另一个概念', status: 'known' })])
  expect(acceptAutomaticGuide(guide, running, different, project)).toBe(true)
  const differentGuide = await buildAutomaticGuide(running, project, [running], different, sig())
  expect(differentGuide).toBeDefined()
  if (!differentGuide) return
  expect(
    differentGuide.steps.flatMap((step) => step.files).some((file) => file.path === 'src/pricing.ts'),
  ).toBe(true)

  const legacy = structuredClone(guide)
  delete legacy.steps[0].lesson
  legacy.steps[0].title = 'src/pricing.ts'
  expect(
    acceptAutomaticGuide(
      legacy,
      running,
      overview('new', [
        topic('src/pricing.ts', {
          projectId: uid('99'),
          concept: 'src/pricing.ts',
          status: 'known',
        }),
      ]),
      project,
    ),
  ).toBe(true)

  const key = masteryKey(concept)
  const hidden = knowledgeOverview(
    [],
    running.projectId,
    overview('new').settings,
    Date.now(),
    new Map([[key, { key, known: true, updatedAt: 1 }]]),
  )
  expect(hidden.topics).toEqual([])
  expect(acceptAutomaticGuide(guide, running, hidden, project)).toBe(false)
  expect(await buildAutomaticGuide(running, project, [running], hidden, sig())).toBeUndefined()
})

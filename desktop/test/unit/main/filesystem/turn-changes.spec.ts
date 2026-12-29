import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { codexEvents } from '../../../../src/main/agent/adapters/codex/events'
import { snapshot, type Snapshot } from '../../../../src/main/filesystem/files'
import { TurnChanges } from '../../../../src/main/filesystem/turn-changes'
import { access, localToolsAvailable, openProject, type Access } from '../../../../src/main/projects/access'
import { TaskJournal } from '../../../../src/main/storage/task-journal'

const cleanPreimages = new Map<string, string>()

vi.mock('../../../../src/main/filesystem/turn-baseline', async (importOriginal) => {
  const mod =
    await importOriginal<typeof import('../../../../src/main/filesystem/turn-baseline')>()
  return {
    ...mod,
    cleanBaseline: vi.fn(async (_project: Access, path: string) =>
      cleanPreimages.get(path),
    ),
  }
})

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []

beforeEach(() => {
  cleanPreimages.clear()
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-turn-changes-'))
  roots.push(root)
  const project = access(await openProject(root))
  const signal = new AbortController().signal
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return { project, signal, write }
}

function createTurn(project: Access, signal: AbortSignal, seed?: Promise<Map<string, Snapshot | null>>) {
  const task: LocalTask = {
    id: 'turn',
    projectId: 'project',
    conversationId: 'chat',
    agentId: 'acp',
    modelId: 'default',
    prompt: 'edit',
    createdAt: 1,
    status: 'running',
    events: [],
    changes: [],
  }
  const journal = new TaskJournal()
  const tracker = new TurnChanges(project, task, journal, signal, seed)
  return { task, tracker, journal }
}

function counts(diff: string) {
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

mac('uses the turn-start baseline instead of a null provider before-image for late edits', async () => {
  const { project, signal, write } = await setup()
  const original = Array.from({ length: 28 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n'
  write('package.json', original)
  const before = snapshot(project, 'package.json', 'preview')!
  const baseline = new Map<string, Snapshot | null>([['package.json', before]])
  const { task, tracker } = createTurn(project, signal, Promise.resolve(baseline))
  await tracker.ready

  const next = original.replace('line 3\n', 'line three\n').replace('line 10\n', '')
  write('package.json', next)
  tracker.edit({ id: 'a1', path: 'package.json', phase: 'done', before: null, after: next })
  await tracker.finish()

  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(1)
  expect(task.changes[0].diff).toContain('--- a/package.json')
  expect(task.changes[0].diff).not.toContain('--- /dev/null')
  expect(counts(task.changes[0].diff)).toEqual({ additions: 1, deletions: 2 })
  expect(task.changes[0].canUndo).toBe(true)
})

mac('falls back to a verified clean git preimage for late edits that omit oldText', async () => {
  const { project, signal, write } = await setup()
  const original = Array.from({ length: 20 }, (_, i) => 'item ' + i).join('\n') + '\n'
  write('tracked.md', original)
  cleanPreimages.set('tracked.md', original)

  const next = original.replace('item 5\n', 'item five\n')
  write('tracked.md', next)
  const baseline = new Map<string, Snapshot | null>()
  const { task, tracker } = createTurn(project, signal, Promise.resolve(baseline))
  await tracker.ready
  tracker.edit({ id: 'a2', path: 'tracked.md', phase: 'done', after: next })
  await tracker.finish()

  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(1)
  expect(task.changes[0].diff).toContain('-item 5')
  expect(task.changes[0].diff).toContain('+item five')
  expect(counts(task.changes[0].diff)).toEqual({ additions: 1, deletions: 1 })
  expect(task.changes[0].canUndo).toBe(true)
})

mac('still previews genuinely new files reported late without a baseline preimage', async () => {
  const { project, signal, write } = await setup()
  const baseline = new Map<string, Snapshot | null>()
  const { task, tracker } = createTurn(project, signal, Promise.resolve(baseline))
  await tracker.ready

  write('new-a.md', 'alpha\nbeta\n')
  tracker.edit({ id: 'a3', path: 'new-a.md', phase: 'done', before: null, after: 'alpha\nbeta\n' })
  write('new-b.md', 'gamma\ndelta\n')
  tracker.edit({ id: 'a4', path: 'new-b.md', phase: 'done', after: 'gamma\ndelta\n' })
  await tracker.finish()

  expect(task.changes).toHaveLength(2)
  for (const row of task.changes) {
    expect(row.diff).toContain('--- /dev/null')
    expect(counts(row.diff)).toEqual({ additions: 2, deletions: 0 })
    expect(row.canUndo).toBe(false)
  }
})

mac('does not mark happy-path start/done stale when before text is omitted', async () => {
  const { project, signal, write } = await setup()
  write('note.md', 'before\n')
  const { task, tracker } = createTurn(project, signal)
  tracker.edit({ id: 'a5', path: 'note.md', phase: 'start' })
  write('note.md', 'after\n')
  tracker.edit({ id: 'a5', path: 'note.md', phase: 'done', after: 'after\n' })

  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(1)
  expect(counts(task.changes[0].diff)).toEqual({ additions: 1, deletions: 1 })
  expect(task.changes[0].canUndo).toBe(true)
})

const visualization = 'desktop/out/visualizations/best-menu-bar.html'

const firstVersion = '<main>\n<p>draft</p>\n</main>\n'
const update = '@@ -1,3 +1,4 @@\n <main>\n-<p>draft</p>\n+<p>first</p>\n+<p>last</p>\n </main>\n'
const finalVersion = '<main>\n<p>first</p>\n<p>last</p>\n</main>\n'

mac('rolls a late add and a subsequent live update into one read-only creation', async () => {
  for (const path of [visualization, 'src/demo.html']) {
    const { project, signal, write } = await setup()
    const { task, tracker, journal } = createTurn(project, signal)
    write(path, firstVersion)
    tracker.edit({ id: 'add', path, phase: 'done', before: null, after: firstVersion })
    tracker.edit({ id: 'update', path, phase: 'start', patch: update })
    write(path, finalVersion)
    tracker.edit({ id: 'update', path, phase: 'done' })
    tracker.diff('--- a/' + path + '\n+++ b/' + path + '\n' + update)
    await tracker.finish()
    expect(task.changeNotice).toBeUndefined()
    expect(task.changes).toHaveLength(1)
    expect(task.changes[0]).toMatchObject({ path, canUndo: false })
    expect(task.changes[0].diff).toContain('--- /dev/null')
    expect(counts(task.changes[0].diff)).toEqual({ additions: 4, deletions: 0 })
    task.status = 'completed'
    expect(() => journal.take(task)).toThrow('只供查看')
  }
})

mac('reconstructs late add and patch events already overtaken by the final write', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  write(visualization, finalVersion.replace('last', 'final'))
  tracker.edit({ id: 'add', path: visualization, phase: 'done', before: null, after: firstVersion })
  tracker.edit({ id: 'update', path: visualization, phase: 'done', patch: update })
  tracker.edit({ id: 'last', path: visualization, phase: 'done', patch: '@@ -3 +3 @@\n-<p>last</p>\n+<p>final</p>\n' })
  await tracker.finish()
  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(1)
  expect(task.changes[0].diff).toContain('+<p>final</p>')
  expect(counts(task.changes[0].diff)).toEqual({ additions: 4, deletions: 0 })
})

mac('preserves a trusted original snapshot across an exact late update and never widens output permissions', async () => {
  for (const path of ['src/demo.html', visualization]) {
    const { project, signal, write } = await setup()
    const { task, tracker, journal } = createTurn(project, signal)
    mkdirSync(dirname(join(project.root, path)), { recursive: true })
    tracker.edit({ id: 'add', path, phase: 'start', before: null })
    write(path, firstVersion)
    tracker.edit({ id: 'add', path, phase: 'done', after: firstVersion })
    write(path, finalVersion)
    tracker.edit({ id: 'update', path, phase: 'done', patch: update })
    await tracker.finish()
    expect(task.changeNotice).toBeUndefined()
    expect(task.changes).toHaveLength(1)
    expect(counts(task.changes[0].diff)).toEqual({ additions: 4, deletions: 0 })
    expect(task.changes[0].canUndo).toBe(path !== visualization)
    if (path !== visualization) {
      task.status = 'completed'
      expect(journal.take(task).revisions[0]).toMatchObject({ before: null, after: { text: finalVersion } })
    }
  }
})

mac('keeps path evidence and other change notices when the reported creation chain is incomplete', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  task.changeNotice = '其他文件的快照不完整'
  write(visualization, finalVersion)
  tracker.edit({ id: 'add', path: visualization, phase: 'done', before: null, after: firstVersion })
  tracker.edit({ id: 'bad', path: visualization, phase: 'done', patch: update.replace('draft', 'mismatch') })
  await tracker.finish()
  expect(task.changeNotice).toBe('其他文件的快照不完整')
  expect(task.changes).toMatchObject([{ path: visualization, diff: '', canUndo: false }])
})

mac('captures before and after snapshots of reported visualizations without granting general access or undo', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  const path = join(project.root, visualization)
  write(visualization, '<p>old</p>\n')
  tracker.edit({ id: 'html', path, phase: 'start' })
  write(visualization, '<p>updated</p>\n<p>menu</p>\n')
  tracker.edit({ id: 'html', path, phase: 'done' })
  await tracker.finish()

  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(1)
  expect(task.changes[0]).toMatchObject({ path: visualization, canUndo: false })
  expect(task.changes[0].diff).toContain('-<p>old</p>')
  expect(counts(task.changes[0].diff)).toEqual({ additions: 2, deletions: 1 })
  expect(() => snapshot(project, visualization, 'preview')).toThrow()
})

mac('shows a late Codex add and a verified turn patch as one read-only row per HTML file', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  const path = 'out/visualizations/overview.html'
  const after = '<p>menu</p>\n'
  task.agentId = 'codex'
  const send = codexEvents({
    task,
    root: project.root,
    history: [],
    signal,
    active() {},
    bind() {},
    approve: async () => false,
    emit() {},
    fileEdit: (edit) => tracker.edit(edit),
    turnDiff: (diff) => tracker.diff(diff),
  })
  write(visualization, after)
  send('item/completed', {
    item: {
      type: 'fileChange',
      id: 'add',
      status: 'completed',
      changes: [{ path: join(project.root, visualization), kind: { type: 'add' }, diff: after }],
    },
  })
  write(path, '<p>new</p>\n')
  send('item/completed', {
    item: { type: 'fileChange', id: 'edit', status: 'completed', changes: [{ path }] },
  })
  send('turn/diff/updated', {
    diff: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-<p>old</p>\n+<p>new</p>\n`,
  })
  await tracker.finish()

  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(2)
  expect(task.changes[0]).toMatchObject({ path: visualization, canUndo: false })
  expect(task.changes[0].diff).toContain('--- /dev/null')
  expect(task.changes[1]).toMatchObject({ path, canUndo: false })
  expect(counts(task.changes[1].diff)).toEqual({ additions: 1, deletions: 1 })
})

mac('keeps confirmed path-only HTML edits without deriving additions from the current file', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  const after = '<p>existing</p>\n'
  write(visualization, after)
  tracker.edit({ id: 'late', path: visualization, phase: 'start' })
  tracker.edit({ id: 'late', path: visualization, phase: 'done' })
  const path = 'out/visualizations/page.html'
  write(path, after)
  tracker.edit({ id: 'after', path, phase: 'done', after })
  const unverified = 'out/visualizations/unverified.html'
  write(unverified, after)
  tracker.edit({ id: 'patch', path: unverified, phase: 'done', patch: '@@ -1 +1 @@\n-other\n+missing\n' })
  await tracker.finish()
  expect(task.changeNotice).toBeUndefined()
  expect(task.changes).toHaveLength(3)
  for (const row of task.changes) expect(row).toMatchObject({ diff: '', canUndo: false })
})

mac('does not include failed, linked, private, or unrelated build outputs in a turn', async () => {
  const { project, signal, write } = await setup()
  const { task, tracker } = createTurn(project, signal)
  write(visualization, 'initial')
  tracker.edit({ id: 'failed', path: visualization, phase: 'start' })
  tracker.edit({ id: 'failed', path: visualization, phase: 'failed' })
  for (const path of [
    'out/page.html',
    'out/visualizations/secret.html',
    'out/visualizations/page.js',
    'out/visualizations/sub/page.html',
    '.private/out/visualizations/page.html',
  ]) {
    write(path, 'private')
    tracker.edit({ id: path, path, phase: 'done', before: null })
  }
  const link = 'out/visualizations/link.html'
  symlinkSync(join(project.root, visualization), join(project.root, link))
  tracker.edit({ id: 'link', path: link, phase: 'done', before: null })
  await tracker.finish()
  expect(task.changes).toEqual([])
})

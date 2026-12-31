import { execFileSync } from 'node:child_process'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { LocalTask } from '@best/contracts'
import { afterEach, expect, it } from 'vitest'
import { turnBaseline } from '../../../../src/main/filesystem/turn-baseline'
import { TurnChanges } from '../../../../src/main/filesystem/turn-changes'
import { access, localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import { TaskJournal } from '../../../../src/main/storage/task-journal'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-command-'))
  roots.push(root)
  const project = access(await openProject(root))
  const file = (path: string) => join(root, path)
  const write = (path: string, text: string) => {
    mkdirSync(dirname(file(path)), { recursive: true })
    writeFileSync(file(path), text)
  }
  const journal = new TaskJournal()
  async function start(options: Partial<LocalTask> = {}) {
    const task: LocalTask = {
      id: crypto.randomUUID(), projectId: 'project', conversationId: 'c', prompt: 'edit', agentId: 'claude',
      modelId: 'default', status: 'running', events: [], changes: [], createdAt: Date.now(), ...options,
    }
    const abort = new AbortController()
    const tracker = new TurnChanges(project, task, journal, abort.signal, turnBaseline(project, abort.signal))
    await tracker.ready
    const command = tracker.commands.event.bind(tracker.commands)
    const run = (id: string, source: string, perform: () => void) => {
      command({ id, phase: 'start', command: source })
      perform()
      command({ id, phase: 'done' })
    }
    return { task, abort, tracker, command, run }
  }
  return { root, file, write, journal, start }
}

mac('captures an inline Python change on top of existing local edits without collecting other files', async () => {
  const { file, write, start } = await setup()
  const path = 'desktop/src/renderer/src/review/review.module.css'
  write(path, '.existing { color: inherit; }\n')
  const { run, tracker, task } = await start()
  run('bash', "python3 - <<'PY'\nfrom pathlib import Path\np=Path('" + path + "')\np.write_text(s)\nPY", () => {
    write('another.txt', 'not this command')
    write(path, '.existing { color: inherit; }\n.row { background: transparent; }\n')
  })
  writeFileSync(file('unrelated.txt'), 'external')
  await tracker.finish()
  expect(task.changes).toMatchObject([{ path, canUndo: false }])
  expect(task.changes[0].diff).toContain('+.row')
  expect(task.changes[0].diff).not.toContain('+.existing')
  expect(JSON.stringify(task)).not.toMatch(/python3|another.txt|external/)
})

mac('records command create, rename, delete, and failed exits after writes, while dropping net zero', async () => {
  const { file, write, start } = await setup()
  write('old.txt', 'move me\n')
  const { run, tracker, task, command } = await start()
  run('new', 'echo hello > new.txt', () => write('new.txt', 'hello\n'))
  run('undo', 'rm new.txt', () => unlinkSync(file('new.txt')))
  run('move', 'mv old.txt moved.txt', () => renameSync(file('old.txt'), file('moved.txt')))
  command({ id: 'failed', phase: 'start', command: 'echo x > path/created.txt && false' })
  write('path/created.txt', 'x\n')
  command({ id: 'failed', phase: 'failed' })
  await tracker.finish()
  expect(task.changes.map(c => c.path).sort()).toEqual(['moved.txt', 'old.txt', 'path/created.txt'])
  expect(task.changes.find(c => c.path === 'old.txt')?.diff).toContain('-move me')
  expect(task.changes.every(c => !c.canUndo)).toBe(true)
})

mac('joins command and native revisions in either order and does not double count native patches', async () => {
  const { write, start } = await setup()
  write('a.ts', 'initial\n')
  const { run, tracker, task } = await start({ agentId: 'codex' })
  const edit = (id: string, text: string) => {
    tracker.edit({ id, phase: 'start', path: 'a.ts' })
    write('a.ts', text)
    tracker.edit({ id, phase: 'done', path: 'a.ts' })
  }
  edit('a', 'native\n')
  run('b', 'echo second > a.ts', () => write('a.ts', 'second\n'))
  edit('c', 'final\n')
  tracker.diff('--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-initial\n+native\n')
  await tracker.finish()
  expect(task.changes).toMatchObject([{ path: 'a.ts', canUndo: false }])
  expect(task.changes[0].diff).toContain('-initial\n+final')
  expect(task.changes[0].diff).not.toMatch(/second|native/)
})

mac('retains split command cwd, refreshes the baseline after approval and settles an ACP start without a result', async () => {
  const { root, write, start } = await setup()
  write('src/x.txt', 'before permission\n')
  const { command, task, tracker } = await start({ agentId: 'kimi' })
  command({ id: 'k', phase: 'start', cwd: join(root, 'src') })
  command({ id: 'k', phase: 'start', command: 'echo done > x.txt' })
  write('src/x.txt', 'user edit\n')
  await tracker.commands.resume()
  write('src/x.txt', 'done\n')
  await tracker.finish()
  expect(task.changes).toMatchObject([{ path: 'src/x.txt', canUndo: false }])
  expect(task.changes[0].diff).toContain('-user edit\n+done')
})

mac('requires a matching command after a Codex proposal, even when the process writes before item/started', async () => {
  const { write, start } = await setup()
  write('fast.ts', 'my changes\n')
  const { tracker, task, command } = await start({ agentId: 'codex' })
  const peer = await start()
  const propose = { id: 'overlap', command: 'echo yes > changed-by-peer.txt' }
  command({ ...propose, phase: 'prepare' })
  peer.run('other', 'echo peer > changed-by-peer.txt', () => write('changed-by-peer.txt', 'peer\n'))
  command({ ...propose, phase: 'start' })
  command({ ...propose, phase: 'done' })
  await peer.tracker.finish()
  expect(peer.task.changes.map(row => row.path)).toEqual(['changed-by-peer.txt'])
  command({ id: 'abandoned', phase: 'prepare', command: 'echo no > other.ts' })
  command({ id: 'fast', phase: 'prepare', command: 'echo yes > fast.ts' })
  write('fast.ts', 'yes\n')
  write('other.ts', 'not a command\n')
  command({ id: 'fast', phase: 'start', command: '/bin/zsh -lc "echo yes > fast.ts"' })
  command({ id: 'fast', phase: 'done' })
  await tracker.finish()
  expect(task.changes).toMatchObject([{ path: 'fast.ts', canUndo: false }])
  expect(task.changes[0].diff).toContain('-my changes\n+yes')
})

mac('keeps potential credentials out of command diffs even at the beginning of a line', async () => {
  const { start, write } = await setup()
  const { run, task, tracker } = await start()
  run('config', 'echo value > app.conf', () => write('app.conf', 'password=fixture-secret\n'))
  await tracker.finish()
  expect(task.changes).toMatchObject([{ path: 'app.conf', canUndo: false, diff: '' }])
  expect(JSON.stringify(task)).not.toContain('fixture-secret')
})

mac('does not attribute a simultaneous native edit to a command, regardless of which one started first', async () => {
  for (const nativeFirst of [true, false]) {
    const { write, start, journal } = await setup()
    const sh = await start()
    const editor = await start()
    journal.shareWorktree(sh.task)
    journal.shareWorktree(editor.task)
    const path = 'file.txt'
    const native = () => editor.tracker.edit({ path, phase: 'start', id: 'edit' })
    if (nativeFirst) native()
    sh.command({ id: 'shell', phase: 'start', command: 'touch file.txt' })
    if (!nativeFirst) native()
    write(path, 'native only')
    editor.tracker.edit({ path, phase: 'done', id: 'edit' })
    sh.command({ id: 'shell', phase: 'done' })
    await Promise.all([sh.tracker.finish(), editor.tracker.finish()])
    expect(sh.task.changes).toEqual([])
    expect(editor.task.changes).toMatchObject([{ path, canUndo: false }])
  }
})

mac('never merges outside changes across a gap between a command and a native edit', async () => {
  const { write, start } = await setup()
  const { run, task, tracker } = await start()
  const path = 'app.txt'
  run('a', 'echo one > app.txt', () => write(path, 'one\n'))
  write(path, 'outside\n')
  tracker.edit({ path, phase: 'start', id: 'edit' })
  write(path, 'outside\nmore\n')
  tracker.edit({ path, phase: 'done', id: 'edit' })
  await tracker.finish()
  expect(task.changes[0].diff).toContain('+one')
  expect(task.changes[0].diff).not.toContain('outside')
  expect(task.changeNotice).toContain('其他变化')
})

mac('rejects unsafe targets and skipped operations without leaking private content', async () => {
  const { file, write, start } = await setup()
  write('private.txt', 'old')
  symlinkSync(file('private.txt'), file('symbolic.txt'))
  linkSync(file('private.txt'), file('hard.txt'))
  const { run, tracker, task, command } = await start()
  for (const name of ['.env', 'credentials.json', 'node_modules/x.txt', 'symbolic.txt', 'hard.txt']) {
    run(name, 'echo test > ' + name, () => write(name, 'secret'))
  }
  run('binary', 'echo binary > binary.dat', () => write('binary.dat', 'ab\0binary'))
  command({ id: 'cancelled', phase: 'start', command: 'touch file.txt' })
  write('file.txt', 'outside')
  command({ id: 'cancelled', phase: 'cancelled' })
  command({ id: 'cancelled', phase: 'done' })
  await tracker.finish()
  expect(task.changes).toEqual([])
  for (const opts of [{ permission: 'read-only' }, { compact: true }, {}] as const) {
    const test = await start(opts)
    test.command({ id: 'blocked', phase: 'start', command: 'touch x.txt' })
    write('x.txt', Math.random().toString())
    if (!Object.keys(opts).length) test.abort.abort()
    test.command({ id: 'blocked', phase: 'done' })
    await test.tracker.finish()
    expect(test.task.changes).toEqual([])
  }
})

const git = '/Library/Developer/CommandLineTools/usr/bin/git'
it.runIf(localToolsAvailable && existsSync(git))(
  'limits opaque scripts to verified changes during the command, ignoring earlier, later and parallel writes',
  async () => {
    const { root, write, start, journal } = await setup()
    const runGit = (...args: string[]) => execFileSync(git, args, { cwd: root, env: {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', PATH: '/usr/bin:/bin',
    } })
    runGit('init', '-q')
    for (const path of ['clean', 'staged', 'before', 'after', 'untouched']) write(path, 'index\n')
    runGit('add', '.')
    write('staged', 'my draft\n')
    write('untouched', 'existing\n')
    const { task, run, tracker } = await start()
    write('before', 'not from command')
    await wait(12)
    run('generate', 'node generate.js', () => {
      for (const path of ['clean', 'staged', 'created']) write(path, 'generated\n')
    })
    await wait(12)
    write('after', 'not from command')
    await tracker.finish()
    expect(task.changes.map(c => c.path).sort()).toEqual(['clean', 'created', 'staged'])
    expect(task.changes.find(c => c.path === 'staged')?.diff).toContain('-my draft')
    expect(task.changeNotice).toContain('仅供查看')
    const paused = await start()
    paused.command({ id: 'during', phase: 'start', command: 'node generate.js' })
    const allow = paused.tracker.commands.withApproval(async () => {
      paused.task.status = 'waiting'
      write('staged', 'written while waiting\n')
      return true
    })
    await allow('命令', 'node generate.js', { kind: 'command', tool: 'Bash' })
    paused.task.status = 'running'
    await wait(12)
    write('staged', 'approved\n')
    paused.command({ id: 'during', phase: 'done' })
    await paused.tracker.finish()
    expect(paused.task.changes).toHaveLength(1)
    expect(paused.task.changes[0].diff).toContain('-written while waiting\n+approved')
    const other = await start()
    other.run('opaque', 'node generate.js', () => write('staged', 'another\n'))
    journal.shareWorktree(other.task)
    await other.tracker.finish()
    expect(other.task.changes).toEqual([])
  },
)

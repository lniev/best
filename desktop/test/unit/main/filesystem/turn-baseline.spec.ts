import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { cleanBaseline, commandBaseline, commandCandidates, turnBaseline } from '../../../../src/main/filesystem/turn-baseline'
import { access, localToolsAvailable, openProject } from '../../../../src/main/projects/access'

const executable = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)
const mac = it.runIf(localToolsAvailable && executable)
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-turn-baseline-'))
  roots.push(root)
  const project = access(await openProject(root))
  const signal = new AbortController().signal
  const file = (name: string) => join(root, name)
  const write = (name: string, text: string) => writeFileSync(file(name), text)
  const git = (...args: string[]) => execFileSync(executable!, args, {
    cwd: root, encoding: 'utf8', env: {
      HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  }).trim()
  expect(turnBaseline(project, signal)).toBeUndefined()
  git('init', '-q', '-b', 'sample')
  git('config', 'core.precomposeunicode', 'true')
  for (const name of ['clean name', 'both', 'deleted', 'staged', 'assumed', 'skipped', 'converted', '.env']) {
    write(name, 'original\n')
  }
  write('.gitattributes', 'converted text\n')
  git('add', '.')
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'))
  return { project, signal, file, write, git }
}

mac('prioritizes dirty disk bytes, preserves the index and validates a clean preimage after an edit', async () => {
  const { project, signal, file, write, git } = await setup()
  write('both', 'staged')
  write('staged', 'only staged')
  git('add', 'both', 'staged')
  write('both', 'dirty working tree')
  unlinkSync(file('deleted'))
  write('价格说明-é.md', 'notes')
  write('binary', 'binary\x00bytes')
  write('auth.json', 'restricted')
  symlinkSync(file('clean name'), file('alias'))
  const index = readFileSync(file('.git/index'))
  const baseline = await turnBaseline(project, signal)
  expect(baseline?.get('both')?.text).toBe('dirty working tree')
  expect(baseline?.get('staged')?.text).toBe('only staged')
  expect(baseline?.get('deleted')).toBeNull()
  expect(baseline?.get('价格说明-é.md')?.text).toBe('notes')
  expect(baseline?.size).toBe(4)
  write('clean name', 'agent output')
  expect(await cleanBaseline(project, 'clean name', signal, baseline)).toBe('original\n')
  expect(await cleanBaseline(project, 'both', signal, baseline)).toBeUndefined()
  expect(readFileSync(file('.git/index'))).toEqual(index)
  git('add', 'clean name')
  expect(await cleanBaseline(project, 'clean name', signal, baseline)).toBeUndefined()
})

mac('excludes flagged, converted, sensitive and omitted dirty paths from any clean fallback', async () => {
  const { project, signal, write, git } = await setup()
  git('update-index', '--assume-unchanged', 'assumed')
  git('update-index', '--skip-worktree', 'skipped')
  write('both', 'x'.repeat(300 * 1024))
  write('staged', 'prioritize tracked')
  for (let i = 0; i < 80; i++) write('new-' + i, 'untracked')
  const baseline = await turnBaseline(project, signal)
  expect(baseline?.size).toBe(64)
  expect(baseline?.get('staged')?.text).toBe('prioritize tracked')
  expect(baseline?.has('both')).toBe(false)
  write('new-9', 'rewritten untracked')
  expect(baseline?.has('new-9')).toBe(false)
  expect(await commandBaseline(project, 'new-9', signal, baseline)).toBeUndefined()
  expect(await commandBaseline(project, 'both', signal, baseline)).toBeUndefined()
  for (const path of ['.env', 'skipped', 'assumed', 'both', 'converted', '../clean name', 'unknown']) {
    expect(await cleanBaseline(project, path, signal, baseline)).toBeUndefined()
  }
  expect(await cleanBaseline(project, 'clean name', signal, new Map(baseline))).toBeUndefined()
  expect(turnBaseline(project, AbortSignal.abort())).toBeUndefined()
  const controller = new AbortController()
  const cancelled = turnBaseline(project, controller.signal)
  controller.abort()
  expect(await cleanBaseline(project, 'clean name', signal, await cancelled)).toBeUndefined()
})

mac('recovers only turn-start working bytes for commands, including formerly dirty and removed files', async () => {
  const { project, signal, file, write, git } = await setup()
  write('both', 'staged')
  git('add', 'both')
  write('both', 'my unfinished edit')
  write('staged', 'pending working edit')
  write('draft.txt', 'new in my working tree')
  const index = readFileSync(file('.git/index'))
  const baseline = await turnBaseline(project, signal)
  write('clean name', 'script output')
  write('both', 'finished')
  write('staged', 'original\n')
  unlinkSync(file('deleted'))
  unlinkSync(file('draft.txt'))
  write('新增 文档.md', 'created')

  const candidates = await commandCandidates(project, signal, baseline)
  expect(candidates.sort()).toEqual(['both', 'clean name', 'deleted', 'draft.txt', 'staged', '新增 文档.md'])
  const before = (path: string) => commandBaseline(project, path, signal, baseline)
  expect((await before('both'))?.text).toBe('my unfinished edit')
  expect((await before('staged'))?.text).toBe('pending working edit')
  expect((await before('draft.txt'))?.text).toBe('new in my working tree')
  expect(await before('clean name')).toMatchObject({ mode: 0o644, version: 'index', text: 'original\n' })
  expect((await before('deleted'))?.text).toBe('original\n')
  expect(await before('新增 文档.md')).toBeNull()
  expect(readFileSync(file('.git/index'))).toEqual(index)
  git('add', 'both')
  expect(await commandCandidates(project, signal, baseline)).toEqual([])
  expect(await before('both')).toBeUndefined()
  expect(await before('clean name')).toBeUndefined()
  expect(await before('新增 文档.md')).toBeUndefined()
})

mac('does not infer command preimages from ignored, unsafe or unverified entries', async () => {
  const { project, signal, file, write, git } = await setup()
  git('update-index', '--assume-unchanged', 'assumed')
  git('update-index', '--skip-worktree', 'skipped')
  write('.gitignore', 'ignored\noriginally-ignored\n')
  write('originally-ignored', 'pre-existing')
  write('binary', 'binary\x00bytes')
  symlinkSync(file('clean name'), file('alias'))
  git('add', 'alias', 'binary')
  git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'links'))
  const baseline = await turnBaseline(project, signal)
  unlinkSync(file('alias'))
  unlinkSync(file('binary'))
  write('ignored', 'script')
  write('auth.json', 'sensitive')
  write('.gitignore', 'ignored\n')
  write('originally-ignored', 'edited')
  symlinkSync(file('clean name'), file('link'))
  const candidates = await commandCandidates(project, signal, baseline)
  expect(candidates).not.toContain('ignored')
  expect(candidates).not.toContain('auth.json')
  for (const path of ['alias', 'binary', 'ignored', 'originally-ignored', 'link', 'auth.json', '.env', '../both',
    'skipped', 'assumed', 'converted', 'never-existed']) {
    expect(await commandBaseline(project, path, signal, baseline), path).toBeUndefined()
  }
  expect(await commandBaseline(project, 'clean name', AbortSignal.abort(), baseline)).toBeUndefined()
  expect(await commandCandidates(project, AbortSignal.abort(), baseline)).toEqual([])
  expect(await commandCandidates(project, signal, new Map(baseline))).toEqual([])
  expect(await commandBaseline(project, 'both', signal, new Map(baseline))).toBeUndefined()
})

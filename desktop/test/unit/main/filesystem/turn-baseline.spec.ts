import { execFileSync } from 'node:child_process'
import {
  existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { cleanBaseline, turnBaseline } from '../../../../src/main/filesystem/turn-baseline'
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

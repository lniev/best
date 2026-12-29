import { mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { catalogInputStamp } from '../../../../../src/main/agent/inventory/catalog-inputs'

vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return { ...fs, openSync: vi.fn(fs.openSync) }
})

let home: string
beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), 'best-catalog-inputs-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it.each([
  ['codex', '.codex', 'config.toml', 'auth.json'],
  ['claude', '.claude', 'settings.json', '.credentials.json'],
  ['kimi', '.kimi-code', 'config.toml', 'credentials/kimi-code.json'],
] as const)('observes %s account replacements without reacting to session and cache writes', (id, dir, file, auth) => {
  const stamp = () => catalogInputStamp(id, {}, home)
  const absent = stamp()
  const root = join(home, dir)
  mkdirSync(join(root, 'credentials'), { recursive: true })
  const settings = join(root, file)
  writeFileSync(settings, 'provider-A')
  const original = stamp()
  expect(original).toMatch(/^[a-f0-9]{64}$/)
  expect(original).not.toBe(absent)
  writeFileSync(join(root, 'session.jsonl'), 'unrelated')
  writeFileSync(join(root, 'models_cache.json'), 'unrelated')
  writeFileSync(join(root, 'next'), 'provider-A')
  renameSync(join(root, 'next'), settings)
  expect(stamp()).toBe(original)
  writeFileSync(settings, 'provider-B')
  const changed = stamp()
  expect(changed).not.toBe(original)
  writeFileSync(join(root, auth), 'fixture-A')
  const signedIn = stamp()
  expect(signedIn).not.toBe(changed)
  writeFileSync(join(root, 'next'), 'fixture-B')
  renameSync(join(root, 'next'), join(root, auth))
  expect(stamp()).not.toBe(signedIn)
  rmSync(join(root, auth))
  expect(stamp()).toBe(changed)
  renameSync(root, root + '-moved')
  expect(stamp()).toBe(absent)
})

it('includes only effective provider inputs and uses the configured home without leaking it', () => {
  const env = { OPENAI_API_KEY: 'fixture-value', CODEX_HOME: join(home, 'override') }
  const stamp = () => catalogInputStamp('codex', env, home)
  mkdirSync(env.CODEX_HOME)
  const before = stamp()
  expect(before).toMatch(/^[a-f0-9]{64}$/)
  expect(catalogInputStamp('codex', { ...env, ANTHROPIC_API_KEY: 'other', TMPDIR: '/tmp' }, home)).toBe(before)
  expect(catalogInputStamp('codex', { ...env, OPENAI_API_KEY: 'different' }, home)).not.toBe(before)
  writeFileSync(join(env.CODEX_HOME, 'config.toml'), 'settings')
  expect(stamp()).not.toBe(before)
})

it('recognizes Kimi provider credential slots and tolerates oversized or inaccessible config paths', () => {
  const root = join(home, '.kimi-code')
  const stamp = () => catalogInputStamp('kimi', {}, home)
  mkdirSync(join(root, 'credentials'), { recursive: true })
  const config = join(root, 'config.toml')
  writeFileSync(config, '')
  truncateSync(config, 20 * 1024 * 1024)
  vi.mocked(openSync).mockClear()
  const original = stamp()
  writeFileSync(join(root, 'credentials', 'kimi-code-env-0123456789abcdef.json'), 'fixture')
  expect(stamp()).not.toBe(original)
  expect(catalogInputStamp('kimi', { KIMI_CODE_HOME: home + '/\0bad' }, home)).toMatch(/^[a-f0-9]{64}$/)
  expect(openSync).not.toHaveBeenCalled()
})

it('memoizes successful config reads only, and never opens the credentials file', () => {
  const root = join(home, '.codex')
  mkdirSync(root)
  const config = join(root, 'config.toml')
  writeFileSync(config, 'fixture')
  writeFileSync(join(root, 'auth.json'), 'fixture')
  const stamp = () => catalogInputStamp('codex', {}, home)
  const opened = vi.mocked(openSync).mockClear()
  opened.mockImplementationOnce(() => { throw new Error('access denied') })
  const denied = stamp()
  const allowed = stamp()
  expect(allowed).not.toBe(denied)
  expect(stamp()).toBe(allowed)
  expect(opened.mock.calls.map(([file]) => file)).toEqual([config, config])
  writeFileSync(config, 'different fixture')
  expect(stamp()).not.toBe(allowed)
  expect(opened).toHaveBeenCalledTimes(3)
})

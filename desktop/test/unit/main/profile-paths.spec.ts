import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { configureProfilePaths } from '../../../src/main/profile-paths'

function profile(root: string, custom = false) {
  return {
    commandLine: { hasSwitch: (name: string) => name === 'user-data-dir' && custom },
    getPath: vi.fn(() => root),
    setPath: vi.fn(),
  }
}

it('keeps explicit profile overrides isolated from the default user directory', () => {
  const app = profile('unused', true)
  configureProfilePaths(app)
  expect(app.getPath).not.toHaveBeenCalled()
  expect(app.setPath).not.toHaveBeenCalled()
})

it('creates a private directory and reuses the original path without moving the data', () => {
  const root = mkdtempSync(join(tmpdir(), 'everon-profile-'))
  const directory = join(root, 'Best')
  try {
    configureProfilePaths(profile(root))
    if (process.platform !== 'win32') expect(statSync(directory).mode & 0o777).toBe(0o700)
    writeFileSync(join(directory, 'marker'), 'unchanged')
    const next = profile(root)
    configureProfilePaths(next)
    expect(next.setPath.mock.calls).toEqual([['userData', directory], ['sessionData', directory]])
    expect(readFileSync(join(directory, 'marker'), 'utf8')).toBe('unchanged')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('rejects symlinked or shared writable directories without changing permissions', () => {
  const root = mkdtempSync(join(tmpdir(), 'everon-profile-'))
  const directory = join(root, 'Best')
  const app = profile(root)
  try {
    symlinkSync(root, directory)
    expect(() => configureProfilePaths(app)).toThrow()
    rmSync(directory)
    mkdirSync(directory)
    chmodSync(directory, 0o770)
    expect(() => configureProfilePaths(app)).toThrow()
    expect(statSync(directory).mode & 0o777).toBe(0o770)
    expect(app.setPath).not.toHaveBeenCalled()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

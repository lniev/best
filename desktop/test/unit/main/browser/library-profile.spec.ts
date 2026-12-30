import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => state.root },
  BrowserWindow: {},
  dialog: {},
  shell: {},
}))

import { createBrowserProfile } from '../../../../src/main/browser/profile'

const openLibrary = () => createBrowserProfile(
  { api: 'http://127.0.0.1:4310', userId: 42 },
  'http://127.0.0.1:5173',
)

it('reopens each tab only in its saved browser profile, including legacy default entries', () => {
  state.root = realpathSync(mkdtempSync(join(tmpdir(), 'best-library-restore-')))
  try {
    const original = openLibrary()
    original.record('legacy-tab', 'https://example.test/legacy', 'Legacy')
    original.record('work-tab', 'https://example.test/work?token=private', 'Work', 'work')
    original.dispose()

    const restored = openLibrary()
    expect(restored.restoredProfileId('legacy-tab')).toBe('default')
    expect(restored.restored('legacy-tab')).toBe('https://example.test/legacy')
    expect(restored.restored('legacy-tab', 'work')).toBeUndefined()
    expect(restored.restoredProfileId('work-tab')).toBe('work')
    expect(restored.restored('work-tab')).toBeUndefined()
    expect(restored.restored('work-tab', 'personal')).toBeUndefined()
    expect(restored.restored('work-tab', 'work')).toBe('https://example.test/work')
    expect(restored.restoredProfileId('new-tab')).toBeUndefined()
    restored.dispose()
  } finally {
    rmSync(state.root, { recursive: true, force: true })
  }
})

it('durably removes only the deleted profile’s tab restores before returning', () => {
  state.root = realpathSync(mkdtempSync(join(tmpdir(), 'best-library-removed-')))
  try {
    const original = openLibrary()
    original.record('first', 'https://example.test/first', 'First', 'work')
    original.record('second', 'https://example.test/second', 'Second', 'work')
    original.record('other', 'https://example.test/third', 'Third', 'personal')
    original.forgetProfile('work')
    const restored = openLibrary()
    expect(restored.restoredProfileId('first')).toBeUndefined()
    expect(restored.restored('second', 'work')).toBeUndefined()
    expect(restored.restored('other', 'personal')).toBe('https://example.test/third')
    original.dispose()
    restored.dispose()
  } finally {
    rmSync(state.root, { recursive: true, force: true })
  }
})

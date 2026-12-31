import { randomUUID } from 'node:crypto'
import {
  chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { HistoryBusyError } from '../../../../src/main/agent/errors'
import { openProfilePersistence, upgradeProjectIndex, type Persistence, type StoredState } from '../../../../src/main/storage/persistence'
import { openDeviceProfile, openSessionProfile } from '../../../../src/main/storage/private-profile'
import { openSessionDatabase } from '../../../../src/main/storage/session-database'
import { projectTaskMessages } from '../../../../src/shared/task-parts'

const local = it.runIf(typeof process.getuid === 'function')
const roots = new Set<string>()
const stores = new Set<Persistence>()
afterEach(() => {
  for (const store of stores) store.close()
  stores.clear()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-database-'))
  roots.add(root)
  const home = join(root, '.everon')
  function open(directory = home) {
    const session = openSessionDatabase(root, directory)
    stores.add(session.store)
    return session
  }
  return { root, home, open, key: join(home, 'history.key'), path: join(home, 'history.sqlite') }
}

const bytes = (text: string) => new TextEncoder().encode(text)

function legacy() {
  const target = fixture()
  const files = openDeviceProfile(target.root)
  const source = openProfilePersistence(files)
  stores.add(source)
  const projectId = randomUUID()
  const conversationId = randomUUID()
  const profileId = randomUUID()
  const taskId = randomUUID()
  const imageId = randomUUID()
  const state: StoredState = {
    ...source.load(),
    activeProjectId: projectId,
    activeConversationId: conversationId,
    projects: [{
      id: projectId, root: '/private/tmp/meeting', kind: 'folder', identity: '1:2:-3',
      name: 'meeting', favorite: true, lastOpenedAt: 1,
    }],
    tasks: [{
      id: taskId, conversationId, projectId, agentId: 'codex', modelId: 'default',
      prompt: 'confidential question', createdAt: 1, status: 'completed', events: [], changes: [],
    }],
    handles: [{ conversationId, agentId: 'codex', nativeId: 'private thread', program: 'f'.repeat(64) }],
    migratedProfiles: [profileId],
    pendingImports: [{ profileId, projects: [projectId], tasks: [taskId], branches: [] }],
  }
  source.save(state)
  const task = state.tasks[0]
  source.saveExecutionImage!(taskId, imageId, bytes('private original'), bytes('private thumbnail'))
  task.events = [
    { seq: 1, kind: 'answer', text: '\uE200visualize\uE202{"path":"chart.html"}\uE201' },
    { seq: 2, kind: 'progress', text: '已生成图片', executionImageIds: [imageId] },
  ]
  task.partsVersion = 1
  task.partMessages = projectTaskMessages(task)
  const html = '<h1>private preview</h1>'
  source.save(state, [{ taskId, index: 0, html }])
  // A read-only migration may not prune orphaned rows in the rollback copy.
  source.saveExecutionImage!(taskId, randomUUID(), bytes('staged'), bytes('orphan'))
  source.close()
  return { ...target, previous: files.path, state, taskId, imageId, html }
}

local('upgrades a pending device index once and retains the workspace through the final handover', () => {
  const { root, home, open, state, taskId, html, imageId } = legacy()
  const live = openProfilePersistence(openDeviceProfile(root))
  stores.add(live)
  const staged = openProfilePersistence(openSessionProfile(home), false, {
    ...live, load: () => ({ ...state, stagedDeviceCopy: true }),
  })
  staged.close()
  const files = openSessionProfile(home)
  try {
    expect(upgradeProjectIndex(files)).toBe(true)
    expect(upgradeProjectIndex(files)).toBe(false)
  } finally {
    files.release()
  }
  const migrated = openProfilePersistence(openSessionProfile(home), true)
  const pending = migrated.load()
  expect(pending.stagedDeviceCopy).toBe(true)
  expect(pending.workspaces?.[0].folderIds).toEqual([state.projects[0].id])
  migrated.close()
  live.close()
  const { store } = open()
  expect(store.load()).toEqual({ ...state, workspaces: pending.workspaces })
  expect(store.readPreview!(taskId, 0)).toBe(html)
  expect(store.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('private original'))
})

local('finishes a live copy once under lock, covering late edits, assets and deletions', () => {
  const { root, home, open, state, html, imageId, taskId } = legacy()
  const live = openProfilePersistence(openDeviceProfile(root))
  stores.add(live)
  const stale = { ...state.tasks[0], id: randomUUID(), events: [], partMessages: undefined }
  const staged = openProfilePersistence(openSessionProfile(home), false, {
    ...live, load: () => ({ ...state, stagedDeviceCopy: true, tasks: [...state.tasks, stale] }),
  })
  stores.add(staged)
  expect(() => staged.save(state)).toThrow()
  staged.close()
  const before = readFileSync(join(home, 'history.sqlite'))
  expect(() => open()).toThrow(HistoryBusyError)
  expect(readFileSync(join(home, 'history.sqlite'))).toEqual(before)
  state.projects[0].alias = 'latest edits'
  state.tasks.push({ ...stale, id: randomUUID(), prompt: 'after snapshot' })
  live.save(state)
  live.close()
  const finalized = open().store
  expect(finalized.load()).toEqual(state)
  expect(finalized.readPreview!(taskId, 0)).toBe(html)
  expect(finalized.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('private original'))
  finalized.save({ device: state.device, projects: [], tasks: [], handles: [] })
  finalized.close()
  expect(open().store.load().tasks).toEqual([])
})

local('re-encrypts the device identity, migration state, history and assets without modifying the original', () => {
  const { previous, state, taskId, imageId, html, open, home, path, key } = legacy()
  const before = readFileSync(previous)
  const oldKey = readFileSync(join(dirname(previous), 'history.key'))
  const { store, files } = open()
  expect(files.fresh).toBe(true)
  expect(files.path).toBe(path)
  expect(files.key.equals(oldKey)).toBe(false)
  expect(store.load()).toEqual(state)
  expect(() => open()).toThrow(HistoryBusyError)
  store.close()
  expect(files.key).toEqual(Buffer.alloc(32))
  expect(readFileSync(previous)).toEqual(before)
  expect(lstatSync(home).mode & 0o777).toBe(0o700)
  for (const file of [path, key, join(home, '.history-initialized')])
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
  const data = readFileSync(path)
  for (const secret of [state.device.deviceSecret, state.tasks[0].prompt, html, 'private original', 'private thumbnail'])
    expect(data.includes(secret)).toBe(false)
  const restored = openProfilePersistence(openSessionProfile(home), true)
  stores.add(restored)
  expect(restored.load()).toEqual(state)
  expect(restored.readPreview!(taskId, 0)).toBe(html)
  expect(restored.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('private original'))
  expect(restored.readExecutionImage!(taskId, imageId, 'thumbnail')).toEqual(bytes('private thumbnail'))
})

local('leaves existing session files alone and does not create a device profile on first use', () => {
  const { home, open, root } = fixture()
  mkdirSync(home, { mode: 0o700 })
  for (const name of ['sessions', 'archived_sessions']) mkdirSync(join(home, name), { mode: 0o700 })
  const index = join(home, 'session_index.jsonl')
  writeFileSync(index, 'existing index', { mode: 0o600 })
  const first = open()
  const state = first.store.load()
  expect(state.tasks).toEqual([])
  first.store.close()
  expect(open().store.load()).toEqual(state)
  expect(readFileSync(index, 'utf8')).toBe('existing index')
  expect(readdirSync(root)).toEqual(['.everon'])
})

local('never resurrects deleted history from the old device or resets a missing initialized pair', () => {
  const { open, key, path, state, previous } = legacy()
  const current = open()
  const cleared = { device: state.device, projects: [], tasks: [], handles: [] }
  current.store.save(cleared)
  current.store.close()
  // Even an unusable backup must no longer be consulted.
  chmodSync(previous, 0o644)
  const restored = open()
  expect(restored.store.load()).toEqual(cleared)
  restored.store.close()
  chmodSync(previous, 0o600)
  unlinkSync(key)
  expect(() => open()).toThrow()
  unlinkSync(path)
  expect(() => open()).toThrow()
})

local('rejects a busy source and never replaces an unreadable destination', () => {
  const { open, root, home, path, state } = legacy()
  const previous = openProfilePersistence(openDeviceProfile(root))
  stores.add(previous)
  expect(() => open()).toThrow(HistoryBusyError)
  expect(readdirSync(home)).toEqual([])
  previous.close()
  const migrated = open()
  expect(migrated.store.load()).toEqual(state)
  migrated.store.close()
  const damaged = Buffer.from('damaged test database')
  writeFileSync(path, damaged)
  expect(() => open()).toThrow()
  expect(readFileSync(path)).toEqual(damaged)
})

local('rolls back an unreadable asset without a committed empty history and supports retry after repair', () => {
  const { previous, home, open, state } = legacy()
  const original = readFileSync(previous)
  const db = new DatabaseSync(previous)
  try {
    db.exec("UPDATE records SET body=zeroblob(8) WHERE id GLOB 'im:*:o'")
  } finally {
    db.close()
  }
  const corrupt = readFileSync(previous)
  expect(() => open()).toThrow()
  expect(readFileSync(previous)).toEqual(corrupt)
  expect(readdirSync(home)).toEqual([])
  writeFileSync(previous, original)
  expect(open().store.load()).toEqual(state)
})

local('rejects public, symlinked and aliased session directories before creating history', () => {
  const { root, home, open } = fixture()
  mkdirSync(home, { mode: 0o700 })
  chmodSync(home, 0o755)
  expect(() => open()).toThrow()
  chmodSync(home, 0o700)
  const alias = join(root, 'alias')
  symlinkSync(home, alias)
  expect(() => open(alias)).toThrow()
  expect(() => open(join(alias, 'nested'))).toThrow()
  expect(readdirSync(home)).toEqual([])
})

local('binds history to the exact home and refuses aliased files instead of reimporting the old device', () => {
  const { root, home, open, key, path } = legacy()
  open().store.close()
  const copy = join(root, 'copy')
  cpSync(home, copy, { recursive: true })
  expect(() => open(copy)).toThrow()
  const link = join(root, 'linked-secret')
  linkSync(key, link)
  expect(() => open()).toThrow()
  unlinkSync(link)
  const moved = join(root, 'moved-database')
  renameSync(path, moved)
  symlinkSync(moved, path)
  expect(() => open()).toThrow()
})

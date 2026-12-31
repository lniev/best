import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { HistoryBusyError } from '../../../../src/main/agent/errors'
import { sqliteBusy } from '../../../../src/main/storage/sqlite'
import { TaskJournal } from '../../../../src/main/storage/task-journal'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import { projectTaskMessages } from '../../../../src/shared/task-parts'
import { LOCAL_PROFILE_SCOPE, openPrivateProfile } from '../../../../src/main/storage/private-profile'
import type { HostAdapter } from '../../../../src/main/agent/registry'
import {
  openPersistence,
  openProfilePersistence,
  type Persistence,
  type StoredKnowledge,
  type StoredState,
} from '../../../../src/main/storage/persistence'

const local = it.runIf(typeof process.getuid === 'function')
const roots = new Set<string>()
const stores = new Set<Persistence>()
afterEach(() => {
  for (const store of stores) store.close()
  stores.clear()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
})

function profile() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-history-'))
  roots.add(root)
  const open = (userId = 1, api = 'https://api.example.test') => {
    const store = openPersistence(root, api, userId)
    stores.add(store)
    return store
  }
  const store = open()
  const dir = join(root, readdirSync(root)[0])
  return { root, open, store, dir, path: join(dir, 'history.sqlite'), key: join(dir, 'history.key') }
}

function sample(base: StoredState) {
  const projectId = randomUUID()
  const conversationId = randomUUID()
  const info: StoredState = {
    ...base,
    activeProjectId: projectId,
    activeConversationId: conversationId,
    projects: [
      {
        id: projectId,
        root: '/private/tmp/meeting',
        kind: 'folder',
        identity: '1:2:-3',
        alias: '周报',
        name: 'meeting',
        favorite: true,
        lastOpenedAt: 1,
      },
    ],
    tasks: [
      {
        id: randomUUID(),
        conversationId,
        projectId,
        agentId: 'codex',
        modelId: 'default',
        prompt: 'private question',
        createdAt: 1,
        status: 'completed',
        events: [{ seq: 1, kind: 'answer', text: 'private answer' }],
        changes: [
          { id: randomUUID(), path: 'notes.md', diff: 'private patch', undone: false, canUndo: false },
        ],
      },
    ],
    handles: [{ conversationId, agentId: 'codex', nativeId: 'private thread', program: 'f'.repeat(64) }],
  }
  return info
}

function rows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return new Map(
      db
        .prepare('SELECT id,body FROM records')
        .all()
        .map((row) => [String(row.id), Buffer.from(row.body as Uint8Array).toString('base64')]),
    )
  } finally {
    db.close()
  }
}

local('seals local history, preserves device identity and only rewrites changed rows plus the index', () => {
  const { store, open, path, dir, key } = profile()
  const state = sample(store.load())
  store.close()
  const first = open()
  expect(first.load().device).toEqual(state.device)
  first.save(state)
  first.close()
  expect(lstatSync(dir).mode & 0o777).toBe(0o700)
  for (const file of [key, path]) expect(lstatSync(file).mode & 0o777).toBe(0o600)
  const raw = readFileSync(path)
  for (const word of [
    'private answer',
    'private thread',
    'private patch',
    'private question',
    state.device.deviceSecret,
  ]) {
    expect(raw.includes(word)).toBe(false)
  }
  const before = rows(path)
  expect(before.size).toBe(4)
  const second = open()
  expect(second.load()).toEqual(state)
  state.tasks[0].events[0].text = 'changed'
  second.save(state)
  second.close()
  const after = rows(path)
  expect([...before].filter(([id, content]) => after.get(id) !== content)).toHaveLength(2)
  const third = open()
  expect(third.load()).toEqual(state)
  third.save({ device: state.device, projects: [], tasks: [], handles: [] })
  third.close()
  expect(rows(path).size).toBe(1)
})

local('keeps concurrent tool outputs separate after saving and reopening older history', () => {
  const { store, open } = profile()
  const state = sample(store.load())
  const journal = new TaskJournal(state)
  const task = state.tasks[0]
  const first = { id: 'c1', action: 'command', state: 'running' } as const
  const second = { ...first, id: 'c2' }
  journal.append(task, 'output', 'left', first)
  journal.append(task, 'output', 'ri', second)
  journal.append(task, 'output', 'ght', second)
  store.save({ ...state, ...journal.persisted() })
  store.close()
  expect(open().load().tasks[0].events).toEqual([
    { seq: 1, kind: 'answer', text: 'private answer' },
    { seq: 2, kind: 'output', text: 'left', activity: first },
    { seq: 3, kind: 'output', text: 'right', activity: second },
  ])
})

local('keeps local history and grants separate from every authenticated account', () => {
  const { store, open } = profile()
  const guest = open(LOCAL_PROFILE_ID, LOCAL_PROFILE_SCOPE)
  const saved = sample(guest.load())
  guest.save(saved)
  guest.close()
  expect(open(LOCAL_PROFILE_ID, LOCAL_PROFILE_SCOPE).load()).toEqual(saved)
  expect(store.load().tasks).toEqual([])
  expect(store.load().projects).toEqual([])
  expect(store.load().device).not.toEqual(saved.device)
  expect(() => store.save(saved)).toThrow()
  expect(() => open(LOCAL_PROFILE_ID)).toThrow()
  expect(() => open(1, LOCAL_PROFILE_SCOPE)).toThrow()
})

local('isolates account, server and profile and rejects stale or cross-bound writes', () => {
  const { store, open, path, key } = profile()
  const state = sample(store.load())
  store.save(state)
  for (const other of [open(2), open(1, 'https://other.example.test'), profile().store]) {
    expect(other.load().tasks).toEqual([])
    expect(other.load().device).not.toEqual(state.device)
    expect(() => other.save(state)).toThrow()
  }
  const invalid = structuredClone(state)
  invalid.handles[0].agentId = 'claude'
  expect(() => store.save(invalid)).toThrow()
  invalid.handles = []
  invalid.tasks[0].changes[0].canUndo = true
  expect(() => store.save(invalid)).toThrow()
  expect(store.load()).toEqual(state)
  store.close()
  const other = profile()
  other.store.close()
  cpSync(path, other.path)
  cpSync(key, other.key)
  expect(() => other.open()).toThrow()
})

local('extends an existing v1 index without changing historical task or native handle rows', () => {
  const { store, open, path } = profile()
  const original = sample(store.load())
  store.save(original)
  store.close()
  const before = rows(path)
  const existing = open()
  const state = existing.load()
  expect(state.agentPreferences).toBeUndefined()
  state.agentPreferences = {
    defaultAgentId: 'codex',
    disabled: ['claude'],
    paths: { codex: '/private/local/codex' },
    models: { codex: 'preferred' },
  }
  existing.save(state)
  existing.close()
  const after = rows(path)
  expect([...before].filter(([id, bytes]) => after.get(id) !== bytes).map(([id]) => id)).toEqual(['index'])
  expect(readFileSync(path).includes('/private/local/codex')).toBe(false)
  const reopened = open()
  expect(reopened.load()).toEqual(state)
  state.agentPreferences.paths.codex = '../relative'
  expect(() => reopened.save(state)).toThrow()
  expect(reopened.load().agentPreferences?.paths.codex).toBe('/private/local/codex')
})

it('only classifies native SQLite BUSY and LOCKED codes, including their extended forms', () => {
  const sqlite = (errcode: number) => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode })
  for (const code of [5, 6, 261, 262, 517, 773]) expect(sqliteBusy(sqlite(code))).toBe(true)
  for (const code of [1, 8, 10, 11, 14, 26, -251, 5.5]) expect(sqliteBusy(sqlite(code))).toBe(false)
  expect(sqliteBusy(new Error('database is locked'))).toBe(false)
  expect(sqliteBusy(Object.assign(new Error(), { code: 'EACCES', errcode: 5 }))).toBe(false)
  expect(sqliteBusy({ code: 'ERR_SQLITE_ERROR', errcode: 5 })).toBe(false)
})

local('holds one writer across connections and refuses stale writes after close', () => {
  const { store, open, path } = profile()
  const state = store.load()
  expect(() => open()).toThrow(HistoryBusyError)
  const probe = [
    "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])",
    "try { db.exec('BEGIN IMMEDIATE');process.exitCode=1 } catch (e) { if(e.errcode!==5)throw e }",
    'db.close()',
  ].join('\n')
  execFileSync(process.execPath, ['-e', probe, path], { stdio: 'pipe', env: {} })
  store.close()
  const replacement = open()
  expect(() => store.save(state)).toThrow()
  expect(replacement.load()).toEqual(state)
})

local(
  'refuses a swapped key, unsafe permissions, missing rows and incompatible versions without resetting data',
  () => {
    const { open, store, path, key } = profile()
    store.save(sample(store.load()))
    chmodSync(key, 0o644)
    expect(() => store.load()).toThrow()
    store.close()
    expect(() => open()).toThrow()
    chmodSync(key, 0o600)
    renameSync(key, key + '.old')
    expect(() => open()).toThrow()
    symlinkSync(key + '.old', key)
    expect(() => open()).toThrow()
    rmSync(key)
    renameSync(key + '.old', key)
    const db = new DatabaseSync(path)
    db.exec('PRAGMA user_version=2')
    db.close()
    expect(() => open()).toThrow()
    const later = new DatabaseSync(path)
    expect(later.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
    later.exec("PRAGMA user_version=1; DELETE FROM records WHERE id!='index'")
    later.close()
    expect(() => open()).toThrow()
    expect(rows(path).size).toBe(1)
  },
)

local('preserves per-agent handles across restarts and revocation until removal', () => {
  const { store, open } = profile()
  const state = sample(store.load())
  state.handles = []
  state.tasks[0].events.push({ seq: 2, kind: 'progress', text: 'dispatch' })
  const journal = new TaskJournal(state)
  const mock = (id: 'codex' | 'kimi', executable = '/bin/' + id, fingerprint = 'fp'): HostAdapter =>
    ({ info: { id, available: true, resume: true }, executable, fingerprint }) as unknown as HostAdapter
  const codex = mock('codex')
  const kimi = mock('kimi')
  const { conversationId, projectId } = state.tasks[0]
  journal.bind(conversationId, 'codex-1', codex)
  const add = (agentId: 'codex' | 'kimi') => {
    const task = {
      ...state.tasks[0],
      id: randomUUID(),
      agentId,
      modelId: agentId === 'kimi' ? 'kimi-model' : 'default',
      status: 'completed' as const,
      changes: [],
      events: [{ seq: 1, kind: 'progress' as const, text: 'dispatched' }],
    }
    journal.tasks.set(task.id, task)
    return task
  }
  const kimiTask = add('kimi')
  journal.bind(conversationId, 'kimi-1', kimi)
  const codexTask = add('codex')
  expect(journal.resumeIssue(codexTask, codex)).toBeUndefined()
  expect(journal.resumeIssue(kimiTask, kimi)).toBeUndefined()
  expect(journal.resumeIssue(codexTask, mock('codex', '/bin/codex', 'fp2'))).toBeDefined()
  expect(journal.resumeIssue(codexTask, mock('codex', '/bin/other'))).toBeDefined()
  expect(journal.resumeIssue(kimiTask, mock('kimi', '/bin/kimi', 'fp2'))).toBeDefined()
  expect(journal.resumeIssue(kimiTask, mock('kimi', '/bin/other'))).toBeDefined()
  expect(journal.previousModel(codexTask)).toBe('default')
  expect(journal.previousOptions(codexTask)?.agentId).toBe('codex')
  store.save({ ...state, ...journal.persisted(), agentChoices: [{ conversationId, agentId: 'kimi' }] })
  store.close()
  const reopened = open()
  const loaded = reopened.load()
  expect(loaded.agentChoices).toEqual([{ conversationId, agentId: 'kimi' }])
  expect(loaded.handles.map((h) => `${h.agentId}:${h.nativeId}`)).toEqual(['codex:codex-1', 'kimi:kimi-1'])
  const next = new TaskJournal(loaded)
  next.revoke(projectId)
  expect(next.handle(conversationId, 'codex')).toBe('codex-1')
  expect(next.handle(conversationId, 'kimi')).toBe('kimi-1')
  expect(next.handle(conversationId)).toBeUndefined()
  next.remove(projectId, conversationId)
  expect(next.handle(conversationId, 'codex')).toBeUndefined()
  expect(next.handle(conversationId, 'kimi')).toBeUndefined()
})

local('rejects cross-project tasks, retired agents, duplicate handles and invalid agent choices', () => {
  const { store, open } = profile()
  const state = sample(store.load())
  const otherProjectId = randomUUID()
  const base = {
    ...state,
    activeProjectId: undefined,
    activeConversationId: undefined,
    projects: [...state.projects, { ...state.projects[0], id: otherProjectId, root: '/private/tmp/other' }],
  }
  const original = state.tasks[0]
  const { conversationId } = original
  const choice = { conversationId, agentId: 'kimi' as const }
  const reject = (patch: StoredState) => expect(() => store.save(patch)).toThrow()
  reject({ ...base, tasks: [...base.tasks, { ...original, id: randomUUID(), projectId: otherProjectId }] })
  reject({ ...base, tasks: [...base.tasks, { ...original, id: randomUUID(), agentId: 'best-local' }] })
  reject({ ...base, tasks: [{ ...original, agentId: 'best-local' }], handles: [], agentChoices: [choice] })
  reject({ ...base, handles: [...base.handles, ...base.handles] })
  reject({ ...base, agentChoices: [choice, choice] })
  reject({ ...base, agentChoices: [{ conversationId: randomUUID(), agentId: 'kimi' }] })
  store.save({ ...base, agentChoices: [choice] })
  expect(store.load().agentChoices).toEqual([choice])
  store.close()
  const reopened = open()
  // Kimi is chosen before running any Kimi turn in this Codex conversation, and survives restart.
  expect(reopened.load().agentChoices).toEqual([choice])
  expect(reopened.load().tasks.every((row) => row.agentId === 'codex' || row.agentId === 'best-local')).toBe(true)
})

function mediaRows(path: string) {
  return [...rows(path).keys()].filter((key) => key.startsWith('im:'))
}
function bytes(text: string) {
  return new TextEncoder().encode(text)
}

function migrationFixture() {
  const { store, path, root, open } = profile()
  const incoming = sample(store.load())
  const [task] = incoming.tasks
  store.save(incoming)
  const imageId = randomUUID()
  const uncached = randomUUID()
  store.saveExecutionImage!(task.id, imageId, bytes('private original'), bytes('private thumbnail'))
  task.events = [
    { seq: 1, kind: 'answer', text: '\uE200visualize\uE202{"path":"chart.html"}\uE201\uE200visualize\uE202{"path":"missing.html"}\uE201' },
    { seq: 2, kind: 'progress', text: '查看图像', executionImageIds: [imageId] },
    { seq: 3, kind: 'progress', text: '已生成图片', executionImageIds: [imageId, uncached] },
  ]
  task.partsVersion = 1
  task.partMessages = projectTaskMessages(task)
  const html = '<h1>private frozen preview</h1>'
  store.save(incoming, [{ taskId: task.id, index: 0, html }])
  // A read-only backup is never cleaned up as a live account would be.
  store.saveExecutionImage!(task.id, randomUUID(), bytes('staged'), bytes('orphan'))
  store.close()
  const source = () => {
    const backup = openProfilePersistence(openPrivateProfile(root, 'https://api.example.test', 1), true)
    stores.add(backup)
    return backup
  }
  const target = open(2)
  const prior = sample(target.load())
  target.save(prior)
  const imported = { ...task, projectId: prior.projects[0].id }
  const merged = {
    ...prior,
    tasks: [...prior.tasks, imported],
    handles: [...prior.handles, ...incoming.handles],
    migratedProfiles: [incoming.device.deviceId],
  }
  return { source, path, html, task, imageId, uncached, target, prior, merged, reopen: () => open(2) }
}

local('atomically re-encrypts only referenced assets across profiles and preserves the read-only source', () => {
  const { source, path, task, html, imageId, uncached, target, prior, merged, reopen } = migrationFixture()
  const old = readFileSync(path)
  const backup = source()
  const incoming = backup.load()
  expect(() => backup.save(incoming)).toThrow()
  expect(() => backup.saveExecutionImage!(task.id, randomUUID(), bytes('one'), bytes('two'))).toThrow()
  // An archived destination row with the same image ID still owns its own bytes.
  const existing = prior.tasks[0]
  target.saveExecutionImage!(existing.id, imageId, bytes('existing original'), bytes('existing thumbnail'))
  existing.events[0].executionImageIds = [imageId]
  prior.archives = [{ conversationId: existing.conversationId, archivedAt: 2 }]
  target.save(prior)
  Object.assign(merged, { archives: prior.archives })
  const assets = { source: backup, tasks: incoming.tasks }
  const destination = join(target.directory!, 'history.sqlite')
  target.save(merged, [], assets)
  backup.close()
  expect(readFileSync(path)).toEqual(old)
  expect(mediaRows(path)).toHaveLength(4)
  target.close()
  const first = rows(destination)
  const original = rows(path)
  expect(mediaRows(destination)).toHaveLength(4)
  expect([...first.keys()].filter(key => key.startsWith('pv:'))).toHaveLength(1)
  for (const [key, value] of first) {
    if (key.startsWith('im:') || key.startsWith('pv:')) expect(value).not.toBe(original.get(key))
  }
  const restored = reopen()
  expect(restored.load()).toEqual(merged)
  expect(restored.readPreview!(task.id, 0)).toBe(html)
  expect(restored.readPreview!(task.id, 1)).toBeUndefined()
  expect(restored.readExecutionImage!(task.id, imageId, 'original')).toEqual(bytes('private original'))
  expect(restored.readExecutionImage!(task.id, imageId, 'thumbnail')).toEqual(bytes('private thumbnail'))
  expect(restored.readExecutionImage!(task.id, uncached, 'original')).toBeUndefined()
  expect(restored.readExecutionImage!(existing.id, imageId, 'original')).toEqual(bytes('existing original'))
  // A retry with identical references needs no access to the old account.
  restored.save(merged, [], assets)
  restored.close()
  expect(rows(destination)).toEqual(first)
})

local('rolls back preview, images and marker together after a late import error, allowing a clean retry', () => {
  const { source, target, prior, merged, task, imageId, uncached, html } = migrationFixture()
  const backup = source()
  const broken: Persistence = {
    ...backup,
    readExecutionImage(...args) {
      if (args[1] === uncached) throw new Error('private error')
      return backup.readExecutionImage!(...args)
    },
  }
  expect(() => target.save(merged, [], { source: broken, tasks: [task] })).toThrow('本机历史存储不可用')
  expect(target.load()).toEqual(prior)
  expect(target.readPreview!(task.id, 0)).toBeUndefined()
  expect(target.readExecutionImage!(task.id, imageId, 'original')).toBeUndefined()
  target.save(merged, [], { source: backup, tasks: [task] })
  expect(target.load()).toEqual(merged)
  expect(target.readPreview!(task.id, 0)).toBe(html)
  expect(target.readExecutionImage!(task.id, imageId, 'original')).toEqual(bytes('private original'))
})

local.each([
  "UPDATE records SET body=zeroblob(8) WHERE id GLOB 'pv:*'",
  "UPDATE records SET body=zeroblob(length(body)) WHERE id GLOB 'im:*:o'",
  "DELETE FROM records WHERE id GLOB 'im:*:t'",
])('rejects malformed or partly missing stored assets during migration (%s)', (sql) => {
  const { source, target, prior, merged, task, path } = migrationFixture()
  const db = new DatabaseSync(path)
  try {
    db.exec(sql)
  } finally {
    db.close()
  }
  const backup = source()
  expect(() => target.save(merged, [], { source: backup, tasks: [task] })).toThrow()
  expect(target.load()).toEqual(prior)
})

local('does not accept a migration window that omits existing target tasks or exceeds the history limit', () => {
  const { source, target, prior, merged, task } = migrationFixture()
  const assets = { source: source(), tasks: [task] }
  const incomplete = { ...merged, handles: [], activeConversationId: undefined, tasks: merged.tasks.slice(1) }
  expect(() => target.save(incomplete, [], assets)).toThrow()
  const tasks = [...merged.tasks, ...Array.from({ length: 999 }, () => ({ ...prior.tasks[0], id: randomUUID() }))]
  expect(() => target.save({ ...merged, tasks }, [], assets)).toThrow()
  expect(target.load()).toEqual(prior)
})

local('encrypts execution images, reads both variants after restart and prunes them with their refs', () => {
  const { store, open, path } = profile()
  const state = sample(store.load())
  store.save(state)
  const taskId = state.tasks[0].id
  const imageId = randomUUID()
  store.saveExecutionImage!(taskId, imageId, bytes('secret-original-bytes'), bytes('secret-thumbnail-bytes'))
  expect(() =>
    store.saveExecutionImage!(taskId, imageId, bytes('duplicate-original'), bytes('duplicate-thumbnail')),
  ).toThrow()
  const raw = readFileSync(path)
  for (const word of ['secret-original-bytes', 'secret-thumbnail-bytes']) {
    expect(raw.includes(word)).toBe(false)
    expect(raw.includes(Buffer.from(word).toString('base64'))).toBe(false)
  }
  // 只读取已持久化引用：保存引用前既不可见也读不到。
  expect(store.readExecutionImage!(taskId, imageId, 'original')).toBeUndefined()
  state.tasks[0].events[0].executionImageIds = [imageId]
  store.save(state)
  expect(store.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('secret-original-bytes'))
  expect(store.readExecutionImage!(taskId, imageId, 'thumbnail')).toEqual(bytes('secret-thumbnail-bytes'))
  store.close()
  const before = rows(path)
  expect(mediaRows(path)).toHaveLength(2)
  const reopened = open()
  expect(reopened.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('secret-original-bytes'))
  expect(reopened.readExecutionImage!(taskId, imageId, 'thumbnail')).toEqual(bytes('secret-thumbnail-bytes'))
  const otherTask = { ...state.tasks[0], id: randomUUID() }
  reopened.save({ ...state, tasks: [...state.tasks, otherTask] })
  expect(reopened.readExecutionImage!(otherTask.id, imageId, 'original')).toBeUndefined()
  expect(reopened.readExecutionImage!(randomUUID(), imageId, 'thumbnail')).toBeUndefined()
  const edited = structuredClone(state)
  edited.tasks[0].events[0].text = 'text only edit'
  reopened.save(edited)
  reopened.close()
  const after = rows(path)
  for (const key of before.keys()) {
    if (key.startsWith('im:')) expect(after.get(key)).toBe(before.get(key))
  }
  expect(mediaRows(path)).toHaveLength(2)
  const retained = open()
  expect(retained.readExecutionImage!(taskId, imageId, 'original')).toEqual(bytes('secret-original-bytes'))
  delete edited.tasks[0].events[0].executionImageIds
  retained.save(edited)
  retained.close()
  expect(mediaRows(path)).toEqual([])
})

local('separates execution images by task and account', () => {
  const { store, open } = profile()
  const state = sample(store.load())
  store.save(state)
  const a = state.tasks[0]
  const b = { ...a, id: randomUUID() }
  b.events = [{ seq: 1, kind: 'answer', text: 'second' }]
  const imageA = randomUUID()
  const imageB = randomUUID()
  state.tasks = [a, b]
  store.save(state)
  store.saveExecutionImage!(a.id, imageA, bytes('own-original'), bytes('own-thumb'))
  store.saveExecutionImage!(b.id, imageB, bytes('other-original'), bytes('other-thumb'))
  a.events[0].executionImageIds = [imageA]
  b.events[0].executionImageIds = [imageB]
  store.save(state)
  store.close()
  const reopened = open()
  expect(reopened.readExecutionImage!(a.id, imageA, 'original')).toEqual(bytes('own-original'))
  expect(reopened.readExecutionImage!(b.id, imageB, 'thumbnail')).toEqual(bytes('other-thumb'))
  expect(reopened.readExecutionImage!(b.id, imageA, 'original')).toBeUndefined()
  expect(reopened.readExecutionImage!(a.id, imageB, 'thumbnail')).toBeUndefined()
  reopened.close()
  const account = open(2)
  expect(account.load().tasks).toEqual([])
  expect(account.readExecutionImage!(a.id, imageA, 'original')).toBeUndefined()
  account.close()
})

local('prunes an uncommitted execution image on restart without disturbing history', () => {
  const { store, open, path } = profile()
  const state = sample(store.load())
  store.save(state)
  const taskId = state.tasks[0].id
  const orphan = randomUUID()
  store.saveExecutionImage!(taskId, orphan, bytes('orphan-original'), bytes('orphan-thumb'))
  store.close()
  expect(mediaRows(path)).toHaveLength(2)
  const reopened = open()
  reopened.close()
  expect(mediaRows(path)).toEqual([])
  const reopenedAgain = open()
  expect(reopenedAgain.load()).toEqual(state)
  expect(reopenedAgain.readExecutionImage!(taskId, orphan, 'original')).toBeUndefined()
  reopenedAgain.close()
})

local('tampering with one image does not break other history', () => {
  const { store, open, path } = profile()
  const state = sample(store.load())
  store.save(state)
  const taskId = state.tasks[0].id
  const imageId = randomUUID()
  store.saveExecutionImage!(taskId, imageId, bytes('tamper-original'), bytes('tamper-thumbnail'))
  state.tasks[0].events[0].executionImageIds = [imageId]
  store.save(state)
  store.close()
  const db = new DatabaseSync(path)
  try {
    db.exec("UPDATE records SET body=zeroblob(length(body)) WHERE id GLOB 'im:*:o'")
  } finally {
    db.close()
  }
  const reopened = open()
  expect(reopened.readExecutionImage!(taskId, imageId, 'original')).toBeUndefined()
  expect(reopened.readExecutionImage!(taskId, imageId, 'thumbnail')).toEqual(bytes('tamper-thumbnail'))
  expect(reopened.load()).toEqual(state)
  reopened.close()
})

local('prunes orphan execution images immediately when their task is deleted', () => {
  const { store, path } = profile()
  const state = sample(store.load())
  store.save(state)
  const taskId = state.tasks[0].id
  const img = randomUUID()
  store.saveExecutionImage!(taskId, img, bytes('orphan-original'), bytes('orphan-thumb'))
  state.tasks[0].status = 'running'
  store.save(state)
  expect(store.readExecutionImage!(taskId, img, 'original')).toBeUndefined()
  store.save({ device: state.device, projects: [], tasks: [], handles: [] })
  store.close()
  expect(mediaRows(path)).toEqual([])
})

const review = {
  grade: 'hard' as const,
  due: 1700000360000,
  last_review: 1700000000000,
  stability: 1.3,
  difficulty: 8,
  elapsed_days: 0,
  scheduled_days: 0,
  learning_steps: 0,
  reps: 1,
  lapses: 0,
  state: 1 as const,
}
const kkey = (n: number) => n.toString(16).padStart(64, '0')

local('stores knowledge separately, preserves legacy upgrades and rewrites only its own row', () => {
  const { store, open, path } = profile()
  const legacy = sample(store.load())
  store.save(legacy)
  store.close()
  const base = rows(path)
  const old = open()
  expect(old.load().knowledge).toBeUndefined()
  const knowledge: StoredKnowledge[] = [
    { key: kkey(1), updatedAt: 1, known: false, review },
    { key: kkey(2), updatedAt: 2, known: false },
    { key: kkey(3), updatedAt: 3, known: true },
  ]
  const state = { ...legacy, knowledge }
  old.save(state)
  old.close()
  const sealed = rows(path)
  const knowledgeRows = [...sealed.keys()].filter((id) => !base.has(id))
  expect(sealed.size).toBe(base.size + 1)
  expect(knowledgeRows).toHaveLength(1)
  expect(readFileSync(path).includes(kkey(1))).toBe(false)
  const reopened = open()
  const loaded = reopened.load()
  expect(loaded.knowledge).toEqual(knowledge)
  const edited = structuredClone(loaded)
  edited.tasks[0].events[0].text = 'edited'
  reopened.save(edited)
  reopened.close()
  const afterTask = rows(path)
  expect(afterTask.get(knowledgeRows[0])).toBe(sealed.get(knowledgeRows[0]))
  const cleared = open()
  cleared.save({
    ...edited,
    projects: [],
    tasks: [],
    handles: [],
    activeProjectId: undefined,
    activeConversationId: undefined,
  })
  expect(cleared.load().knowledge).toEqual(knowledge)
  cleared.save({ device: state.device, projects: [], tasks: [], handles: [], knowledge: [] })
  cleared.close()
  const empty = open()
  expect(empty.load().knowledge).toBeUndefined()
  empty.close()
  expect([...rows(path).keys()]).toEqual(['index'])
})

local('isolates knowledge per account and rejects foreign state reuse', () => {
  const { store, open } = profile()
  const state = { ...sample(store.load()), knowledge: [{ key: kkey(1), updatedAt: 1, review }] }
  store.save(state)
  for (const other of [open(2), open(1, 'https://other.example.test')]) {
    expect(other.load().knowledge).toBeUndefined()
    expect(() => other.save(state)).toThrow()
  }
  expect(store.load().knowledge).toEqual(state.knowledge)
})

local('rejects invalid knowledge entries while keeping the previous state', () => {
  const { store } = profile()
  const base = { ...sample(store.load()), knowledge: [{ key: kkey(1), updatedAt: 1, review }] }
  store.save(base)
  const bad = (entry: unknown): StoredState => ({ ...base, knowledge: [entry as StoredKnowledge] })
  for (const entry of [
    { key: 'A'.repeat(64), updatedAt: 1, known: true },
    { key: kkey(2), updatedAt: 1 },
    { key: kkey(2), updatedAt: 1, known: true, text: 'raw' },
    { key: kkey(2), updatedAt: 1, known: true, viaSession: randomUUID() },
    { key: kkey(2), updatedAt: 1, known: true, path: '/private/tmp/meeting' },
    { key: kkey(2), updatedAt: 1, review: { ...review, step: 0 } },
    { key: kkey(2), updatedAt: 1, review: { ...review, grade: 'bad' } },
  ]) {
    expect(() => store.save(bad(entry))).toThrow()
  }
  expect(() => store.save({ ...base, knowledge: [...base.knowledge, ...base.knowledge] })).toThrow()
  expect(store.load().knowledge).toEqual(base.knowledge)
})

local('keeps large knowledge out of the index across restarts', () => {
  const { store, open, path } = profile()
  const knowledge = Array.from(
    { length: 6000 },
    (_, i): StoredKnowledge => ({ key: kkey(i + 1), updatedAt: i + 1, known: true }),
  )
  expect(Buffer.byteLength(JSON.stringify(knowledge))).toBeGreaterThan(512 * 1024)
  store.save({ ...store.load(), knowledge })
  store.close()
  const savedRows = rows(path)
  expect(savedRows.size).toBe(2)
  expect(Buffer.from(savedRows.get('index')!, 'base64').length).toBeLessThan(512 * 1024)
  const reopened = open()
  expect(reopened.load().knowledge).toHaveLength(6000)
  const oversized = Array.from(
    { length: 24001 },
    (_, i): StoredKnowledge => ({ key: kkey(i + 1), updatedAt: i + 1, known: true }),
  )
  expect(() => reopened.save({ ...reopened.load(), knowledge: oversized })).toThrow()
  reopened.close()
  const retained = open()
  expect(retained.load().knowledge).toHaveLength(6000)
})

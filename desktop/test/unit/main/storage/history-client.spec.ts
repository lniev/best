import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'vite'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { HistoryBusyError } from '../../../../src/main/agent/errors'
import { openHistoryClient } from '../../../../src/main/storage/history-client'
import { LOCAL_PROFILE_SCOPE, openDeviceProfile, openSessionProfile } from '../../../../src/main/storage/private-profile'
import { HISTORY_BUSY_MESSAGE, LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import { projectTaskMessages } from '../../../../src/shared/task-parts'
import { openPersistence, openProfilePersistence, type Persistence, type StoredState } from '../../../../src/main/storage/persistence'
import { importHistory } from '../../../../src/main/storage/device-projects'

const api = 'https://api.example.test'
let tempDir = ''
let workerPath = ''
const roots = new Set<string>()
const stores = new Set<Persistence>()

beforeAll(async () => {
  tempDir = mkdtempSync(join(realpathSync(tmpdir()), 'best-history-worker-'))
  await build({
    configFile: false,
    logLevel: 'silent',
    ssr: { noExternal: true },
    build: {
      ssr: resolve('src/main/storage/history-worker.ts'),
      outDir: tempDir,
      emptyOutDir: false,
      minify: false,
      rolldownOptions: { output: { format: 'cjs', entryFileNames: 'history-worker.cjs' } },
    },
  })
  workerPath = join(tempDir, 'history-worker.cjs')
}, 60_000)

afterAll(() => {
  for (const store of stores) store.close()
  stores.clear()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.clear()
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

function profile() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-history-client-'))
  roots.add(root)
  const open = () => {
    const store = openHistoryClient(root, api, 1, workerPath)
    stores.add(store)
    return store
  }
  const store = open()
  return { root, open, store }
}

function task(projectId: string, texts: string[]): StoredState['tasks'][number] {
  return {
    id: randomUUID(),
    conversationId: randomUUID(),
    projectId,
    agentId: 'codex',
    modelId: 'default',
    prompt: 'question',
    createdAt: 1,
    status: 'running',
    events: texts.map((text, i) => ({ seq: i + 1, kind: 'output', text })),
    changes: [{ id: randomUUID(), path: 'notes.md', diff: 'patch', undone: false, canUndo: false }],
  }
}

function seed(store: Persistence) {
  const projectId = randomUUID()
  const first = task(projectId, ['a'])
  const second = task(projectId, ['b'])
  const state: StoredState = {
    ...store.load(),
    projects: [
      {
        id: projectId,
        root: '/private/tmp/work',
        kind: 'folder',
        identity: '1:2:-3',
        name: 'work',
        favorite: false,
        lastOpenedAt: 1,
      },
    ],
    tasks: [first, second],
  }
  store.save(state)
  return { state, first, second }
}

describe.skipIf(typeof process.getuid !== 'function')('history client worker', () => {
  it('classifies a real external lock, leaves an existing account and new identities untouched, and retries', async () => {
    const { root, store, open } = profile()
    const directory = store.directory!
    store.close()
    const account = openPersistence(root, api, 1)
    stores.add(account)
    const { first } = seed(account)
    account.saveExecutionImage!(first.id, randomUUID(), Uint8Array.of(1), Uint8Array.of(2))
    account.close()
    const session = join(root, '.everon', 'history.sqlite')
    const previous = readFileSync(session)
    const privateDb = join(directory, 'history.sqlite')
    const before = readFileSync(privateDb)
    const previousFiles = readdirSync(root)
    const owner = spawn(process.execPath, ['-e', [
      "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1])",
      "db.exec('BEGIN EXCLUSIVE')",
      "process.stdout.write('ready')",
      "process.stdin.on('end', () => { db.exec('ROLLBACK'); db.close() }).resume()",
    ].join('\n'), session], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = once(owner, 'exit')
    try {
      const [ready] = await Promise.race([once(owner.stdout, 'data'), exited])
      expect(String(ready)).toBe('ready')
      expect(open).toThrow(HistoryBusyError)
      expect(() => openHistoryClient(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, workerPath))
        .toThrow(HISTORY_BUSY_MESSAGE)
      expect(readdirSync(root)).toEqual(previousFiles)
      expect(readFileSync(session)).toEqual(previous)
      expect(readFileSync(privateDb)).toEqual(before)
    } finally {
      owner.stdin.end()
      await exited
    }
    expect(open().load().device).toBeDefined()
  })

  it.each(['guest', 'device'])('keeps a locked %s migration source intact and creates no account or empty session', kind => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-locked-upgrade-'))
    roots.add(root)
    const source = kind === 'guest'
      ? openPersistence(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
      : openProfilePersistence(openDeviceProfile(root))
    stores.add(source)
    const { state } = seed(source)
    const db = join(source.directory!, 'history.sqlite')
    const before = readFileSync(db)
    const files = readdirSync(root)
    expect(() => openHistoryClient(root, api, 2, workerPath)).toThrow(HistoryBusyError)
    expect(() => openHistoryClient(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, workerPath)).toThrow(HistoryBusyError)
    expect(readFileSync(db)).toEqual(before)
    const after = readdirSync(root)
    expect(after.filter(name => name !== '.everon')).toEqual(files)
    if (after.includes('.everon')) expect(readdirSync(join(root, '.everon'))).toEqual([])
    source.close()
    const retry = openHistoryClient(root, api, 2, workerPath)
    stores.add(retry)
    expect(retry.load().tasks).toEqual(state.tasks)
  })

  it('does not treat unsafe permissions as a busy writer', () => {
    const { root, open, store } = profile()
    store.close()
    const key = join(root, '.everon', 'history.key')
    chmodSync(key, 0o644)
    expect(open).toThrow('本机历史存储不可用')
    chmodSync(key, 0o600)
    expect(open().load().tasks).toEqual([])
  })

  it('finishes an online copy once, importing late turns without restoring deleted ones', () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-live-upgrade-'))
    roots.add(root)
    const old = openPersistence(root, api, 1)
    const device = openProfilePersistence(openDeviceProfile(root))
    stores.add(old)
    stores.add(device)
    const { state, first, second } = seed(old)
    const copied = importHistory(device, old, state, true)
    device.save({ ...copied, tasks: [first] })
    const late = { ...task(first.projectId, ['latest']), conversationId: first.conversationId }
    old.save({ ...state, tasks: [first, second, late] })
    old.close()
    device.close()
    for (const id of [1, 2, 1]) {
      const client = openHistoryClient(root, api, id, workerPath)
      stores.add(client)
      expect(client.load().tasks).toEqual([first, late])
      client.close()
    }
  })

  it('shares native conversations and archives but not platform history, grants or cloud layout', () => {
    const { root, store, open } = profile()
    const { state, first, second } = seed(store)
    first.status = 'completed'
    second.agentId = 'best-local'
    second.status = 'completed'
    state.projects[0].rememberAccess = true
    state.agentChoices = [{ conversationId: first.conversationId, agentId: 'codex' }]
    state.archives = [first, second].map(row => ({ conversationId: row.conversationId, archivedAt: 2 }))
    state.handles = [{
      nativeId: randomUUID(), conversationId: first.conversationId, agentId: 'codex', program: 'c'.repeat(64),
    }]
    state.fullAccessPermissions = [{
      projectId: first.projectId, agentId: 'codex', program: 'c'.repeat(64), directory: 'd'.repeat(64),
    }]
    state.computerUseEnabled = true
    state.discoveredMcp = ['a'.repeat(64)]
    const cloud = randomUUID()
    state.layout = {
      tabs: [{ kind: 'cloud', conversationId: cloud }], side: 'hidden', width: 300, height: 200,
      cloudProjects: { [cloud]: first.projectId },
    }
    store.save(state)
    store.close()
    const other = openHistoryClient(root, api, 2, workerPath)
    stores.add(other)
    const shared = other.load()
    expect(shared.tasks).toEqual([first])
    expect(shared.handles).toEqual(state.handles)
    expect(shared.archives).toEqual([state.archives[0]])
    expect(shared.agentChoices).toEqual(state.agentChoices)
    expect(shared.projects[0].rememberAccess).toBe(false)
    for (const key of ['layout', 'computerUseEnabled', 'discoveredMcp', 'fullAccessPermissions'] as const)
      expect(shared[key]).toBeUndefined()
    other.save(shared)
    other.close()
    const original = open()
    expect(original.load()).toEqual(state)
    original.close()
    const privateStore = openPersistence(root, api, 1)
    stores.add(privateStore)
    expect(privateStore.load().tasks).toEqual([second])
  })

  it('imports local conversations on direct login without sharing access or provider settings', () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-project-upgrade-'))
    roots.add(root)
    const guest = openPersistence(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
    stores.add(guest)
    const { state } = seed(guest)
    const original = state.projects[0]
    original.alias = 'private project alias'
    original.rememberAccess = true
    original.automationGrants = [{ subscriptionId: randomUUID(), digest: '1'.repeat(64) }]
    original.pluginGrants = [{
      installationId: randomUUID(), revisionId: randomUUID(), version: 1,
      packageDigest: 'a'.repeat(64), name: 'private plugin', actions: ['files.write'],
    }]
    guest.save(state)
    guest.close()

    const first = openHistoryClient(root, api, 10, workerPath)
    stores.add(first)
    const signedIn = first.load()
    expect(signedIn.tasks).toEqual(state.tasks)
    expect(signedIn.handles).toEqual([])
    expect(signedIn.device).not.toEqual(state.device)
    expect(signedIn.projects).toEqual([{
      id: original.id, name: 'work', root: original.root, identity: original.identity, kind: 'folder',
      alias: original.alias, favorite: false, lastOpenedAt: 1, rememberAccess: false,
    }])
    first.save(signedIn)
    first.close()
    // Passively viewing the list must not duplicate entries in account history.
    const account = openPersistence(root, api, 10)
    stores.add(account)
    expect(account.load()).toMatchObject({ projects: [], tasks: [], handles: [] })
    account.close()
    const files = openSessionProfile(join(root, '.everon'))
    try {
      const raw = readFileSync(files.path)
      for (const word of [original.alias, original.root, state.device.deviceSecret, state.tasks[0].prompt])
        expect(raw.includes(word)).toBe(false)
    } finally {
      files.release()
    }
    const restored = openPersistence(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID)
    stores.add(restored)
    expect(restored.load()).toEqual(state)
  })

  it('merges matching directories without duplicating history, then honors device-wide removal', () => {
    const { root, store, open } = profile()
    const { state } = seed(store)
    store.close()
    const legacy = openPersistence(root, api, 2)
    stores.add(legacy)
    const other = seed(legacy).state
    legacy.close()
    const second = openHistoryClient(root, api, 2, workerPath)
    stores.add(second)
    const merged = second.load()
    expect(merged.device).toEqual(other.device)
    expect(merged.projects).toEqual([{ ...state.projects[0], rememberAccess: false }])
    expect(merged.tasks).toEqual([...state.tasks, ...other.tasks.map(task => ({
      ...task, projectId: state.projects[0].id,
    }))])
    second.close()
    const first = open()
    expect(first.load()).toEqual({ ...state, tasks: merged.tasks })
    first.save({ device: state.device, projects: [], tasks: [], handles: [] })
    first.close()
    const local = openHistoryClient(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, workerPath)
    stores.add(local)
    expect(local.load()).toMatchObject({ projects: [], tasks: [] })
    local.close()
    const reopened = openHistoryClient(root, api, 2, workerPath)
    stores.add(reopened)
    expect(reopened.load()).toMatchObject({ device: other.device, projects: [], tasks: [] })
  })

  it('keeps both original histories intact if the device database cannot be authenticated', () => {
    const { root, store, open } = profile()
    const { state } = seed(store)
    store.close()
    const files = openSessionProfile(join(root, '.everon'))
    try {
      const db = new DatabaseSync(files.path)
      try {
        db.exec("UPDATE records SET body=zeroblob(64) WHERE id='index'")
      } finally {
        db.close()
      }
    } finally {
      files.release()
    }
    const damaged = readFileSync(files.path)
    expect(() => open()).toThrow('本机历史存储不可用')
    expect(readFileSync(files.path)).toEqual(damaged)
    const account = openPersistence(root, api, 1)
    stores.add(account)
    expect(account.load().device).toEqual(state.device)
  })

  it('serializes identities on the same device database while keeping their private directories separate', () => {
    const { root, store, open } = profile()
    const local = () => {
      const current = openHistoryClient(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, workerPath)
      stores.add(current)
      return current
    }
    expect(local).toThrow(HistoryBusyError)
    store.close()
    const guest = local()
    const { state } = seed(guest)
    expect(guest.directory).not.toBe(store.directory)
    guest.close()
    const restored = local()
    expect(restored.load()).toEqual(state)
    restored.close()
    const other = open().load()
    expect(other.tasks).toEqual(state.tasks)
    expect(other.device).not.toEqual(state.device)
    expect(other.projects[0].rememberAccess).toBe(false)
  })

  it('commits immutable preview bytes in the worker and prunes them when their turn is removed', () => {
    const { open, store } = profile()
    const { state, first, second } = seed(store)
    first.status = 'completed'
    first.events = [{ seq: 1, kind: 'answer', text: '\uE200visualize\uE202{"path":"page.html"}\uE201' }]
    first.partsVersion = 1
    first.partMessages = projectTaskMessages(first)
    const preview = { taskId: first.id, index: 0, html: '<h1>frozen</h1>' }
    store.save(state, [preview])
    store.save(state, [{ ...preview, html: '<h1>overwrite</h1>' }])
    store.close()
    const restored = open()
    expect(restored.readPreview!(first.id, 0)).toBe(preview.html)
    expect(restored.readPreview!(second.id, 0)).toBeUndefined()
    expect(restored.readPreview!(first.id, 1)).toBeUndefined()
    restored.save({ ...state, tasks: [second] })
    expect(restored.readPreview!(first.id, 0)).toBeUndefined()
    restored.save(state)
    expect(restored.readPreview!(first.id, 0)).toBeUndefined()
    restored.close()
  })

  it('coalesces same-turn stream frames to the last snapshot without touching other tasks', () => {
    const { open, store } = profile()
    const { state, first, second } = seed(store)
    const agentChoices = [{ conversationId: first.conversationId, agentId: 'kimi' as const }]
    store.save({ ...state, agentChoices })
    const failures: number[] = []
    const onFailure = () => failures.push(1)
    const send = store.saveStreaming!.bind(store)
    for (let n = 2; n <= 8; n += 1) {
      first.events = [
        { seq: 1, kind: 'output', text: 'base' },
        { seq: 2, kind: 'output', text: `frame-${n}` },
      ]
      first.changes = [{ ...first.changes[0], canUndo: true }]
      send([first], onFailure)
    }
    const last = structuredClone(first)
    first.events = [...first.events, { seq: 3, kind: 'output', text: 'uncommitted' }]
    first.status = 'failed'
    store.close()
    expect(failures).toEqual([])
    const reopened = open()
    const loaded = reopened.load()
    expect(loaded.agentChoices).toEqual(agentChoices)
    expect(loaded.tasks[1]).toEqual(second)
    expect(loaded.tasks[0]).toEqual({ ...last, changes: [{ ...last.changes[0], canUndo: false }] })
    reopened.close()
  })

  it('lets a synchronous terminal save win over a pending stream checkpoint', () => {
    const { open, store } = profile()
    const { state, first } = seed(store)
    const failures: number[] = []
    const send = store.saveStreaming!.bind(store)
    first.events = [
      { seq: 1, kind: 'output', text: 'base' },
      { seq: 2, kind: 'output', text: 'stale' },
    ]
    send([first], () => failures.push(1))
    first.events = [...first.events, { seq: 3, kind: 'output', text: 'pending' }]
    send([first], () => failures.push(1))
    const terminal: StoredState = {
      ...state,
      tasks: state.tasks.map((item) =>
        item.id === first.id
          ? {
              ...item,
              status: 'completed',
              events: [
                { seq: 1, kind: 'output', text: 'base' },
                { seq: 2, kind: 'answer', text: 'final' },
              ],
            }
          : item,
      ),
    }
    store.save(terminal)
    store.close()
    expect(failures).toEqual([])
    const reopened = open()
    expect(reopened.load()).toEqual(terminal)
    reopened.close()
  })

  it('reports an invalid checkpoint once, stops streaming and keeps history intact', async () => {
    const { open, store } = profile()
    const { state, first } = seed(store)
    const failures: number[] = []
    let settle: () => void = () => {}
    const failed = new Promise<void>((resolve) => (settle = resolve))
    const onFailure = () => {
      failures.push(1)
      settle()
    }
    store.saveStreaming!(
      [{ ...first, status: 'invalid' } as unknown as StoredState['tasks'][number]],
      onFailure,
    )
    const mutated = structuredClone(first)
    mutated.events = [{ seq: 1, kind: 'output', text: 'replacement' }]
    mutated.status = 'completed'
    store.saveStreaming!([mutated], onFailure)
    await failed
    expect(() => store.saveStreaming!([mutated], onFailure)).toThrow()
    expect(() => store.save(state)).toThrow()
    await new Promise<void>((resolve) => setImmediate(resolve))
    store.close()
    expect(failures).toEqual([1])
    const reopened = open()
    expect(reopened.load()).toEqual(state)
    reopened.close()
  })

  it('keeps the latest values of every task across sent and pending checkpoints', () => {
    const { store } = profile()
    const { state, first, second } = seed(store)
    const failures: number[] = []
    const send = store.saveStreaming!.bind(store)
    first.events = [{ seq: 1, kind: 'output', text: 'first-1' }]
    send([first], () => failures.push(1))
    first.events = [{ seq: 1, kind: 'output', text: 'first-2' }]
    second.events = [{ seq: 1, kind: 'output', text: 'second-1' }]
    send([first, second], () => failures.push(1))
    first.events = [{ seq: 1, kind: 'output', text: 'first-3' }]
    second.events = [{ seq: 1, kind: 'output', text: 'second-2' }]
    send([first, second], () => failures.push(1))
    const loaded = store.load()
    expect(loaded.tasks).toHaveLength(2)
    expect(loaded.tasks[0]).toEqual({
      ...first,
      events: [{ seq: 1, kind: 'output', text: 'first-3' }],
      changes: [{ ...first.changes[0], canUndo: false }],
    })
    expect(loaded.tasks[1]).toEqual({
      ...second,
      events: [{ seq: 1, kind: 'output', text: 'second-2' }],
      changes: [{ ...second.changes[0], canUndo: false }],
    })
    expect(loaded.projects).toEqual(state.projects)
    first.events = [{ seq: 1, kind: 'output', text: 'first-4' }]
    send([first], () => failures.push(1))
    store.close()
    expect(failures).toEqual([])
  })

  it('rejects unknown task ids in a checkpoint without polluting history', async () => {
    const { open, store } = profile()
    const { state, first } = seed(store)
    const failures: number[] = []
    let settle: () => void = () => {}
    const failed = new Promise<void>((resolve) => (settle = resolve))
    store.saveStreaming!([{ ...first, id: randomUUID() }], () => {
      failures.push(1)
      settle()
    })
    await failed
    store.close()
    expect(failures).toEqual([1])
    const reopened = open()
    expect(reopened.load()).toEqual(state)
    reopened.close()
  })

  it('rejects an oversized execution image in the worker and still saves and reads a valid screenshot', () => {
    const { open, store } = profile()
    const { state, first } = seed(store)
    const imageId = randomUUID()
    const original = new TextEncoder().encode('worker-original')
    const thumbnail = new TextEncoder().encode('worker-thumb')
    expect(() =>
      store.saveExecutionImage!(first.id, randomUUID(), new Uint8Array(8 * 1024 * 1024 + 1), thumbnail),
    ).toThrow()
    store.saveExecutionImage!(first.id, imageId, original, thumbnail)
    first.events[0].executionImageIds = [imageId]
    store.save(state)
    first.events[0].text = 'pending1'
    store.saveStreaming!([first], () => {})
    first.events[0].text = 'pending2'
    store.saveStreaming!([first], () => {})
    expect(store.readExecutionImage!(first.id, imageId, 'thumbnail')).toEqual(thumbnail)
    store.close()
    const reopened = open()
    expect(reopened.load().tasks[0].events[0].text).toBe('pending2')
    expect(reopened.readExecutionImage!(first.id, imageId, 'original')).toEqual(original)
    expect(reopened.readExecutionImage!(first.id, imageId, 'thumbnail')).toEqual(thumbnail)
    reopened.close()
  })

  it('generates a PNG thumbnail for an empty-thumbnail WebP in the worker and keeps reading after a bad image', async () => {
    const { open, store } = profile()
    const { state, first } = seed(store)
    const original = new Uint8Array(
      await sharp({ create: { width: 6, height: 4, channels: 3, background: { r: 200, g: 30, b: 60 } } })
        .webp({ lossless: true })
        .toBuffer(),
    )
    const imageId = randomUUID()
    store.saveExecutionImage!(first.id, imageId, original, new Uint8Array())
    first.events[0].executionImageIds = [imageId]
    store.save(state)
    const savedOriginal = store.readExecutionImage!(first.id, imageId, 'original')
    const thumbnail = store.readExecutionImage!(first.id, imageId, 'thumbnail')
    expect(savedOriginal).toEqual(original)
    expect(thumbnail).toBeInstanceOf(Uint8Array)
    expect(Array.from(thumbnail!.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

    const badId = randomUUID()
    const bad = new TextEncoder().encode('not-a-webp')
    expect(() => store.saveExecutionImage!(first.id, badId, bad, new Uint8Array())).toThrow()
    expect(store.readExecutionImage!(first.id, badId, 'original')).toBeUndefined()
    expect(store.readExecutionImage!(first.id, badId, 'thumbnail')).toBeUndefined()

    store.close()
    const reopened = open()
    expect(reopened.readExecutionImage!(first.id, imageId, 'original')).toEqual(original)
    expect(reopened.readExecutionImage!(first.id, imageId, 'thumbnail')).toEqual(thumbnail)
    reopened.close()
  })

  it('holds an exclusive lock against a second worker and direct persistence', () => {
    const { root, store } = profile()
    seed(store)
    const directory = store.directory!
    expect(() => openPersistence(root, api, 1)).toThrow(HistoryBusyError)
    expect(() => openHistoryClient(root, api, 1, workerPath)).toThrow(HistoryBusyError)
    const db = new DatabaseSync(join(directory, 'history.sqlite'))
    try {
      expect(() => db.exec('BEGIN IMMEDIATE')).toThrow()
    } finally {
      db.close()
    }
    store.close()
  })
})

import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'vite'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openHistoryClient } from '../../../../src/main/storage/history-client'
import { LOCAL_PROFILE_SCOPE } from '../../../../src/main/storage/private-profile'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'
import { projectTaskMessages } from '../../../../src/shared/task-parts'
import { openPersistence, type Persistence, type StoredState } from '../../../../src/main/storage/persistence'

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
  it('reopens local work in its own worker namespace beside an existing cloud profile', () => {
    const { root, store } = profile()
    const local = () => {
      const current = openHistoryClient(root, LOCAL_PROFILE_SCOPE, LOCAL_PROFILE_ID, workerPath)
      stores.add(current)
      return current
    }
    const guest = local()
    const { state } = seed(guest)
    expect(guest.directory).not.toBe(store.directory)
    guest.close()
    expect(local().load()).toEqual(state)
    expect(store.load().tasks).toEqual([])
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
    expect(() => openPersistence(root, api, 1)).toThrow()
    expect(() => openHistoryClient(root, api, 1, workerPath)).toThrow()
    const db = new DatabaseSync(join(directory, 'history.sqlite'))
    try {
      expect(() => db.exec('BEGIN IMMEDIATE')).toThrow()
    } finally {
      db.close()
    }
    store.close()
  })
})

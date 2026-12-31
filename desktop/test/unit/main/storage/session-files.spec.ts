import { randomUUID } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openWorkspaceHistory } from '../../../../src/main/storage/device-projects'
import { openSessionProfile, LOCAL_PROFILE_SCOPE } from '../../../../src/main/storage/private-profile'
import { recordCipher, type StoredState } from '../../../../src/main/storage/persistence'
import { LOCAL_PROFILE_ID } from '../../../../src/shared/local-profile'

const roots: string[] = []
const stores = new Set<ReturnType<typeof openWorkspaceHistory>>()
const start = Date.UTC(2026, 11, 30, 23, 59, 59, 111)
afterEach(() => {
  for (const store of stores) store.close()
  stores.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-sessions-'))
  roots.push(root)
  const home = join(root, '.everon')
  const index = join(home, 'session_index.jsonl')
  function open(local = false) {
    const store = openWorkspaceHistory(root, local ? LOCAL_PROFILE_SCOPE : 'https://api.example.test',
      local ? LOCAL_PROFILE_ID : 1, home)
    stores.add(store)
    return store
  }
  const store = open()
  const state = store.load()
  const projectId = randomUUID()
  state.projects.push({
    id: projectId, name: 'private directory', root: '/private/tmp/private-directory', kind: 'folder',
    identity: '1:2:3', rememberAccess: true, favorite: true, lastOpenedAt: start,
  })
  function task(conversationId: string = randomUUID(), createdAt = start): StoredState['tasks'][number] {
    return {
      id: randomUUID(), projectId, conversationId, agentId: 'codex', modelId: 'default',
      prompt: 'confidential prompt', createdAt, status: 'completed',
      events: [{ seq: 1, kind: 'answer', text: 'confidential answer' }], changes: [],
    }
  }
  const first = task()
  state.tasks = [first]
  const name = 'rollout-2026-12-30T23-59-59-' + first.conversationId + '.jsonl'
  const path = join(home, 'sessions/2026/12/30', name)
  return { root, home, path, name, index, open, store, state, first, task, projectId }
}

function rows(path: string) {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

describe.skipIf(typeof process.getuid !== 'function')('device session files', () => {
  it('writes one encrypted rollout per conversation and preserves its date, order and account isolation', () => {
    const { home, path, index, open, store, state, first, task } = fixture()
    state.handles = [{
      conversationId: first.conversationId, agentId: 'codex', nativeId: 'private-native', program: '3'.repeat(64),
    }]
    const platform = { ...task(), agentId: 'best-local' as const }
    state.tasks.push(platform)
    store.save(state)
    const initial = lstatSync(path, { bigint: true })
    expect(initial.mode & 0o777n).toBe(0o600n)
    expect(lstatSync(join(home, 'sessions')).mode & 0o777).toBe(0o700)
    expect(rows(path).map(x => x.type)).toEqual(['session_meta', 'turn'])
    expect(rows(index)).toHaveLength(1)
    expect(rows(index)[0].path).toBe(path.slice(home.length + 1))
    const prefix = readFileSync(path, 'utf8')
    store.close()
    const guest = open(true)
    const local = guest.load()
    expect(local.projects[0].rememberAccess).toBe(false)
    expect(local.tasks).toEqual([first])
    expect(lstatSync(path, { bigint: true }).ino).toBe(initial.ino)
    const further = { ...task(first.conversationId, start + 60000), agentId: 'kimi' as const }
    local.tasks.push(further)
    guest.save(local)
    guest.close()
    expect(readFileSync(path, 'utf8').startsWith(prefix)).toBe(true)
    const records = rows(path)
    expect(records).toHaveLength(3)
    const files = openSessionProfile(home)
    try {
      const { unseal } = recordCipher(files)
      const decoded = records.map(({ type, payload, timestamp }) => JSON.parse(unseal(
        ['rollout', first.conversationId, timestamp, type, payload.id].join('/'),
        Buffer.from(payload.encrypted, 'base64'),
      )))
      expect(decoded.slice(1)).toEqual([first, further])
      expect(JSON.stringify(decoded)).not.toContain('private-native')
      const raw = readFileSync(path, 'utf8') + readFileSync(index, 'utf8')
      for (const text of [first.prompt, 'confidential answer', state.device.deviceSecret,
        'private-native', platform.conversationId, state.projects[0].root]) expect(raw).not.toContain(text)
    } finally {
      files.release()
    }
  })

  it('moves empty side branches with the parent, restores them and deletes only indexed files', () => {
    const { home, name, path, index, store, state, projectId, first } = fixture()
    const branch = randomUUID()
    state.branches = [{
      id: branch, parentConversationId: first.conversationId, projectId, throughTaskId: first.id,
      ancestorTaskIds: [], kind: 'side', title: 'side chat', agentId: 'codex', createdAt: start + 60000,
    }]
    store.save(state)
    const side = join(home, 'sessions/2026/12/31/rollout-2026-12-31T00-00-59-' + branch + '.jsonl')
    expect(rows(side)).toHaveLength(1)
    const unrelated = join(home, 'sessions/2026/12/30/user.jsonl')
    writeFileSync(unrelated, 'keep')
    state.archives = [{ conversationId: first.conversationId, archivedAt: start + 61000 }]
    store.save(state)
    expect(existsSync(path) || existsSync(side)).toBe(false)
    expect(readdirSync(join(home, 'archived_sessions'))).toHaveLength(2)
    expect(existsSync(join(home, 'archived_sessions', name))).toBe(true)
    delete state.archives
    store.save(state)
    expect(existsSync(path) && existsSync(side)).toBe(true)
    expect(readdirSync(join(home, 'archived_sessions'))).toHaveLength(0)
    store.save({ ...state, tasks: [], branches: [] })
    expect(rows(index)).toEqual([])
    expect(existsSync(path) || existsSync(side)).toBe(false)
    expect(readFileSync(unrelated, 'utf8')).toBe('keep')
  })

  it('coalesces stream changes and rebuilds missing files after a restart', () => {
    const { path, open, index, store, state, first } = fixture()
    first.status = 'running'
    store.save(state)
    for (const text of ['A', 'AB', 'ABC']) {
      first.events[0].text = text
      store.checkpoint(state)
    }
    store.close()
    expect(rows(path)).toHaveLength(2)
    unlinkSync(path)
    unlinkSync(index)
    const restarted = open()
    expect(restarted.load().tasks[0].events[0].text).toBe('ABC')
    expect(rows(path)).toHaveLength(2)
    expect(rows(index)).toHaveLength(1)
  })

  it('never follows a symlink in a date directory', () => {
    const { root, home, store, state } = fixture()
    const outside = join(root, 'outside')
    mkdirSync(outside, { mode: 0o700 })
    mkdirSync(join(home, 'sessions'), { recursive: true, mode: 0o700 })
    symlinkSync(outside, join(home, 'sessions/2026'))
    expect(() => store.save(state)).toThrow()
    expect(readdirSync(outside)).toEqual([])
  })

  it('rebuilds an invalid index without following a substituted file path', () => {
    const { home, open, store, state, index, path } = fixture()
    store.save(state)
    store.close()
    const other = join(home, 'sessions/2026/12/30/other.jsonl')
    writeFileSync(other, 'keep', { mode: 0o600 })
    const forged = { ...rows(index)[0], path: 'sessions/2026/12/30/other.jsonl' }
    writeFileSync(index, JSON.stringify(forged) + '\n{"broken"\n')
    const restarted = open()
    expect(rows(index)).toHaveLength(1)
    expect(rows(index)[0].path).toBe(path.slice(home.length + 1))
    expect(restarted.load().tasks).toEqual(state.tasks)
    expect(readFileSync(other, 'utf8')).toBe('keep')
  })
})

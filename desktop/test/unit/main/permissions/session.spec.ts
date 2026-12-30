import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalTask } from '@best/contracts'
import type { HostAdapter } from '../../../../src/main/agent/registry'
import { ApprovalQueue } from '../../../../src/main/permissions/approval'
import { SessionPermissions, browserImportApproval, savedAgentPermissionSchema, type SavedAgentPermission } from '../../../../src/main/permissions/session'
import { access, createProjectGrant, releaseProject, type Project } from '../../../../src/main/projects/access'

const base = realpathSync(tmpdir())
const opened: Project[] = []
const CMD = { kind: 'command', tool: 'Bash', target: 'echo secret' } as const
const NET = { kind: 'network', tool: 'Fetch', target: 'example.test' } as const
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

afterEach(() => {
  for (const grant of opened.splice(0)) {
    releaseProject(grant)
    rmSync(grant.root, { recursive: true, force: true })
  }
})

function makeProject(name: string) {
  const root = join(base, 'best-session-' + name + '-' + randomUUID())
  mkdirSync(root)
  writeFileSync(join(root, 'note.txt'), 'plain text')
  const grant = createProjectGrant(root)
  opened.push(grant)
  return { grant, root, id: randomUUID() }
}

const makeTask = (projectId: string, extra: Partial<LocalTask> = {}): LocalTask => ({
  id: randomUUID(), conversationId: randomUUID(), projectId, modelId: 'default', agentId: 'codex',
  prompt: 'hello', createdAt: 1, status: 'running', events: [], changes: [], ...extra,
})

const adapter = (overrides: Partial<HostAdapter> = {}) =>
  ({
    info: { id: 'codex', name: 'Codex', available: true, resume: true, models: [] },
    executable: 'fake-cli --flag',
    fingerprint: 'a'.repeat(64),
    run: async () => {},
    ...overrides,
  }) as HostAdapter

const turn = (session: SessionPermissions, t: LocalTask, p: { grant: Project }, a: HostAdapter = adapter()) => {
  const ask = session.turn(t, access(p.grant), a, new AbortController().signal, () => {}).approve
  return (title: string, detail: string, scope: Parameters<typeof ask>[2]) => ask(title, detail, scope)
}

async function answered(queue: ApprovalQueue, choice: 'deny' | 'project' | 'session', call: () => Promise<boolean>) {
  const pending = call()
  await Promise.resolve()
  queue.decide(queue.view!.id, choice)
  return pending
}

describe('SessionPermissions project persistence', () => {
  it('requires a fresh one-time decision for every browser import, even with full access or a repeated ID', async () => {
    const p = makeProject('single-use')
    const queue = new ApprovalQueue(() => {})
    const save = () => { throw new Error('must never persist import permissions') }
    const session = new SessionPermissions(queue, { initial: [], save })
    const request = { ...NET, tool: 'browser.import', id: 'same-request' }
    for (const permission of ['workspace-write', 'full-access'] as const) {
      const ask = turn(session, makeTask(p.id, { permission }), p)
      const first = ask('import', 'example.test', request)
      const id = queue.view!.id
      expect(queue.view!.remember).toBeUndefined()
      expect(queue.view!.persist).toBeUndefined()
      expect(() => queue.decide(id, 'session')).toThrow()
      expect(() => queue.decide(id, 'project')).toThrow()
      queue.decide(id, 'once')
      await expect(first).resolves.toBe(true)
      await expect(answered(queue, 'deny', () => ask('import', 'example.test', request))).resolves.toBe(false)
    }
    expect(session.saved()).toEqual([])
    for (const task of [makeTask(p.id, { permission: 'read-only' }), makeTask(p.id, { compact: true })]) {
      await expect(turn(session, task, p)('import', 'example.test', request)).resolves.toBe(false)
      expect(queue.view).toBeUndefined()
    }
  })

  it('withdraws a browser import prompt on page cancellation without cancelling the turn', async () => {
    const p = makeProject('stale-import')
    const queue = new ApprovalQueue(() => {})
    const session = new SessionPermissions(queue)
    const task = makeTask(p.id)
    const ask = turn(session, task, p)
    const page = new AbortController()
    const scope = browserImportApproval('https://example.test', page.signal)
    const pending = ask('import', 'example.test', scope)
    const id = queue.view!.id
    page.abort()
    expect(queue.view).toBeUndefined()
    expect(task.status).toBe('running')
    await expect(pending).resolves.toBe(false)
    expect(() => queue.decide(id, 'once')).toThrow()
    await expect(ask('import', 'example.test', scope)).resolves.toBe(false)
    await expect(answered(queue, 'session', () => ask('fetch', 'example.test', NET))).resolves.toBe(true)
  })

  it('stores only digests and labels, and reuses them after restart', async () => {
    const p = makeProject('alpha')
    const state = { saved: [] as SavedAgentPermission[] }
    const save = (next: SavedAgentPermission[]) => { state.saved = next }
    const queue = new ApprovalQueue(() => {})
    const session = new SessionPermissions(queue, { initial: state.saved, save })
    const run = (s = session, a: HostAdapter = adapter()) => turn(s, makeTask(p.id), p, a)('run', 'echo secret', CMD)
    expect(await answered(queue, 'project', run)).toBe(true)

    const [entry] = session.saved()
    expect(savedAgentPermissionSchema.safeParse(entry).success).toBe(true)
    expect(entry.program).toBe(digest('codex', 'fake-cli --flag', 'a'.repeat(64)))
    expect(entry.directory).toMatch(/^[0-9a-f]{64}$/)
    expect(entry.scope).toBe(digest('workspace-write', JSON.stringify([CMD.kind, CMD.tool, CMD.target])))
    expect(entry.label).toBe('Bash · 执行命令')
    const serialized = JSON.stringify(entry)
    for (const secret of ['echo secret', p.root, 'fake-cli']) expect(serialized).not.toContain(secret)

    const restartedQueue = new ApprovalQueue(() => {})
    const restarted = new SessionPermissions(restartedQueue, { initial: state.saved, save })
    const reused = run(restarted)
    await expect(reused).resolves.toBe(true)
    expect(restartedQueue.view).toBeUndefined()
    expect(restarted.saved()).toHaveLength(1)
  })

  it('isolates program, mode, targets and project; revoke clears', async () => {
    const p = makeProject('isolate')
    const other = makeProject('other')
    const queue = new ApprovalQueue(() => {})
    const session = new SessionPermissions(queue, { initial: [], save: () => {} })
    const changed = adapter({ fingerprint: 'b'.repeat(64) })
    expect(await answered(queue, 'deny', () => turn(session, makeTask(p.id), p, changed)('run', 'x', CMD))).toBe(false)

    const full = new SessionPermissions(queue, { initial: [], save: () => {} })
    const fullRun = turn(full, makeTask(p.id, { permission: 'full-access' }), p)('run', 'x', CMD)
    await expect(fullRun).resolves.toBe(true)
    expect(full.saved()).toEqual([])

    expect(await answered(queue, 'project', () => turn(session, makeTask(p.id), p)('run', 'x', NET))).toBe(true)
    expect(session.saved()).toHaveLength(1)
    const changedFingerprint = adapter({ fingerprint: 'b'.repeat(64) })
    expect(await answered(queue, 'deny', () => turn(session, makeTask(p.id), p, changedFingerprint)('run', 'x', NET))).toBe(false)
    const target = 'other.test'
    expect(await answered(queue, 'deny', () => turn(session, makeTask(p.id), p)('run', 'x', { ...NET, target }))).toBe(false)
    expect(await answered(queue, 'deny', () => turn(session, makeTask(other.id), other)('run', 'x', NET))).toBe(false)
    const projectOnly = new SessionPermissions(queue, { initial: [], save: () => {} })
    expect(await answered(queue, 'project', () => turn(projectOnly, makeTask(p.id), p)('run', 'x', CMD))).toBe(true)
    expect(await answered(queue, 'deny', () => turn(projectOnly, makeTask(other.id), other)('run', 'x', CMD))).toBe(false)
    const readonly = makeTask(p.id, { permission: 'read-only' })
    const readonlyCmd = turn(session, readonly, p)('run', 'x', CMD)
    await expect(readonlyCmd).resolves.toBe(false)
    expect(queue.view).toBeUndefined()
    const readonlyNet = turn(session, readonly, p)('run', 'x', NET)
    await expect(readonlyNet).resolves.toBe(false)
    expect(queue.view).toBeUndefined()

    session.revoke(p.id)
    expect(session.saved()).toEqual([])
    expect(await answered(queue, 'deny', () => turn(session, makeTask(p.id), p)('run', 'x', NET))).toBe(false)
  })

  it('rolls back storage failures and forgets one grant', async () => {
    const p = makeProject('rollback')
    const queue = new ApprovalQueue(() => {})
    let fail = true
    const session = new SessionPermissions(queue, { initial: [], save: () => { if (fail) throw new Error('disk') } })
    const ask = turn(session, makeTask(p.id), p)
    const run = () => ask('run', 'x', CMD)
    await expect(answered(queue, 'project', run)).resolves.toBe(false)
    expect(session.saved()).toEqual([])

    fail = false
    expect(await answered(queue, 'project', run)).toBe(true)
    await expect(run()).resolves.toBe(true)
    session.forget(session.saved()[0].id)
    expect(session.saved()).toEqual([])
    expect(await answered(queue, 'deny', run)).toBe(false)
  })

  it('keeps rules, unsupported scopes and session grants scoped', async () => {
    const p = makeProject('rules')
    const queue = new ApprovalQueue(() => {})
    const session = new SessionPermissions(queue, { initial: [], save: () => {} })
    const compact = makeTask(p.id, { compact: true })
    const read = turn(session, compact, p)('read', 'note.txt', { kind: 'read', tool: 'Read', target: 'note.txt' })
    await expect(read).resolves.toBe(true)
    expect(queue.view).toBeUndefined()
    const compactNet = turn(session, compact, p)('run', 'x', NET)
    await expect(compactNet).resolves.toBe(false)
    expect(queue.view).toBeUndefined()

    expect(await answered(queue, 'session', () => turn(session, makeTask(p.id), p)('run', 'x', CMD))).toBe(true)
    expect(session.saved()).toEqual([])
    const denied = turn(session, compact, p)('run', 'x', CMD)
    await expect(denied).resolves.toBe(false)
    expect(queue.view).toBeUndefined()

    const unknown = turn(session, makeTask(p.id), p)('run', 'x', { kind: 'tool', tool: 'Write', target: 'x' })
    await Promise.resolve()
    expect(queue.view?.persist).toBeUndefined()
    expect(() => queue.decide(queue.view!.id, 'project')).toThrow()
    queue.decide(queue.view!.id, 'deny')
    await expect(unknown).resolves.toBe(false)

    const noStorageQueue = new ApprovalQueue(() => {})
    const noStorage = new SessionPermissions(noStorageQueue)
    const plain = turn(noStorage, makeTask(p.id), p)('run', 'x', CMD)
    await Promise.resolve()
    expect(noStorageQueue.view?.persist).toBeUndefined()
    noStorageQueue.decide(noStorageQueue.view!.id, 'once')
    await expect(plain).resolves.toBe(true)
    expect(noStorage.saved()).toEqual([])
  })
})

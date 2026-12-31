import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { runAcp } from '../../../../../src/main/agent/adapters/acp'
import { AcpSessions, type AcpTurn } from '../../../../../src/main/agent/adapters/acp-sessions'
import { findProgram } from '../../../../../src/main/agent/adapters/process'

const peer = fileURLToPath(new URL('./acp-sessions-peer.cjs', import.meta.url))
const program = findProgram('acp', {
  BEST_ACP_PATH: process.execPath,
  BEST_ACP_ARGS: JSON.stringify([peer]),
})!
const fixtures = new Map<string, AcpSessions>()
afterEach(async () => {
  for (const [root, sessions] of fixtures) {
    await sessions.stop()
    rmSync(root, { recursive: true, force: true })
  }
  fixtures.clear()
})

type Request = { pid: number; method: string; sessionId?: string; grant?: string }

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-acp-sessions-'))
  const sessions = new AcpSessions()
  fixtures.set(root, sessions)
  const projectId = randomUUID()
  const conversationId = randomUUID()
  const read = (): Request[] => readFileSync(join(root, 'requests'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  function turn(prompt = 'normal', nativeId?: string, patch: Partial<AcpTurn['task']> = {}) {
    const controller = new AbortController()
    return {
      root, acpSessions: sessions, nativeId, signal: controller.signal, controller,
      task: {
        id: randomUUID(), projectId, conversationId, agentId: 'kimi', prompt, modelId: 'default',
        createdAt: Date.now(), events: [], changes: [], status: 'running', permission: 'workspace-write', ...patch,
      },
      history: [], bind: vi.fn<(id: string) => void>(), active: () => controller.signal.throwIfAborted(),
      approve: vi.fn(async () => true), emit: vi.fn(),
    } satisfies AcpTurn & { controller: AbortController }
  }
  return { turn, sessions, read, root, projectId }
}

it('reuses one Kimi process and its native ID while rotating the per-turn MCP grant', async () => {
  const { turn, read } = fixture()
  const mcp = { name: 'test-service', url: 'http://127.0.0.1:1234/mcp' }
  const first = turn()
  await runAcp(program, { ...first, terminalServicesMcp: { ...mcp, token: 'first' } })
  const id = first.bind.mock.calls[0][0]
  first.controller.abort()
  const next = turn('next', id)
  await runAcp(program, { ...next, terminalServicesMcp: { ...mcp, token: 'second' } })
  expect(next.bind).toHaveBeenCalledExactlyOnceWith(id)
  const rows = read()
  expect(new Set(rows.map(row => row.pid)).size).toBe(1)
  expect(rows.filter(row => row.method === 'initialize')).toHaveLength(1)
  expect(rows.filter(row => row.grant)).toMatchObject([
    { method: 'session/new', grant: 'first' },
    { method: 'session/resume', sessionId: id, grant: 'second' },
  ])
  expect(rows.filter(row => row.method === 'session/prompt').map(row => row.sessionId)).toEqual([id, id])
  expect(first.emit).toHaveBeenCalledExactlyOnceWith('answer', 'accepted')
  expect(next.emit).toHaveBeenCalledExactlyOnceWith('answer', 'accepted')
})

it('isolates simultaneous conversations and replaces the process on permission or native ID changes', async () => {
  const { turn, read } = fixture()
  const first = turn()
  const other = turn('other', undefined, { conversationId: randomUUID() })
  await Promise.all([runAcp(program, first), runAcp(program, other)])
  const id = first.bind.mock.calls[0][0]
  expect(other.bind.mock.calls[0][0]).not.toBe(id)
  await runAcp(program, turn('changed access', id, { permission: 'full-access' }))
  await runAcp(program, turn('changed session', 'another-thread', { permission: 'full-access' }))
  const prompts = read().filter(row => row.method === 'session/prompt')
  expect(new Set(prompts.map(row => row.pid)).size).toBe(4)
  expect(prompts.slice(2).map(row => row.sessionId)).toEqual([id, 'another-thread'])
})

it('retries one explicit Kimi busy refusal and accepts the prompt exactly once', async () => {
  const { turn, read } = fixture()
  const busy = turn('busy')
  await runAcp(program, busy)
  expect(read().filter(row => row.method === 'session/prompt')).toHaveLength(2)
  expect(busy.emit).toHaveBeenCalledExactlyOnceWith('answer', 'accepted')
})

it.each(['other-error', 'wrong-code', 'disconnect'])('does not replay a prompt after %s', async prompt => {
  const { turn, read } = fixture()
  const failed = turn(prompt)
  await expect(runAcp(program, failed)).rejects.toThrow()
  expect(read().filter(row => row.method === 'session/prompt')).toHaveLength(1)
  expect(failed.emit).not.toHaveBeenCalled()
})

it('does not retry a Kimi-specific busy code from another ACP agent', async () => {
  const { turn, read } = fixture()
  await expect(runAcp(program, turn('busy', undefined, { agentId: 'acp' }))).rejects.toThrow()
  expect(read().filter(row => row.method === 'session/prompt')).toHaveLength(1)
})

it('stops a busy retry on cancellation and prevents a second owner from leasing the live session', async () => {
  const { turn, read } = fixture()
  const first = turn('busy')
  const run = runAcp(program, first)
  await vi.waitFor(() => expect(read().some(row => row.method === 'session/prompt')).toBe(true))
  await expect(runAcp(program, turn('another', first.bind.mock.calls[0][0]))).rejects.toThrow('当前会话仍在执行')
  first.controller.abort()
  await expect(run).rejects.toThrow()
  expect(read().filter(row => row.method === 'session/prompt')).toHaveLength(1)
  expect(first.emit).not.toHaveBeenCalled()
})

it('delivers late tool completion, permission and text only to the reacquired owner without submitting a prompt', async () => {
  const { turn, read, root } = fixture()
  const first = turn('background')
  const next = turn('notification')
  const done = Promise.withResolvers<void>()
  const wake = vi.fn((run: (owner: AcpTurn) => Promise<void>) => {
    void run(next).then(done.resolve, done.reject)
    return true
  })
  await runAcp(program, { ...first, wakeAcp: wake })
  first.controller.abort()
  expect(wake).not.toHaveBeenCalled()
  writeFileSync(join(root, 'release'), '')
  await done.promise
  expect(wake).toHaveBeenCalledOnce()
  expect(first.approve).not.toHaveBeenCalled()
  expect(next.approve).toHaveBeenCalledOnce()
  expect(first.emit.mock.calls.filter(([kind]) => kind === 'answer')).toEqual([['answer', 'accepted']])
  expect(next.emit.mock.calls.filter(([kind]) => kind === 'answer')).toEqual([['answer', 'notification']])
  expect(read().filter(row => row.method === 'session/prompt')).toHaveLength(1)
})

it('evicts only the revoked project and closes the remaining processes on logout', async () => {
  const { turn, sessions, read, projectId } = fixture()
  const first = turn('background')
  const second = turn('normal', undefined, { projectId: randomUUID(), conversationId: randomUUID() })
  await runAcp(program, { ...first, wakeAcp: () => true })
  await runAcp(program, second)
  const [revoked, retained] = read().filter(row => row.method === 'initialize')
  sessions.evict(slot => slot.projectId === projectId)
  await vi.waitFor(() => expect(() => process.kill(revoked.pid, 0)).toThrow(), { timeout: 3000 })
  expect(() => process.kill(retained.pid, 0)).not.toThrow()
  await sessions.stop()
  expect(() => process.kill(retained.pid, 0)).toThrow()
  await expect(runAcp(program, turn())).rejects.toThrow('会话已结束')
})

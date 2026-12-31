import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentTurn } from '@best/agent-core'
import type { LocalTask } from '@best/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { runCodex } from '../../../../../../src/main/agent/adapters/codex'
import { CodexWriter, codexWriterState, isCodexWriterOwned } from '../../../../../../src/main/agent/adapters/codex/writer-lifecycle'
import { findProgram } from '../../../../../../src/main/agent/adapters/process'
import { PromptPredictions } from '../../../../../../src/main/tasks/prompt-predictions'

const peer = fileURLToPath(new URL('./writer-peer.cjs', import.meta.url))
const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'everon-writer-'))
  roots.push(root)
  const home = join(root, '.codex')
  const threadId = randomUUID()
  const traceFile = join(root, 'trace')
  const trace = () => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n') : []
  const release = () => writeFileSync(join(root, 'release'), '')
  function turn(mode: string, fresh = false) {
    const program = findProgram('acp', {
      BEST_ACP_PATH: process.execPath,
      BEST_ACP_ARGS: JSON.stringify([peer, mode, threadId]),
    }, undefined, dirname(process.execPath))!
    program.env = { HOME: root, CODEX_HOME: home }
    const task: LocalTask = {
      id: randomUUID(), conversationId: 'conversation', projectId: 'project',
      agentId: 'codex', modelId: 'default', prompt: 'Test', createdAt: 1,
      status: 'running', changes: [], events: [],
    }
    const controller = new AbortController()
    const input: AgentTurn = {
      root, task, nativeId: fresh ? undefined : threadId, history: [],
      signal: controller.signal, active: () => controller.signal.throwIfAborted(),
      emit: vi.fn(), bind: vi.fn(), approve: vi.fn(async () => false),
    }
    return { program, input, controller, task }
  }
  return { home, threadId, trace, release, turn }
}

it.each([false, true])('awaits actual exit of the prior prediction peer before a single resume (host cancelled=%s)', async cancel => {
  const { home, threadId, turn, trace, release } = fixture()
  const pool = new PromptPredictions()
  const first = turn('slow', true)
  const next = turn('next')
  next.program.env = { HOME: first.input.root }
  pool.prepare(first.task, true)
  let resumes: Promise<PromiseSettledResult<void>[]> | undefined
  try {
    await runCodex(first.program, { ...first.input, prediction: pool.forTurn(first.task) })
    first.task.status = 'completed'
    expect(codexWriterState(home, threadId)).toBe('owned')
    const suggestion = pool.read(first.task)
    await vi.waitFor(() => expect(trace()).toContain('slow:thread/sample'))
    if (cancel) pool.cancelWhere(() => true)
    resumes = Promise.allSettled([runCodex(next.program, next.input), runCodex(next.program, next.input)])
    await vi.waitFor(() => expect(trace()).toContain('slow:closing'))
    expect(codexWriterState(home, threadId)).toBe('closing')
    expect(isCodexWriterOwned(home, threadId)).toBe(true)
    expect(trace()).not.toContain('next:initialize')
    expect(trace()).toContain('slow:thread/sample/cancel')
    release()
    const results = await resumes
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await suggestion).toBeNull()
    const calls = trace()
    expect(calls.indexOf('slow:exit')).toBeGreaterThan(calls.indexOf('slow:closing'))
    expect(calls.indexOf('next:initialize')).toBeGreaterThan(calls.indexOf('slow:exit'))
    expect(calls.filter(call => call.endsWith(':thread/resume'))).toEqual(['next:thread/resume'])
    expect(calls.filter(call => call.endsWith(':turn/start'))).toEqual(['slow:turn/start', 'next:turn/start'])
    expect(codexWriterState(home, threadId)).toBeUndefined()
  } finally {
    release()
    pool.cancelWhere(() => true)
    await resumes
  }
})

it('releases an unread prediction immediately and refuses late samples after a native resume', async () => {
  const { home, threadId, turn, trace } = fixture()
  const first = turn('unread', true)
  const pool = new PromptPredictions()
  pool.prepare(first.task, true)
  try {
    await runCodex(first.program, { ...first.input, prediction: pool.forTurn(first.task) })
    first.task.status = 'completed'
    expect(codexWriterState(home, threadId)).toBe('owned')
    const next = turn('next')
    await runCodex(next.program, next.input)
    expect(await pool.read(first.task)).toBeNull()
    const calls = trace()
    expect(calls.indexOf('unread:exit')).toBeGreaterThan(0)
    expect(calls.indexOf('next:initialize')).toBeGreaterThan(calls.indexOf('unread:exit'))
    expect(calls).not.toContain('unread:thread/sample')
    expect(codexWriterState(home, threadId)).toBeUndefined()
  } finally {
    pool.cancelWhere(() => true)
  }
})

it('does not launch a waiting turn if closing the old process fails', async () => {
  const { home, threadId, turn, trace } = fixture()
  const writer = new CodexWriter(home)
  writer.bind(threadId)
  writer.attach(Promise.resolve(), async () => { throw new Error('close failed') })
  const next = turn('next')
  const closed = writer.finish()
  const resumed = runCodex(next.program, next.input)
  await expect(closed).rejects.toThrow('close failed')
  await expect(resumed).rejects.toThrow('close failed')
  expect(isCodexWriterOwned(home, threadId)).toBe(false)
  expect(trace()).toEqual([])
})

it('rejects concurrent prompts without cancelling the running writer or blocking other threads or homes', async () => {
  const { home, threadId, turn, trace } = fixture()
  const current = turn('active')
  const other = turn('duplicate')
  const running = runCodex(current.program, current.input)
  try {
    await vi.waitFor(() => expect(trace()).toContain('active:turn/start'))
    await expect(runCodex(other.program, other.input)).rejects.toThrow('正在执行')
    expect(codexWriterState(home, threadId)).toBe('owned')
    expect(trace()).not.toContain('duplicate:initialize')
    const a = new CodexWriter(home)
    const b = new CodexWriter(join(home, 'other'))
    await a.reserve('other', current.input.signal)
    await b.reserve(threadId, current.input.signal)
    await Promise.all([a.finish(), b.finish()])
    expect(isCodexWriterOwned(home, threadId)).toBe(true)
  } finally {
    current.controller.abort()
    await expect(running).rejects.toThrow()
  }
  expect(codexWriterState(home, threadId)).toBeUndefined()
})

it('cancels a waiter independently while closing, without launching a process or dropping ownership', async () => {
  const { home, threadId, turn, trace } = fixture()
  const exit = Promise.withResolvers<void>()
  const writer = new CodexWriter(home)
  writer.bind(threadId)
  writer.attach(exit.promise, () => exit.promise)
  const closing = writer.finish()
  const next = turn('next')
  const resume = runCodex(next.program, next.input)
  next.controller.abort(new Error('cancelled while waiting'))
  await expect(resume).rejects.toThrow('cancelled while waiting')
  expect(trace()).toEqual([])
  expect(codexWriterState(home, threadId)).toBe('closing')
  exit.resolve()
  await closing
  expect(isCodexWriterOwned(home, threadId)).toBe(false)
})

it.each([
  ['busy', /正在使用/, 'busy'],
  ['closing', /正在关闭/, 'closing'],
  ['foreign', /无法恢复/, undefined],
] as const)('only records an exact, temporary Codex refusal (%s) and never sends or replaces the thread', async (mode, reason, expected) => {
  const { home, threadId, turn, trace } = fixture()
  const refused = turn(mode)
  await expect(runCodex(refused.program, refused.input)).rejects.toThrow(reason)
  expect(trace()).toEqual(['initialize', 'initialized', 'thread/resume', 'exit'].map(method => mode + ':' + method))
  expect(isCodexWriterOwned(home, threadId)).toBe(false)
  expect(codexWriterState(home, threadId)).toBe(expected)
  expect(codexWriterState(home, 'other')).toBeUndefined()
  expect(codexWriterState(join(home, 'other'), threadId)).toBeUndefined()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 4_000)
  expect(codexWriterState(home, threadId)).toBeUndefined()
})

it('releases reservations on launch failures and unexpected exit without replaying a started turn', async () => {
  const { home, threadId, turn, trace } = fixture()
  const broken = turn('broken')
  await expect(runCodex({ ...broken.program, identity: 'stale' }, broken.input)).rejects.toThrow()
  expect(isCodexWriterOwned(home, threadId)).toBe(false)
  const crash = turn('crash')
  await expect(runCodex(crash.program, crash.input)).rejects.toThrow()
  expect(trace().filter(call => call.endsWith('turn/start'))).toEqual(['crash:turn/start'])
  expect(codexWriterState(home, threadId)).toBeUndefined()
})

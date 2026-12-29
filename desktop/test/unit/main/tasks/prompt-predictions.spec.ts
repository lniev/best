import { expect, it, vi } from 'vitest'
import type { LocalTask } from '@best/contracts'
import { PromptPredictions } from '../../../../src/main/tasks/prompt-predictions'
import { sampleCodexPrompt } from '../../../../src/main/agent/adapters/codex/composer-predictions'
const task: LocalTask = {
  id: 't',
  conversationId: 'a',
  projectId: 'p',
  agentId: 'codex',
  modelId: 'default',
  prompt: 'text',
  status: 'completed',
  events: [],
  changes: [],
  createdAt: 1,
}

it('one native sample per opted-in turn, no task or tool execution', async () => {
  const pool = new PromptPredictions()
  expect(pool.forTurn(task)).toBeUndefined()
  pool.prepare(task, true)
  const sample = vi.fn(async () => '  继续  ')
  const done = pool.forTurn(task)!.offer(sample)
  expect(sample).not.toHaveBeenCalled()
  expect(await Promise.all([pool.read(task), pool.read(task)])).toEqual(['继续', '继续'])
  expect(sample).toHaveBeenCalledTimes(1)
  await done
  expect(pool.read(task)).toBeNull()
})
it('releases the adapter on a newer turn even if the old sampler ignores cancellation', async () => {
  const pool = new PromptPredictions()
  pool.prepare(task, true)
  const pending = Promise.withResolvers<string>()
  const cancelled = vi.fn()
  const done = pool.forTurn(task)!.offer((signal) => {
    signal.addEventListener('abort', cancelled)
    return pending.promise
  })
  const result = pool.read(task)
  await Promise.resolve()
  pool.prepare({ ...task, id: 'other' }, false)
  expect(await result).toBeNull()
  await done
  pending.resolve('stale')
  expect(cancelled).toHaveBeenCalledTimes(1)
})
it('expires an unread offer without a provider request', async () => {
  vi.useFakeTimers()
  try {
    const pool = new PromptPredictions()
    pool.prepare(task, true)
    const sample = vi.fn(async () => 'unused')
    const release = pool.forTurn(task)!.offer(sample)
    vi.advanceTimersByTime(13000)
    await release
    expect(pool.read(task)).toBeNull()
    expect(sample).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
it('binds samples and cancellations to the native RPC ids and never starts a visible turn', async () => {
  const controller = new AbortController()
  const request = vi.fn()
  const sent = Promise.withResolvers<{ result: { responseId: string; text: string } }>()
  const requestAdvanced = vi.fn((_frame: { id: string }) => sent.promise)
  const response = sampleCodexPrompt(
    { request, requestAdvanced } as never,
    'thread',
    'turn',
    controller.signal,
  )
  expect(requestAdvanced).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'thread/sample',
      params: expect.objectContaining({
        expectedTurnId: 'turn',
        threadId: 'thread',
        disableMcp: true,
        effort: 'low',
      }),
    }),
  )
  controller.abort()
  expect(request).toHaveBeenCalledWith('thread/sample/cancel', {
    requestId: requestAdvanced.mock.calls[0][0].id,
  })
  sent.resolve({ result: { responseId: 'id', text: 'late' } })
  expect(await response).toBeNull()
})

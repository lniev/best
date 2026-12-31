import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionUpdate, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { KimiWakeup } from '../../../../../src/main/agent/adapters/kimi-wakeup'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const usage: SessionUpdate = { sessionUpdate: 'usage_update', used: 42, size: 100 }
const text = (text: string): SessionUpdate => ({
  sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
})
const tool = (toolCallId: string, patch: Partial<ToolCallUpdate>): SessionUpdate =>
  ({ sessionUpdate: 'tool_call_update', toolCallId, ...patch })
const start = (id: string): SessionUpdate => tool(id, {
  kind: 'execute', title: 'Starting background: demo', status: 'in_progress', rawInput: { run_in_background: true },
})
const stop: SessionUpdate = { sessionUpdate: 'tool_call', toolCallId: 'stop', title: 'TaskStop', status: 'pending' }

function setup() {
  const controller = new AbortController()
  const state = vi.fn()
  const wake = new KimiWakeup(controller.signal, state)
  return { wake, state, controller }
}

it('does not delay normal replies, quoted task names, denied stops or foreground shells', async () => {
  const { wake, state } = setup()
  wake.update(text('TaskStop'))
  wake.update(tool('bash', { name: 'Bash', status: 'completed', rawInput: { command: 'TaskStop' } }))
  wake.update(stop)
  wake.update(tool('stop', { status: 'failed' }))
  wake.update(usage)
  expect(await wake.drain()).toBe('none')
  expect(state).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('drains the real Bash / TaskStop sequence through the notify answer, ignoring the prompt usage', async () => {
  const { wake, state } = setup()
  wake.update({ sessionUpdate: 'tool_call', toolCallId: 'bash', kind: 'execute', title: 'Bash', status: 'pending' })
  wake.update(start('bash'))
  wake.update(text('准备停止'))
  wake.update(stop)
  const finish = wake.approval({ toolCallId: 'stop', title: 'TaskStop' })
  finish()
  wake.update(tool('stop', { title: 'Stopping task bash-1234', status: 'in_progress', rawInput: { task_id: 'bash-1234' } }))
  wake.update(tool('bash', { status: 'failed' }))
  wake.update(tool('stop', { status: 'completed' }))
  expect(wake.background.size).toBe(0)
  const result = wake.drain()
  wake.update(usage)
  await vi.advanceTimersByTimeAsync(1800)
  wake.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
  wake.update(usage)
  await vi.advanceTimersByTimeAsync(4500)
  wake.update(text('已停止'))
  expect(vi.getTimerCount()).toBe(1)
  wake.update(usage)
  expect(await result).toBe('complete')
  expect(state.mock.calls).toEqual([['waiting'], ['active']])
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['early', 'late'] as const)('supports %s main usage around end_turn without truncating text', async timing => {
  const { wake } = setup()
  wake.update(stop)
  wake.update(tool('stop', { status: 'completed' }))
  if (timing === 'early') wake.update(usage)
  const done = wake.drain()
  wake.update(text('first'))
  if (timing === 'late') wake.update(usage)
  expect(vi.getTimerCount()).toBe(1)
  wake.update(text('last'))
  wake.update(usage)
  expect(await done).toBe('complete')
})

it('carries only detached IDs across prompts and waits after a known task exits naturally', async () => {
  const { wake } = setup()
  wake.update(start('first'))
  wake.update(start('second'))
  expect(await wake.drain()).toBe('none')
  wake.dispose()
  const next = new KimiWakeup(new AbortController().signal, undefined, wake.background)
  next.update(tool('unrelated', { status: 'completed' }))
  next.update(tool('first', { status: 'completed' }))
  expect([...next.background]).toEqual(['second'])
  next.update(usage)
  const done = next.drain()
  next.update(text('完成第一项'))
  next.update(usage)
  expect(await done).toBe('complete')
  expect([...next.background]).toEqual(['second'])
})

it('settles an idle notification even when its final counter arrives before drain', async () => {
  const { wake } = setup()
  wake.resume()
  wake.update(text('已完成'))
  wake.update(usage)
  expect(await wake.drain()).toBe('complete')
})

it('does not report detached command completion as model output on an idle pipe', async () => {
  const { wake, state } = setup()
  wake.background.add('bash')
  wake.resume()
  const done = wake.drain()
  wake.update(tool('bash', { status: 'completed' }))
  wake.update(usage)
  expect(state.mock.calls).toEqual([['waiting']])
  wake.update(text('任务完成'))
  wake.update(usage)
  expect(state.mock.calls).toEqual([['waiting'], ['active']])
  expect(await done).toBe('complete')
})

it('uses the longer silence limit only while an actual notification tool is running', async () => {
  const { wake } = setup()
  wake.resume()
  const done = wake.drain()
  wake.update(tool('shell', { status: 'in_progress' }))
  await vi.advanceTimersByTimeAsync(119_999)
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(await done).toBe('no-answer')
})

it('suspends both idle timers throughout overlapping permissions and waits for all foreground calls', async () => {
  const { wake } = setup()
  wake.resume()
  const done = wake.drain()
  wake.update(text('checking'))
  wake.update(tool('a', { status: 'in_progress' }))
  wake.update(tool('b', { status: 'pending' }))
  const a = wake.approval({ toolCallId: 'a' })
  const b = wake.approval({ toolCallId: 'b' })
  a()
  a()
  wake.update(tool('a', { status: 'completed' }))
  wake.update(usage)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(vi.getTimerCount()).toBe(0)
  b()
  await vi.advanceTimersByTimeAsync(119_999)
  wake.update(tool('b', { status: 'completed' }))
  wake.update(usage)
  expect(vi.getTimerCount()).toBe(1)
  wake.update(text('done'))
  wake.update(usage)
  expect(await done).toBe('complete')
})

it('resets quiet time on output but never on counters or empty thought frames', async () => {
  const { wake } = setup()
  wake.resume()
  const done = wake.drain()
  await vi.advanceTimersByTimeAsync(19_999)
  wake.update(text('partial'))
  await vi.advanceTimersByTimeAsync(19_999)
  wake.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } })
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(await done).toBe('timeout')
})

it('distinguishes missing notification output from an earlier answer', async () => {
  const { wake } = setup()
  wake.update(text('preliminary'))
  wake.update(stop)
  wake.update(tool('stop', { status: 'completed' }))
  const done = wake.drain()
  await vi.advanceTimersByTimeAsync(19_999)
  wake.update(usage)
  await vi.advanceTimersByTimeAsync(1)
  expect(await done).toBe('no-answer')
})

it('releases timers on abort without allowing a late permission to restart the drain', async () => {
  const { wake, controller } = setup()
  wake.resume()
  const done = wake.drain()
  const finish = wake.approval({ toolCallId: 'permission' })
  controller.abort(new Error('cancelled'))
  await expect(done).rejects.toThrow('cancelled')
  finish()
  wake.update(text('late'))
  expect(vi.getTimerCount()).toBe(0)
})

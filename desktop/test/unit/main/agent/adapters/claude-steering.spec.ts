import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AgentTurn } from '@best/agent-core'
import { afterEach, expect, it, vi } from 'vitest'
import { runClaude } from '../../../../../src/main/agent/adapters/claude'
import { claudeSteering } from '../../../../../src/main/agent/adapters/claude-steering'
import { findProgram } from '../../../../../src/main/agent/adapters/process'

const query = vi.hoisted(() => vi.fn())
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))
const program = findProgram('claude', { BEST_CLAUDE_PATH: process.execPath })!
const init = { type: 'system', subtype: 'init', session_id: 'native' }
const result = { type: 'result', session_id: 'native', subtype: 'success', result: 'new answer' }
const frame = (fields: Record<string, unknown>) => fields as SDKMessage

function fixture() {
  const controller = new AbortController()
  let send: Parameters<NonNullable<AgentTurn['onSteer']>>[0]
  const turn: AgentTurn = {
    root: '/fixture',
    task: {
      id: 'task', conversationId: 'conversation', projectId: 'project',
      modelId: 'default', agentId: 'claude', prompt: 'start',
      status: 'running', createdAt: 1, events: [], changes: [],
    },
    history: [],
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    bind: vi.fn(), emit: vi.fn(), approve: async () => false,
    onSteer(handler) { send = handler },
  }
  return { turn, controller, send: () => send }
}

afterEach(() => vi.useRealTimers())

it('keeps a text steer in one SDK query across an aborted generation and repeated init', async () => {
  const { turn, send } = fixture()
  const close = vi.fn()
  query.mockImplementationOnce(({ prompt, options }) => ({
    close,
    async *[Symbol.asyncIterator]() {
      expect(options.extraArgs).toEqual({ 'replay-user-messages': null })
      const input: AsyncIterator<SDKUserMessage> = prompt[Symbol.asyncIterator]()
      const first = (await input.next()).value
      expect(first.message.content).toBe('start')
      expect(send()).toBeUndefined()
      yield init
      yield { type: 'stream_event', session_id: 'native', event: {
        type: 'content_block_delta', delta: { type: 'text_delta', text: 'old step' },
      } }
      const accepted = send()!('right side')
      const next = (await input.next()).value
      expect(next).toMatchObject({
        priority: 'now', session_id: 'native', parent_tool_use_id: null,
        message: { role: 'user', content: 'right side' },
      })
      expect(first.uuid).not.toBe(next.uuid)
      yield { type: 'command_lifecycle', session_id: 'native', state: 'queued', command_uuid: next.uuid }
      await accepted
      yield { ...result, terminal_reason: 'aborted_streaming', result: 'old step', user_message_uuid: first.uuid }
      yield init
      yield { ...next, isReplay: true }
      yield { ...result, user_message_uuids: [next.uuid] }
    },
  }))
  await runClaude(program, turn)
  expect(query).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(send()).toBeUndefined()
  expect(vi.mocked(turn.emit).mock.calls).toEqual([['answer', 'old step'], ['answer', 'new answer']])
})

it('accepts only matching root replies and waits for the current tool or compaction', async () => {
  const { turn, send } = fixture()
  let working = true
  const live = claudeSteering(turn, () => working)
  const input = live.input('start')
  await input.next()
  live.observe(frame(init))
  const accepted = vi.fn()
  const first = send()!('one').then(accepted)
  const message = (await input.next()).value!
  expect(message.priority).toBe('next')
  const replay = { ...message, isReplay: true }
  live.observe(frame({ ...replay, session_id: 'other' }))
  live.observe(frame({ ...replay, parent_tool_use_id: 'child' }))
  live.observe(frame({ ...replay, uuid: 'different' }))
  await Promise.resolve()
  expect(accepted).not.toHaveBeenCalled()
  live.observe(frame(replay))
  live.observe(frame(replay))
  await first
  expect(accepted).toHaveBeenCalledOnce()
  working = false
  live.observe(frame({ ...init, subtype: 'status', status: 'compacting' }))
  const second = send()!('two')
  const next = (await input.next()).value!
  expect(next.priority).toBe('next')
  expect(live.continues({ ...result, user_message_uuids: [message.uuid, next.uuid] } as Parameters<typeof live.continues>[0])).toBe(false)
  await second
  live.close()
  expect((await input.next()).done).toBe(true)
})

it.each(['stop', 'refused', 'timeout'])('settles a pending supplement once on %s without redirecting it', async reason => {
  vi.useFakeTimers()
  const { turn, controller, send } = fixture()
  const live = claudeSteering(turn, () => false)
  const input = live.input('start')
  await input.next()
  live.observe(frame(init))
  const saved = send()!
  const rejected = expect(saved('more')).rejects.toThrow(/未能确认|未执行/)
  const { uuid } = (await input.next()).value!
  if (reason === 'stop') controller.abort()
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(15000)
  if (reason === 'refused') live.observe({
    type: 'command_lifecycle', session_id: 'native', command_uuid: uuid!, state: 'refused',
  })
  await rejected
  live.close()
  expect(send()).toBeUndefined()
  expect(() => saved('late')).toThrow()
  expect((await input.next()).done).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not send an unread input after a racing terminal result', async () => {
  const { turn, send } = fixture()
  const live = claudeSteering(turn, () => false)
  const input = live.input('start')
  await input.next()
  live.observe(frame(init))
  const rejected = expect(send()!('late')).rejects.toThrow('未发送')
  expect(live.continues(result as Parameters<typeof live.continues>[0])).toBe(false)
  await rejected
  live.close()
  expect((await input.next()).done).toBe(true)
})

it('bounds a missing handoff after an accepted supplement and an early result', async () => {
  vi.useFakeTimers()
  const { turn, send } = fixture()
  const live = claudeSteering(turn, () => false)
  const input = live.input('start')
  const first = (await input.next()).value!
  live.observe(frame(init))
  const pending = send()!('more')
  const more = (await input.next()).value!
  live.observe({ type: 'command_lifecycle', session_id: 'native', command_uuid: more.uuid!, state: 'queued' })
  await pending
  expect(live.continues({
    ...result, user_message_uuid: first.uuid, terminal_reason: 'aborted_tools',
  } as Parameters<typeof live.continues>[0])).toBe(true)
  const read = live.read({ next: () => new Promise(() => {}) })
  const timeout = expect(read).rejects.toThrow('不会自动重试')
  await vi.advanceTimersByTimeAsync(15000)
  await timeout
  live.close()
  expect(vi.getTimerCount()).toBe(0)
})

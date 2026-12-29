import type { LocalTask } from '@best/contracts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { estimateUnits, OutputSpeed } from '../../../../src/main/tasks/output-speed'

beforeEach(() => vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] }))
afterEach(() => vi.useRealTimers())

function task(): LocalTask {
  return {
    id: 't', agentId: 'kimi', projectId: 'p', conversationId: 's', modelId: 'default',
    status: 'running', createdAt: 1, prompt: 'test', events: [], changes: [],
    usage: { input: 123, output: 456, total: 579, scope: 'session' },
  }
}

it('records only continuous output and counts overlapping tools and approval as one pause', () => {
  const meter = new OutputSpeed(vi.fn())
  const since = performance.now()
  meter.sample(1)
  vi.advanceTimersByTime(500)
  meter.sample(20)
  expect(meter.current).toEqual({ phase: 'generating', tokensPerSecond: 40 })
  const a = { id: 'a', action: 'command', state: 'running' } as const
  const b = { ...a, id: 'b' }
  meter.event('command', 'sleep 3', a)
  vi.advanceTimersByTime(500)
  meter.event('command', 'second', b)
  meter.approval(true)
  vi.advanceTimersByTime(65000)
  expect(meter.current.phase).toBe('approval')
  meter.event('output', 'x'.repeat(10000), a)
  meter.event('progress', 'done', { ...a, state: 'completed' })
  meter.approval(false)
  expect(meter.current.phase).toBe('tool')
  vi.advanceTimersByTime(3000)
  meter.event('progress', 'done', { ...b, state: 'completed' })
  expect(meter.current.phase).toBe('waiting')
  expect(meter.requestMs(since)).toBe(500)
  vi.advanceTimersByTime(2500)
  meter.sample(150)
  expect(meter.current.phase).toBe('sampling')
  vi.advanceTimersByTime(500)
  meter.sample(10)
  expect(meter.current).toEqual({ phase: 'generating', tokensPerSecond: 20 })
  const row = task()
  meter.finish(row)
  expect(row.usage).toMatchObject({ tokensPerSecond: 30, speedSource: 'stream' })
  expect(vi.getTimerCount()).toBe(0)
})

it('samples at most four times per second and retains no output during idle gaps or disposal', () => {
  const publish = vi.fn()
  const meter = new OutputSpeed(publish)
  for (let i = 0; i <= 1000; i++) {
    meter.sample(1)
    vi.advanceTimersByTime(1)
  }
  expect(publish).toHaveBeenCalledTimes(5)
  vi.advanceTimersByTime(6200)
  expect(meter.current.phase).toBe('waiting')
  meter.event('answer', 'start')
  expect(meter.current.phase).toBe('sampling')
  meter.dispose()
  expect(vi.getTimerCount()).toBe(0)
  meter.sample(20)
  expect(meter.current.phase).toBe('waiting')
})

it('keeps separate meters usable for responses arriving in three-second bursts', () => {
  const main = new OutputSpeed(vi.fn())
  const side = new OutputSpeed(vi.fn())
  main.sample(1)
  side.sample(2)
  vi.advanceTimersByTime(3000)
  main.sample(120)
  side.sample(90)
  main.approval(true)
  vi.advanceTimersByTime(3000)
  expect(main.current.phase).toBe('approval')
  expect(side.current).toEqual({ phase: 'generating', tokensPerSecond: 30 })
  side.sample(150)
  expect(side.current).toEqual({ phase: 'generating', tokensPerSecond: 40 })
  main.dispose()
  side.dispose()
})

it('never replaces native timings or invents a speed from one burst, and measures fragments consistently', () => {
  const meter = new OutputSpeed(vi.fn())
  expect(estimateUnits('模型 test!?')).toBeCloseTo(estimateUnits('模型 ') + estimateUnits('test!?'))
  meter.event('answer', 'answer in one frame')
  const row = task()
  meter.finish(row)
  expect(row.usage?.tokensPerSecond).toBeUndefined()
  const next = new OutputSpeed(vi.fn())
  next.sample(1)
  vi.advanceTimersByTime(350)
  next.sample(5)
  const measured = { ...row.usage, tokensPerSecond: 51, speedSource: 'decode' } as const
  next.finish({ ...row, usage: measured })
  expect(measured.tokensPerSecond).toBe(51)
})

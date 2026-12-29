import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { KimiMeter } from '../../../../../src/main/agent/adapters/kimi-meter'

const folders: string[] = []
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'best-usage-'))
  folders.push(home)
  const root = '/workspace/Project A'
  const session = 'session_' + randomUUID()
  const digest = createHash('sha256').update(root).digest('hex').slice(0, 12)
  const file = join(home, 'sessions', 'wd_project-a_' + digest, session, 'agents/main/wire.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  const meter = new KimiMeter(home)
  const controller = new AbortController()
  const read = () => meter.read(root, session, controller.signal)
  return { home, file, meter, read, controller, session, root }
}

function record(output: number, read: number, extra = {}) {
  return JSON.stringify({
    type: 'usage.record', agentId: 'main', usageScope: 'turn',
    usage: { inputOther: 10, inputCacheRead: read, inputCacheCreation: 5, output },
    ...extra,
  }) + '\n'
}

function step(output: number, decode?: number, stream?: number, fields = {}, agentId = 'main') {
  return JSON.stringify({
    type: 'context.append_loop_event', agentId,
    event: {
      type: 'step.end', usage: { output }, llmServerDecodeMs: decode, llmStreamDurationMs: stream,
      llmFirstTokenLatencyMs: 1234, ...fields,
    },
  }) + '\n'
}

function end(time: number, durationMs: number, reason = 'completed', turnId?: number) {
  return JSON.stringify({ type: 'turn.ended', agentId: 'main', time, durationMs, reason, turnId }) + '\n'
}

it('waits for final native timing written after /usage without counting tool or approval waits', async () => {
  const { file, meter, root, session, controller: { signal } } = setup()
  writeFileSync(file, record(471, 0) + step(471, 8378) + record(576, 0))
  const pending = meter.read(root, session, signal, 0, 1047)
  const timer = setTimeout(() => appendFileSync(file, step(576, 11897) + end(3000, 39_605)), 45)
  try {
    expect(await pending).toMatchObject({ decodeMs: 20275, output: 1047 })
  } finally {
    clearTimeout(timer)
  }
})

it('drops a pending meter read immediately when the task is cancelled', async () => {
  const { file, meter, root, session, controller } = setup()
  writeFileSync(file, record(5, 20))
  const pending = meter.read(root, session, controller.signal, 0, 5)
  controller.abort()
  expect(await pending).toBeUndefined()
})

it('counts only actual cache reads, ignores rollups, handles split lines and remembers zero', async () => {
  const { file, read } = setup()
  const partial = record(5, 25)
  writeFileSync(file, 'x'.repeat(65530) + '\n' + record(12, 0) +
    record(123, 123, { usageScope: 'session' }) + record(35, 30, { agentId: 'child' }) +
    JSON.stringify({ type: 'content.part', text: record(999, 999) }) + '\n' + partial.slice(0, 33))
  expect(await read()).toEqual({ input: 15, output: 12, cached: 0 })
  appendFileSync(file, partial.slice(33))
  expect(await read()).toEqual({ input: 55, output: 17, cached: 25 })
  expect(await read()).toEqual({ input: 55, output: 17, cached: 25 })
  writeFileSync(file, record(1, 2))
  expect(await read()).toEqual({ input: 17, output: 1, cached: 2 })
})

it('uses each generating step once, excluding approval waits, first-token latency and zero-output steps', async () => {
  const { file, root, session, meter, controller: { signal } } = setup()
  writeFileSync(file, record(12, 0) + end(1000, 200))
  const baseline = await meter.read(root, session, signal)
  appendFileSync(file, record(3, 21) + step(3, 100, 900, { turnId: '2', step: 1 }) + step(0, 6000) +
    record(2, 4) + step(2, undefined, 400, { turnId: '2', step: 2 }) + end(2000, 50_000, 'completed', 2))
  const usage = { input: 70, output: 17, total: 87, scope: 'session' as const }
  expect(await meter.read(root, session, signal, baseline?.output)).toEqual({ input: 70, output: 17, cached: 25, decodeMs: 500 })
  const measured = { ...usage, cached: 25, tokensPerSecond: 10, speedSource: 'decode' }
  expect(await meter.restore(root, session, signal, usage, 1500)).toEqual(measured)
  expect(await meter.restore(root, session, signal, usage, 500, 12)).toEqual(measured)
  expect(await meter.restore(root, session, signal, { ...usage, tokensPerSecond: 0.1 }, 1500)).toEqual(measured)
  expect(await meter.restore(root, session, signal, { ...usage, tokensPerSecond: 4, speedSource: 'stream' }, 1500)).toEqual(measured)
  expect(await meter.restore(root, session, signal, { ...usage, input: 90 }, 1500)).toBeUndefined()
  expect(await meter.restore(root, session, signal, { ...usage, scope: 'turn' }, 1500)).toBeUndefined()
  expect(await meter.restore(root, session, signal, usage, 2100)).toEqual({ ...usage, cached: 25 })
  expect(await meter.background(root, session, signal, 2100)).toBeUndefined()
  appendFileSync(file, record(16, 15) + step(16, 0, 2000) + end(3000, 40_000))
  expect(await meter.background(root, session, signal, 2500)).toEqual({
    input: 100, output: 33, cached: 40, total: 133, scope: 'session', tokensPerSecond: 8, speedSource: 'decode',
  })
  appendFileSync(file, record(7, 1) + step(7, 120) + end(4000, 900, 'cancelled'))
  expect(await meter.background(root, session, signal, 3500)).toBeUndefined()
})

it('aggregates prompt + TaskStop notify boundaries from the chosen baseline and after a restart', async () => {
  const { file, root, session, meter, home, controller: { signal } } = setup()
  writeFileSync(file, record(100, 0) + step(100, 1000) + end(1000, 60_000))
  const before = await meter.read(root, session, signal)
  appendFileSync(file, record(120, 200) + step(120, 2700, 2710) + end(2000, 90_000))
  const tail = step(30, 300)
  appendFileSync(file, record(30, 9) + tail.slice(0, 45))
  expect(await meter.read(root, session, signal, before?.output)).not.toHaveProperty('decodeMs')
  appendFileSync(file, tail.slice(45) + end(3000, 7000))
  const counts = { input: 254, output: 250, cached: 209 }
  expect(await meter.read(root, session, signal, before?.output)).toEqual({ ...counts, decodeMs: 3000 })
  expect(await meter.read(root, session, signal, 101)).toEqual(counts)
  const usage = { ...counts, total: 504, scope: 'session' as const }
  const fresh = new KimiMeter(home)
  expect(await fresh.restore(root, session, signal, usage, 1500)).toEqual({ ...usage, tokensPerSecond: 50, speedSource: 'decode' })
  expect(await fresh.background(root, session, signal, 1500)).toEqual({ ...usage, tokensPerSecond: 50, speedSource: 'decode' })
  expect(await fresh.background(root, session, signal, 2500)).toEqual({ ...usage, tokensPerSecond: 100, speedSource: 'decode' })
})

it('applies the 50ms cutoff to the combined duration and preserves labelled fallback speeds', async () => {
  const { file, root, session, meter, controller: { signal } } = setup()
  writeFileSync(file, record(4, 2) + step(4, 17) + record(6, 3) + step(6, 32) + end(1000, 10_000))
  const usage = { input: 35, output: 10, total: 45, scope: 'session' as const, cached: 5 }
  const stream = { ...usage, tokensPerSecond: 67, speedSource: 'stream' as const }
  expect(await meter.read(root, session, signal, 0)).not.toHaveProperty('decodeMs')
  expect(await meter.restore(root, session, signal, { ...usage, tokensPerSecond: 1 }, 0)).toEqual(usage)
  expect(await meter.restore(root, session, signal, stream, 0)).toEqual(stream)
  appendFileSync(file, record(1, 0) + step(1, 1) + end(1400, 300))
  expect(await meter.read(root, session, signal, 0)).toMatchObject({ decodeMs: 50 })
  expect(await meter.background(root, session, signal, 0)).toMatchObject({ tokensPerSecond: 220, speedSource: 'decode' })
})

it.each([
  ['old wire without steps', ''],
  ['missing one duration', step(4, 120) + step(6)],
  ['missing output', step(10, 120) + step(0, 12, 10, { usage: {} })],
  ['invalid durations', step(10, -1, 0)],
  ['wrong output count', step(7, 120)],
  ['different turn ID', step(10, 200, 210, { turnId: '30' })],
  ['duplicate step', step(5, 100, 110, { step: 1 }) + step(5, 100, 110, { step: 1 })],
  ['oversize timing', step(10, 100, 110, { padding: 'x'.repeat(8192) })],
])('keeps session totals and cache but makes no speed claim for %s', async (_label, lines) => {
  const { file, root, session, meter, controller: { signal } } = setup()
  writeFileSync(file, record(10, 20) + lines + end(2000, 2300, 'completed', 2))
  const counts = { input: 35, output: 10, cached: 20 }
  expect(await meter.read(root, session, signal, 0)).toEqual(counts)
  const usage = { input: 35, output: 10, total: 45, scope: 'session' as const }
  expect(await meter.restore(root, session, signal, usage, 1000)).toEqual({ ...usage, cached: 20 })
  expect(await meter.background(root, session, signal, 1000)).toEqual({ ...usage, cached: 20 })
})

it('skips unrelated bytes, including child and non-meter loop frames, without decoding their payload', async () => {
  const { file, root, session, meter, controller: { signal } } = setup()
  const unrelated = [
    '{"type":"context.append_loop_event","agentId":"main","event":{"type":"tool.result","data":invalid',
    '{"type":"context.append_loop_event","agentId":"main","event":{"type":"step.begin","data":invalid',
    '{"type":"context.append_loop_event","agentId":"child","event":{"type":"step.end","data":invalid',
    '{"type":"usage.record","agentId":"child",invalid',
    '{"type":"turn.ended","agentId":"child",invalid',
    JSON.stringify({ type: 'message', text: step(1234, 1) }),
    step(111, 111, 111, {}, 'child'),
  ].join('\n')
  const header = unrelated + record(11, 5)
  writeFileSync(file, header + 'x'.repeat(65524 - Buffer.byteLength(header)) + '\n' + step(11, 310) + end(4000, 20_000))
  expect(await meter.read(root, session, signal, 0)).toEqual({ input: 20, output: 11, cached: 5, decodeMs: 310 })
  renameSync(file, file + '.old')
  writeFileSync(file, record(11, 5) + step(11, 310) + end(4000, 20_000) + record(8, 4) + step(8, 400) + end(5000, 8300))
  expect(await meter.read(root, session, signal, 11)).toEqual({ input: 39, output: 19, cached: 9 })
})

it('does not substitute another directory, session, symlink, malformed report or expired request', async () => {
  const { file, read, root, session, meter, controller } = setup()
  writeFileSync(file, record(5, 30) + record(4, -2))
  expect(await read()).toBeUndefined()
  writeFileSync(file, record(5, 30))
  expect(await meter.read(root, '../' + session, controller.signal)).toBeUndefined()
  expect(await meter.read(root + '1', session, controller.signal)).toBeUndefined()
  expect(await read()).toMatchObject({ cached: 30 })
  rmSync(file)
  writeFileSync(file + '-other', record(45, 7))
  symlinkSync(file + '-other', file)
  expect(await read()).toBeUndefined()
  controller.abort()
  expect(await read()).toBeUndefined()
})

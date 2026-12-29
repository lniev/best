import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalCall } from '../../../../../../src/modules/agent/mcp/device/approval.js';
import { fixture } from './device.fixture.js';

afterEach(() => vi.useRealTimers());

async function start(running = async (_signal: AbortSignal) => {}) {
  vi.useFakeTimers();
  const frames: unknown[][] = [];
  const parent = new AbortController();
  const waiting = vi.fn();
  const hooks = { waiting, running: vi.fn(running) };
  const { request } = fixture('tls://localhost:4444');
  const { callId } = request;
  const call = new ApprovalCall(
    callId,
    parent.signal,
    hooks,
    async () => true,
    (...frame) => frames.push(frame),
  );
  const outcome = call.run(request);
  await vi.advanceTimersByTimeAsync(0);
  const challenge = frames[0][3];
  const send = (
    step: string,
    phase = 'invoke',
    key = challenge,
    stamp = Date.now(),
  ) => call.accept('stage', [callId, key, phase, step, stamp]);
  return { call, callId, parent, hooks, frames, challenge, send, outcome };
}

it('only pauses when a native prompt is shown and never replenishes the active budget', async () => {
  const s = await start();
  await vi.advanceTimersByTimeAsync(6000);
  s.send('wait');
  await vi.advanceTimersByTimeAsync(12_000);
  s.send('resume');
  s.send('approved');
  await vi.advanceTimersByTimeAsync(0);
  expect(s.frames[1][0]).toBe('confirmed');
  await vi.advanceTimersByTimeAsync(54_001);
  expect(await s.outcome).toMatchObject({ reason: 'timeout' });
  expect(s.hooks.waiting.mock.calls).toEqual([
    ['invoke', true],
    ['invoke', false],
  ]);
  expect(s.hooks.running).toHaveBeenCalledTimes(1);
});

it.each(['invoke', 'release'])(
  'ends %s after at most thirty seconds and balances hooks',
  async (phase) => {
    const s = await start();
    if (phase === 'invoke') s.send('wait');
    else {
      s.send('wait');
      await vi.advanceTimersByTimeAsync(15_000);
      s.send('resume');
      s.send('approved');
      await vi.advanceTimersByTimeAsync(0);
      const key = (s.frames[1][1] as unknown[])[3];
      s.send('wait', phase, key);
    }
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await s.outcome).toMatchObject({ reason: 'timeout' });
    expect(s.hooks.waiting.mock.calls.slice(-2)).toEqual([
      [phase, true],
      [phase, false],
    ]);
    expect(s.frames.at(-1)?.[0]).toBe('cancel');
  },
);
it.each([
  'resume',
  'approved',
  'duplicate',
  'wrong-phase',
  'late',
  'wrong-challenge',
  'result',
])('rejects invalid %s instead of advancing the phase', async (mode) => {
  const s = await start();
  if (mode === 'duplicate') s.send('wait');
  expect(() => {
    if (mode === 'duplicate') s.send('wait');
    else if (mode === 'wrong-phase') s.send('wait', 'release');
    else if (mode === 'wrong-challenge') s.send('wait', 'invoke', randomUUID());
    else if (mode === 'late')
      s.send('wait', 'invoke', s.challenge, Date.now() - 10_000);
    else if (mode === 'result')
      s.call.accept('reply', [
        s.challenge,
        { callId: s.callId, output: { cm: 125 } },
      ]);
    else s.send(mode);
  }).toThrow();
  s.parent.abort();
  expect(await s.outcome).toMatchObject({ reason: 'cancelled' });
  expect(s.hooks.running).not.toHaveBeenCalled();
});
it('never acknowledges a late running checkpoint after an abort', async () => {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => (resume = resolve));
  const s = await start(async () => gate);
  for (const step of ['wait', 'resume', 'approved']) s.send(step);
  await vi.advanceTimersByTimeAsync(0);
  expect(s.hooks.running).toHaveBeenCalledTimes(1);
  s.parent.abort();
  resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(await s.outcome).toMatchObject({ reason: 'cancelled' });
  expect(s.frames.map((frame) => frame[0])).toEqual(['invoke', 'cancel']);
});

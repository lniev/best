import { randomUUID } from 'node:crypto';
import type { PluginAppInvocation } from '@best/contracts';
import { AppReadAttempt } from '../../../../../src/modules/agent/plugin/plugin-app-evidence.js';
import { PluginReadRegistry } from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import type { PluginReadAccess } from '../../../../../src/modules/agent/plugin/plugin-read-binding.service.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import type { PinnedRead } from '../../../../../src/modules/agent/plugin/plugin-read-source.js';

function fixture() {
  const lifetime = new AbortController();
  const view = {
    login: { userId: 8, sessionId: randomUUID() },
    at: {
      installationId: randomUUID(),
      expectedVersion: 1,
      expectedRevisionId: randomUUID(),
    },
    viewId: 'month',
    signal: lifetime.signal,
    isCurrent: vi.fn(() => !lifetime.signal.aborted),
  };
  const link = {
    ref: 'events',
    linkId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    revision: 7,
  };
  const pin: PinnedRead = {
    ...link,
    at: {
      userId: 8,
      installationId: view.at.installationId,
      revisionId: view.at.expectedRevisionId,
      source: 'directory',
      pluginId: 'calendar',
      packageDigest: 'a'.repeat(64),
      version: 1,
    },
    bindingRef: 'calendar',
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    definitionHash: 'b'.repeat(64),
    bindingKey: 'c'.repeat(64),
  };
  const registry = new PluginReadRegistry();
  const attempt = new AppReadAttempt(view, randomUUID(), link);
  attempt.register(registry.register(view.login, pin, lifetime.signal));
  const invocation: PluginAppInvocation = {
    kind: 'app',
    connectionId: pin.connectionId,
    serviceId: pin.serviceId,
    revision: 7,
    toolId: pin.toolId,
    callId: randomUUID(),
    arguments: { day: 1 },
  };
  const current = vi.fn().mockResolvedValue({ pin });
  const access = {
    sidebarView: 'month',
    current,
  } as unknown as PluginReadAccess;
  const evidence = () => attempt.evidence({} as Tx, access);
  function waiting() {
    attempt.wait('editing');
    attempt.resume('editing');
    const approvalId = attempt.preview(invocation);
    attempt.wait('waiting');
    return {
      decision: 'allow' as const,
      phase: 'invoke' as const,
      requestId: attempt.requestId,
      approvalId,
      callId: invocation.callId,
    };
  }
  return {
    view,
    lifetime,
    link,
    pin,
    current,
    registry,
    attempt,
    invocation,
    waiting,
    evidence,
  };
}

beforeEach(() =>
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'],
  }),
);
afterEach(() => vi.useRealTimers());

describe('app view and decision evidence', () => {
  it('preserves the original deadline across editing and approval waits', () => {
    const { attempt, invocation } = fixture();
    vi.advanceTimersByTime(4000);
    attempt.wait('editing');
    vi.advanceTimersByTime(28000);
    attempt.resume('editing');
    vi.advanceTimersByTime(5000);
    const approvalId = attempt.preview(invocation);
    attempt.wait('waiting');
    vi.advanceTimersByTime(29000);
    attempt.claim({
      approvalId,
      requestId: attempt.requestId,
      phase: 'invoke',
      callId: invocation.callId,
      decision: 'allow',
    });
    vi.advanceTimersByTime(1001);
    expect(() => attempt.live()).toThrow();
  });
  it.each(['editing', 'waiting'])(
    'expires %s without a new request',
    (phase) => {
      const { attempt, waiting } = fixture();
      if (phase === 'editing') attempt.wait('editing');
      else waiting();
      vi.advanceTimersByTime(30000);
      expect(attempt.stop.signal.aborted).toBe(true);
    },
  );
  it('cannot extend a claimed approval by racing a duplicate at the end of its wait', () => {
    const { attempt, waiting } = fixture();
    const decision = waiting();
    vi.advanceTimersByTime(29995);
    attempt.claim(decision);
    expect(() => attempt.claim(decision)).toThrow();
    vi.advanceTimersByTime(6);
    expect(() => attempt.approve(decision)).toThrow();
  });
  it('rejects a decision that expired while rechecking the original permission', () => {
    const { attempt, waiting } = fixture();
    const decision = waiting();
    vi.advanceTimersByTime(29999);
    attempt.claim(decision);
    vi.advanceTimersByTime(2);
    expect(() => attempt.approve(decision)).toThrow();
  });
  it.each(['login', 'revision', 'view', 'closed', 'hidden', 'invalidation'])(
    'invalidates the whole pending operation on %s',
    (change) => {
      const f = fixture();
      const decision = f.waiting();
      if (change === 'login') f.view.login.sessionId = randomUUID();
      if (change === 'revision') f.view.at.expectedVersion++;
      if (change === 'view') f.view.viewId = 'other';
      if (change === 'closed') f.lifetime.abort();
      if (change === 'hidden') f.view.isCurrent.mockReturnValueOnce(false);
      if (change === 'invalidation')
        f.registry.invalidate([
          { kind: 'link', userId: 8, linkId: f.link.linkId },
        ]);
      expect(() => f.attempt.claim(decision)).toThrow();
      expect(f.attempt.stop.signal.aborted).toBe(true);
    },
  );
  it('rebuilds evidence from the locked target, original payload, decision and validated return', async () => {
    const f = fixture();
    const selected = await f.evidence();
    expect(selected.scope.call).toBeUndefined();
    const decision = f.waiting();
    const original = await f.evidence();
    f.invocation.arguments.day = 7;
    const copy = f.attempt.claim(decision);
    expect(copy.arguments).toEqual({ day: 1 });
    expect((await f.evidence()).stage).toBe('selected');
    f.attempt.approve(decision);
    const invoked = await f.evidence();
    expect(invoked.stage).toBe('invoked');
    expect(invoked.scope.call).toEqual(original.scope.call);
    expect(() =>
      f.attempt.received({ callId: randomUUID(), output: {} }),
    ).toThrow();
    f.attempt.received({ callId: decision.callId, output: { day: 1 } });
    const returned = await f.evidence();
    expect(returned.stage).toBe('returned');
    expect(returned.scope.call?.outputHash).toMatch(/^[0-9a-f]{64}$/);
    f.current.mockResolvedValueOnce({
      pin: { ...f.pin, bindingKey: 'd'.repeat(64) },
    });
    await expect(f.evidence()).rejects.toThrow();
    expect(f.current).toHaveBeenLastCalledWith({}, f.link);
  });
  it('cannot turn a refusal into an approval or consume the same ID twice', () => {
    const f = fixture();
    const decision = f.waiting();
    f.attempt.claim({ ...decision, decision: 'deny' });
    expect(() => f.attempt.claim(decision)).toThrow();
    expect(() => f.attempt.approve(decision)).toThrow();
  });
});

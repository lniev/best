import { getEventListeners } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import type { AuthLogin } from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import { CloudComputerBroker } from '../../../../../src/modules/agent/computer-use/broker.js';

const key = (): string => randomBytes(32).toString('base64url');
const device = () => ({ id: randomUUID(), name: 'Mac mini' });
const action = { action: 'windows' as const, app: 'Finder' };
const login: AuthLogin = { userId: 1, sessionId: 's1' };
const idle = { job: null, activeAssistantId: null };
const listeners = (s: AbortSignal) => getEventListeners(s, 'abort').length;
const signal = () => new AbortController().signal;

describe('CloudComputerBroker', () => {
  let broker: CloudComputerBroker;
  let conn: ReturnType<typeof register>;

  beforeEach(() => {
    vi.useFakeTimers();
    broker = new CloudComputerBroker();
    conn = register();
  });
  afterEach(() => {
    broker.onModuleDestroy();
    vi.useRealTimers();
  });

  function register(who = login, d = device(), k = key(), cb = vi.fn()) {
    broker.register(who, d, k, cb);
    return { who, d, k, cb };
  }
  const open = (
    c = conn,
    s = signal(),
    ids = { conversationId: randomUUID(), assistantId: randomUUID() },
  ) => ({
    ...ids,
    s,
    turn: broker.open(
      c.who.userId,
      c.d.id,
      ids.conversationId,
      ids.assistantId,
      s,
    ),
  });
  const poll = (c = conn, s = signal()) => broker.poll(c.who, c.d.id, c.k, s);
  const invoke = (turn: ReturnType<typeof open>['turn'], s = signal()) =>
    turn.invoke(action, s);
  const reply = (jobId: string, assistantId: string, text: string, c = conn) =>
    broker.reply(c.who, c.d.id, c.k, {
      id: jobId,
      assistantId,
      result: { ok: true, text },
    });

  it('keeps native, browser and file actions separated across paired sessions', async () => {
    const paired = { ...device(), kind: 'browser' as const };
    const browser = register(login, paired);
    const host = open();
    const page = open(browser);
    expect(page.turn.browser).toBe(true);
    for (const { turn } of [host, page])
      await expect(
        turn.invoke({ fileOp: 'search', query: '' }, signal()),
      ).rejects.toThrow();
    await expect(host.turn.invoke({ op: 'read' }, signal())).rejects.toThrow();
    await expect(page.turn.invoke(action, signal())).rejects.toThrow();
    const wait = poll(browser);
    const pending = page.turn.invoke({ op: 'read' }, signal());
    const job = (await wait).job!;
    expect(job.action).toEqual({ op: 'read' });
    expect(() =>
      broker.reply(login, conn.d.id, conn.k, {
        id: job.id,
        assistantId: job.assistantId,
        result: { ok: true, text: 'wrong device' },
      }),
    ).toThrow();
    broker.disconnect(login, browser.d.id, browser.k);
    await expect(pending).rejects.toThrow();
    expect(page.turn.signal.aborted).toBe(true);
    expect(host.turn.signal.aborted).toBe(false);
    host.turn.close();
  });

  it('binds the unlisted file channel once to the same login and conversation', async () => {
    const file = {
      ...device(),
      kind: 'project' as const,
      conversationId: randomUUID(),
    };
    const { id, conversationId } = file;
    const channel = register(login, file);
    expect(broker.list(login.userId).list).toEqual([conn.d]);
    expect(() => open(channel)).toThrow(BusinessException);
    expect(() =>
      broker.register(
        login,
        { ...file, conversationId: randomUUID() },
        channel.k,
        vi.fn(),
      ),
    ).toThrow();
    for (const who of [
      { ...login, userId: 2 },
      { ...login, sessionId: 'other' },
    ])
      expect(broker.claimProject(who, id, conversationId)).toBeUndefined();
    expect(broker.claimProject(login, id, randomUUID())).toBeUndefined();
    const claim = broker.claimProject(login, id, conversationId)!;
    expect(broker.claimProject(login, id, conversationId)).toBeUndefined();
    expect(() => claim.open(randomUUID(), randomUUID(), signal())).toThrow();
    const turn = claim.open(conversationId, randomUUID(), signal());
    expect(turn.project).toBe(true);
    await expect(turn.invoke(action, signal())).rejects.toThrow();
    await expect(turn.invoke({ op: 'read' }, signal())).rejects.toThrow();
    await expect(
      turn.invoke({ fileOp: 'read', path: '../file' }, signal()),
    ).rejects.toThrow();
    const read = turn.invoke(
      { fileOp: 'read', path: 'src/index.ts' },
      signal(),
    );
    const job = (await poll(channel)).job!;
    expect(() =>
      broker.reply(login, id, channel.k, {
        id: job.id,
        assistantId: job.assistantId,
        result: {
          ok: true,
          text: 'unexpected',
          image: { mimeType: 'image/png', data: 'YQ==' },
        },
      }),
    ).toThrow();
    reply(job.id, job.assistantId, 'content', channel);
    await expect(read).resolves.toEqual({ ok: true, text: 'content' });
    turn.close();
    expect(channel.cb).toHaveBeenCalledTimes(1);
    expect(broker.claimProject(login, id, conversationId)).toBeUndefined();
    const fresh = register(login, file);
    expect(() => claim.open(conversationId, randomUUID(), signal())).toThrow();
    claim.close();
    expect(fresh.cb).not.toHaveBeenCalled();
  });

  it('caps devices at 12, validates login and refuses foreign replacement', () => {
    for (let i = 1; i < 12; i++) register();
    expect(broker.list(1).list).toHaveLength(12);
    expect(broker.list(2).list).toEqual([]);
    expect(broker.list(0).list).toEqual([]);
    expect(() => register()).toThrow(BusinessException);
    for (const bad of ['1', 0, -1, 1.5, NaN]) {
      expect(() =>
        register({ userId: bad, sessionId: 's1' } as unknown as AuthLogin),
      ).toThrow(BusinessException);
    }
    expect(() =>
      register({ userId: 1, sessionId: 's2' }, conn.d, conn.k),
    ).toThrow(BusinessException);
    expect(() =>
      register({ userId: 2, sessionId: 's1' }, conn.d, conn.k),
    ).toThrow(BusinessException);
    expect(() => register(login, conn.d, key())).toThrow(BusinessException);
    expect(() =>
      broker.open(2, conn.d.id, randomUUID(), randomUUID(), signal()),
    ).toThrow(BusinessException);
    expect(() => broker.disconnect(login, conn.d.id, key())).toThrow(
      BusinessException,
    );
    expect(() => poll({ ...conn, k: key() })).toThrow(BusinessException);
    expect(() =>
      poll({ ...conn, who: { userId: 1, sessionId: 'bad' } }),
    ).toThrow(BusinessException);
  });

  it('re-registering renews the 18s lease and fires the first onDisconnect once', () => {
    vi.advanceTimersByTime(15_000);
    const extraWatcher = vi.fn();
    broker.register(conn.who, conn.d, conn.k, extraWatcher);
    vi.advanceTimersByTime(17_000);
    expect(broker.list(1).list).toHaveLength(1);
    expect(conn.cb).not.toHaveBeenCalled();
    expect(extraWatcher).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(conn.cb).toHaveBeenCalledTimes(1);
    expect(broker.list(1).list).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('locks a device per turn and keeps old closes away from reopened turns', async () => {
    const first = open();
    expect(() => open()).toThrow(BusinessException);
    const second = register();
    const ids = {
      conversationId: first.conversationId,
      assistantId: first.assistantId,
    };
    expect(() => open(second, signal(), ids)).toThrow(BusinessException);
    first.turn.close();
    first.turn.close();
    expect(first.turn.signal.aborted).toBe(false);
    const next = open(conn, signal(), ids);
    first.turn.close();
    await expect(invoke(first.turn)).rejects.toBeInstanceOf(BusinessException);
    expect(next.turn.signal.aborted).toBe(false);
    const pending = poll();
    const run = invoke(next.turn);
    const delivered = await pending;
    reply(delivered.job!.id, next.assistantId, 'done');
    await expect(run).resolves.toEqual({ ok: true, text: 'done' });
    next.turn.close();
    expect(next.turn.signal.aborted).toBe(false);
  });

  it('delivers one action to a waiting poll and rejects bad replies', async () => {
    const waiting = poll();
    await expect(poll()).rejects.toBeInstanceOf(BusinessException);
    const { turn, assistantId } = open();
    const run = invoke(turn);
    const delivered = await waiting;
    expect(delivered.job?.action).toEqual(action);
    expect(delivered.activeAssistantId).toBe(assistantId);
    await expect(invoke(turn)).rejects.toBeInstanceOf(BusinessException);
    const id = delivered.job!.id;
    expect(() => reply(id, assistantId, 'x', { ...conn, k: key() })).toThrow(
      BusinessException,
    );
    expect(() => reply(id, randomUUID(), 'x')).toThrow(BusinessException);
    reply(id, assistantId, 'done');
    await expect(run).resolves.toEqual({ ok: true, text: 'done' });
    expect(() => reply(id, assistantId, 'again')).toThrow(BusinessException);
    const woken = poll();
    turn.close();
    await expect(woken).resolves.toEqual(idle);
  });

  it('releases the device and leaves no abort listeners when cancelled before the first invoke', async () => {
    const parent = new AbortController();
    const { turn } = open(conn, parent.signal);
    const pending = poll();
    parent.abort();
    expect(turn.signal.aborted).toBe(true);
    await expect(pending).resolves.toEqual(idle);
    await expect(invoke(turn)).rejects.toBeInstanceOf(BusinessException);
    const next = open();
    next.turn.close();
    expect(listeners(parent.signal)).toBe(0);
  });

  it.each([
    'disconnect',
    'turnAbort',
    'jobAbort',
    'pollAbort',
    'close',
    'cancel',
    'shutdown',
  ] as const)('cleans up an unfinished job on %s', async (how) => {
    const turnAbort = new AbortController();
    const jobAbort = new AbortController();
    const pollAbort = new AbortController();
    const { turn, assistantId } = open(conn, turnAbort.signal);
    const failed = expect(invoke(turn, jobAbort.signal)).rejects.toBeInstanceOf(
      BusinessException,
    );
    const first = await poll();
    const waiting = poll(conn, pollAbort.signal);
    switch (how) {
      case 'disconnect':
        broker.disconnect(conn.who, conn.d.id, conn.k);
        break;
      case 'turnAbort':
        turnAbort.abort();
        break;
      case 'jobAbort':
        jobAbort.abort();
        break;
      case 'pollAbort':
        pollAbort.abort();
        break;
      case 'close':
        expect(() => turn.close()).not.toThrow();
        break;
      case 'cancel':
        broker.cancel(conn.who, conn.d.id, conn.k, assistantId);
        break;
      case 'shutdown':
        broker.onModuleDestroy();
        break;
    }
    await failed;
    expect(turn.signal.aborted).toBe(true);
    await expect(waiting).resolves.toEqual(idle);
    if (broker.list(1).list.length > 0)
      broker.disconnect(conn.who, conn.d.id, conn.k);
    expect(vi.getTimerCount()).toBe(0);
    for (const x of [turnAbort.signal, jobAbort.signal, pollAbort.signal]) {
      expect(listeners(x)).toBe(0);
    }
    expect(() => reply(first.job!.id, assistantId, 'late')).toThrow(
      BusinessException,
    );
  });

  it('keeps the lease alive with heartbeats and times out at 125s from invoke', async () => {
    const { turn, assistantId } = open();
    const failed = expect(invoke(turn)).rejects.toBeInstanceOf(
      BusinessException,
    );
    vi.advanceTimersByTime(5_000);
    const delivered = await poll();
    expect(delivered.job).not.toBeNull();
    const active = { job: null, activeAssistantId: assistantId };
    for (let i = 0; i < 11; i++) {
      const beat = poll();
      vi.advanceTimersByTime(10_000);
      await expect(beat).resolves.toEqual(active);
    }
    const last = poll();
    vi.advanceTimersByTime(9_999);
    await expect(last).resolves.toEqual(active);
    expect(turn.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(turn.signal.aborted).toBe(true);
    await failed;
    expect(() => reply(delivered.job!.id, assistantId, 'late')).toThrow(
      BusinessException,
    );
  });

  it('aborts work 18s after the last poll and isolates the reconnected round', async () => {
    const { turn, assistantId } = open();
    const failed = expect(invoke(turn)).rejects.toBeInstanceOf(
      BusinessException,
    );
    const first = await poll();
    vi.advanceTimersByTime(18_000);
    await failed;
    expect(turn.signal.aborted).toBe(true);
    expect(conn.cb).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const next = register(login, conn.d);
    const round = open(next);
    const pending = poll(next);
    const job = invoke(round.turn);
    const second = await pending;
    expect(() =>
      reply(second.job!.id, round.assistantId, 'stale', conn),
    ).toThrow(BusinessException);
    expect(() => reply(first.job!.id, assistantId, 'stale', next)).toThrow(
      BusinessException,
    );
    expect(() => reply(second.job!.id, assistantId, 'stale', next)).toThrow(
      BusinessException,
    );
    await expect(invoke(turn)).rejects.toBeInstanceOf(BusinessException);
    reply(second.job!.id, round.assistantId, 'fresh', next);
    await expect(job).resolves.toEqual({ ok: true, text: 'fresh' });
    expect(first.job).not.toBeNull();
  });
});

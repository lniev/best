import { Logger } from '@nestjs/common';
import { ReadToolRegistry } from '../../../../../src/modules/agent/tool/read-gateway.js';
import {
  alias,
  answer,
  call,
  fixture,
  id,
  ref,
} from '../runtime/read-session.fixture.js';

const request = call(alias, { sample: 'valid' });

describe('scoped read permissions and durable result boundary', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('overlaps independent authorized providers and preserves both tool proofs', async () => {
    const second = 'skill_tool_other_v1';
    const f = fixture(
      [request[0], ...call(second, { sample: 'valid' }, 'q2')],
      answer(),
    );
    const otherId = 'test.other@1';
    f.activation.requires.push(otherId);
    let readers = 0;
    let bothStarted!: () => void;
    const shared = new Promise<void>((ready) => {
      bothStarted = ready;
    });
    f.query.mockImplementation(async () => {
      if (++readers === 2) bothStarted();
      await shared;
      return { ok: true, data: { synthetic: 'success' } };
    });
    const providers = new ReadToolRegistry([
      f.provider,
      { ...f.provider, id: otherId, alias: second, name: 'Other' },
    ]);
    let recording = false;
    f.recordCall.mockImplementation(async () => {
      if (recording) throw Error('stale history compare-and-swap');
      recording = true;
      await new Promise<void>((resolve) => setImmediate(resolve));
      recording = false;
    });
    const events = await f.run({ activities: true }, providers);
    expect(events.at(-1)?.type).toBe('finish');
    expect(f.query).toHaveBeenCalledTimes(2);
    expect(f.recordCall.mock.calls.map(([pair]) => pair.callId).sort()).toEqual(
      ['q1', 'q2'],
    );
    // The skill itself also emits its running/completed pair.
    const ids = f.recordCall.mock.calls.map(([pair]) => pair.activityId);
    expect(new Set(ids).size).toBe(2);
    for (const activityId of ids) {
      expect(
        events.flatMap((event) =>
          event.type === 'activity' && event.part.id === activityId
            ? [event.part.data.status]
            : [],
        ),
      ).toEqual(['running', 'completed']);
    }
  });
  it('keeps the catalog account-scoped and rejects ambiguous names at registration', async () => {
    const f = fixture();
    expect(f.registry.registeredAlias(id)).toBe(alias);
    expect(f.registry.registeredAlias('test.read@2')).toBeUndefined();
    expect(new ReadToolRegistry().registeredAlias(id)).toBeUndefined();
    const source = { ...f.provider };
    const registered = new ReadToolRegistry([source]);
    source.alias = 'skill_tool_changed';
    expect(registered.registeredAlias(id)).toBe(alias);
    expect(await f.registry.list(17)).toEqual({
      list: [
        {
          id,
          name: 'Synthetic',
          description: 'Read a test value.',
          effect: 'read',
          status: 'available',
        },
      ],
    });
    expect(await f.registry.list(18)).toEqual({ list: [] });
    expect(f.query).not.toHaveBeenCalled();
    for (const conflicting of [
      { ...f.provider, id: 'other.read@1' },
      { ...f.provider, alias: 'skill_tool_another' },
      { ...f.provider, id: 'other.read@1', alias: 'read_skill' },
      { ...f.provider, id: 'unversioned', alias: 'skill_tool_other' },
    ])
      expect(() => new ReadToolRegistry([f.provider, conflicting])).toThrow(
        'tool-invalid',
      );
  });
  it('does not declare other installed providers or inspect unrelated capabilities', async () => {
    const f = fixture(answer());
    const inspect = vi.fn(async () => 'available' as const);
    const registry = new ReadToolRegistry([
      f.provider,
      {
        ...f.provider,
        id: 'test.unused@2',
        alias: 'skill_tool_unrelated',
        inspect,
      },
    ]);
    f.activation.referencePaths = [];
    await f.run({}, registry);
    expect(f.names()).toEqual([[alias]]);
    expect(inspect).not.toHaveBeenCalled();
    expect(f.recordCall).not.toHaveBeenCalled();
  });
  it('uses the freshly checked grant, writes the exact pair and rechecks before the next model step', async () => {
    const f = fixture(request, answer());
    const current = { opaque: 'invisible' };
    f.check
      .mockResolvedValueOnce({
        ok: true,
        grant: f.grant,
        bindingKey: f.bindingKey,
      })
      .mockResolvedValueOnce({
        ok: true,
        grant: current,
        bindingKey: f.bindingKey,
      });
    expect((await f.run()).at(-1)?.type).toBe('finish');
    expect(f.query).toHaveBeenCalledExactlyOnceWith(
      current,
      { sample: 'valid' },
      expect.any(AbortSignal),
    );
    expect(f.check).toHaveBeenCalledTimes(4);
    expect(f.canUseTool).toHaveBeenCalledWith(ref, id, expect.any(AbortSignal));
    expect(f.check.mock.calls[1][0]).toEqual({
      identity: {
        userId: 17,
        conversationId: f.input.conversationId,
        assistantId: f.input.assistantId,
      },
      skill: ref,
      id,
      reference: f.input.reference,
    });
    const result = JSON.stringify({
      ok: true,
      data: { synthetic: 'restricted-marker' },
    });
    expect(f.recordCall).toHaveBeenCalledExactlyOnceWith(
      {
        id,
        name: alias,
        skill: ref,
        bindingKey: f.bindingKey,
        status: 'ok',
        callId: 'q1',
        args: { sample: 'valid' },
        result,
      },
      expect.any(AbortSignal),
    );
    expect(f.streamStep.mock.calls[1][0].messages).toContainEqual({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'q1',
          toolName: alias,
          output: { type: 'text', value: result },
        },
      ],
    });
    expect(f.refresh.mock.invocationCallOrder[1]).toBeGreaterThan(
      f.recordCall.mock.invocationCallOrder[0],
    );
    expect(f.refresh.mock.invocationCallOrder[1]).toBeGreaterThan(
      f.check.mock.invocationCallOrder[3],
    );
    expect(f.refresh.mock.invocationCallOrder[1]).toBeLessThan(
      f.streamStep.mock.invocationCallOrder[1],
    );
    expect(f.messages(1)).not.toMatch(/synthetic-private-binding|invisible/);
  });
  it('pairs a correctable failure without weakening duplicate detection', async () => {
    const f = fixture(
      call(alias, { sample: 'adjust' }),
      call(alias, { sample: 'valid' }, 'q2'),
      answer(),
    );
    expect((await f.run()).at(-1)?.type).toBe('finish');
    expect(f.recordCall.mock.calls.map(([c]) => c.status)).toEqual([
      'invalid',
      'ok',
    ]);
    expect(f.messages(1)).toContain('Correct the business parameters');
    const duplicate = fixture(
      call(alias, { sample: 'adjust' }),
      call(alias, { sample: 'adjust' }),
    );
    expect((await duplicate.run()).at(-1)).toMatchObject({
      type: 'error',
      reason: 'tool-duplicate',
    });
    expect(duplicate.query).toHaveBeenCalledOnce();
  });
  it('does not deliver or checkpoint a value while the write is pending or after its rejection', async () => {
    const f = fixture(request, answer());
    let reject!: (reason: Error) => void;
    let notify!: () => void;
    const started = new Promise<void>((resolve) => {
      notify = resolve;
    });
    f.recordCall.mockImplementationOnce(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
          notify();
        }),
    );
    const events = f.run();
    await started;
    expect(f.streamStep).toHaveBeenCalledOnce();
    expect(await f.saved()).not.toContain('restricted-marker');
    reject(Error('private reason'));
    const all = await events;
    expect(all.at(-1)).toMatchObject({ type: 'error', reason: 'tool-denied' });
    expect(all.map((event) => event.type)).not.toContain('tool-result');
    expect(f.streamStep).toHaveBeenCalledOnce();
    expect(await f.saved()).not.toContain('restricted-marker');
    expect(JSON.stringify(all)).not.toContain('private reason');
  });
  it('propagates cancellation through a stuck proof write and discards its result', async () => {
    const f = fixture(request);
    f.recordCall.mockImplementationOnce(() => {
      f.controller.abort();
      return new Promise(() => {});
    });
    expect((await f.run()).at(-1)).toEqual({ type: 'abort' });
    expect(f.recordCall.mock.calls[0][1].aborted).toBe(true);
    expect(await f.saved()).not.toContain('restricted-marker');
  });
  it('rejects a cross-account request and any user-supplied identity without dispatch', async () => {
    const f = fixture(request, call(alias, { sample: 'valid', userId: 17 }));
    expect((await f.run({ userId: 18 })).at(-1)).toMatchObject({
      type: 'error',
      reason: 'tool-denied',
    });
    expect(
      (await f.run({ assistantId: crypto.randomUUID() })).at(-1),
    ).toMatchObject({ type: 'error', reason: 'tool-invalid' });
    expect(f.query).not.toHaveBeenCalled();
    expect(f.recordCall).not.toHaveBeenCalled();
  });
  it.each(['revision', 'mapping', 'during-query'])(
    'rechecks %s and records only a fixed denial',
    async (mode) => {
      const f = fixture(request, answer());
      if (mode === 'revision')
        f.canUseTool.mockResolvedValueOnce(true).mockResolvedValue(false);
      if (mode === 'mapping')
        f.check
          .mockResolvedValueOnce({
            ok: true,
            bindingKey: f.bindingKey,
            grant: f.grant,
          })
          .mockResolvedValue({
            ok: true,
            bindingKey: 'changed',
            grant: f.grant,
          });
      if (mode === 'during-query')
        f.query.mockImplementationOnce(async () => {
          f.check.mockResolvedValue({ ok: false, reason: 'denied' });
          return { ok: true, data: { synthetic: 'restricted-marker' } };
        });
      expect((await f.run()).at(-1)?.type).toBe('finish');
      expect(f.recordCall.mock.calls[0][0]).toMatchObject({
        status: 'denied',
        bindingKey: f.bindingKey,
      });
      expect(f.query).toHaveBeenCalledTimes(mode === 'during-query' ? 1 : 0);
      expect(f.messages(1)).not.toContain('restricted-marker');
      expect(f.names()[1]).not.toContain(alias);
    },
  );
  it.each(['history', 'binding'])(
    'blocks the next model on revoked %s permissions',
    async (mode) => {
      const f = fixture(request, answer());
      f.recordCall.mockImplementationOnce(async () => {
        if (mode === 'history')
          f.refresh.mockRejectedValueOnce(Error('private'));
        else f.check.mockResolvedValue({ ok: false, reason: 'denied' });
      });
      expect((await f.run()).at(-1)).toMatchObject({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(f.streamStep).toHaveBeenCalledOnce();
    },
  );
  it('never records unvalidated output as a success and pages oversized output', async () => {
    const f = fixture(request, answer(), request, answer());
    const long = 'z'.repeat(25_000);
    f.query
      .mockResolvedValueOnce({
        ok: true,
        data: { synthetic: 'bad', extra: 'private' },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { synthetic: long },
      });
    expect((await f.run()).at(-1)?.type).toBe('finish');
    expect(f.recordCall.mock.calls[0][0].status).toBe('unavailable');
    expect(f.recordCall.mock.calls[0][0].result).not.toContain('private');
    expect(
      (await f.run({ assistantId: crypto.randomUUID() })).at(-1),
    ).toMatchObject({ type: 'finish' });
    expect(f.recordCall).toHaveBeenCalledTimes(2);
    expect(f.recordCall.mock.calls[1][0].result).toContain('truncated');
    expect(f.recordCall.mock.calls[1][0].result).not.toContain(long);
  });
  it('returns a paired timeout, cancels the provider signal and never retries it', async () => {
    vi.useFakeTimers();
    const f = fixture(request, answer());
    let notify!: () => void;
    const started = new Promise<void>((resolve) => {
      notify = resolve;
    });
    f.query.mockImplementationOnce(() => {
      notify();
      return new Promise(() => {});
    });
    const events = f.run();
    await started;
    await vi.advanceTimersByTimeAsync(5001);
    expect((await events).at(-1)?.type).toBe('finish');
    expect(f.query.mock.calls[0][2].aborted).toBe(true);
    expect(f.recordCall.mock.calls[0][0].status).toBe('timeout');
    expect(f.query).toHaveBeenCalledOnce();
  });
});

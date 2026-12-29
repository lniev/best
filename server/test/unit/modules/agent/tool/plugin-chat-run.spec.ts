import { randomUUID } from 'node:crypto';
import type { ChatActivityPart } from '@best/contracts';
import {
  PluginChatRun,
  type PluginGeneration,
} from '../../../../../src/modules/agent/tool/plugin-chat-run.js';
import type { ChatApprovals } from '../../../../../src/modules/agent/mcp/approval/plugin-approval.service.js';
import type { ModelStepInput } from '../../../../../src/modules/agent/model/model.service.js';

function setup(value = 'released') {
  const stop = new AbortController();
  const signal = stop.signal;
  const session = {
    userId: 9,
    sessionId: randomUUID(),
    domains: [],
    signal,
    assertCurrent: vi.fn(),
    assertLive: vi.fn(),
  };
  const reference = {
    id: randomUUID(),
    providerId: 'test',
    modelKey: 'synthetic',
    maxOutputTokens: 100,
  };
  const call = {
    name: 'read_only',
    callId: 'graph-1',
    args: { day: 5 },
    result: JSON.stringify({ ok: true, data: { value } }),
  };
  const activity: ChatActivityPart = {
    id: randomUUID(),
    type: 'data-activity',
    data: {
      kind: 'mcp',
      service: 'Work',
      name: 'read',
      connection: 'remote',
      status: 'completed',
    },
  };
  const delivery = vi.fn();
  const beforeModel = vi.fn(async () => delivery);
  const close = vi.fn();
  const select = vi.fn();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const revoke = vi.fn(() => stop.abort());
  const run = new PluginChatRun(
    { reference, select } as unknown as PluginGeneration,
    { beforeModel, close } as unknown as ChatApprovals,
    session,
    signal,
    revoke,
  );
  const messages: ModelStepInput['messages'] = [
    { role: 'user', content: 'question' },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolName: call.name,
          toolCallId: call.callId,
          input: call.args,
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolName: call.name,
          toolCallId: call.callId,
          output: { type: 'text', value: '{"redacted":true}' },
        },
      ],
    },
  ];
  const request = { reference, messages, signal, tools: [] };
  const wire = [
    { role: 'user', content: 'question' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          type: 'function',
          id: call.callId,
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    },
    { role: 'tool', tool_call_id: call.callId, content: call.result },
  ];
  const stage = () => {
    run.stage(call, activity.id);
    expect(run.hold(activity)).toBe(true);
    return run.step(request, refresh);
  };
  return {
    run,
    stage,
    call,
    activity,
    request,
    reference,
    wire,
    signal,
    stop,
    session,
    delivery,
    beforeModel,
    refresh,
    close,
    select,
    revoke,
  };
}
describe('turn-bound MCP delivery', () => {
  it('substitutes one recorded pair for one request only and withholds completion until consumption', async () => {
    const f = setup();
    const step = f.stage();
    expect(JSON.stringify(f.request.messages)).not.toContain('released');
    expect(JSON.stringify(step.messages)).toContain('released');
    expect(f.run.ready()).toEqual([]);
    const commit = await step.beforeSend!(f.reference, f.wire, f.signal);
    expect(f.beforeModel).toHaveBeenCalledWith(f.reference, [f.call], f.signal);
    expect(f.run.ready()).toEqual([]);
    commit();
    expect(f.delivery).toHaveBeenCalledTimes(1);
    expect(f.run.ready()).toEqual([f.activity]);
    expect(f.run.ready()).toEqual([]);
    expect(() => commit()).toThrow();
    expect(() => f.run.stage(f.call, randomUUID())).toThrow();
    await expect(
      step.beforeSend!(f.reference, f.wire, f.signal),
    ).rejects.toThrow();
    const next = f.run.step(f.request, f.refresh);
    expect(next.messages).toEqual(f.request.messages.slice(0, 1));
    const noResult = await next.beforeSend!(
      f.reference,
      f.wire.slice(0, 1),
      f.signal,
    );
    noResult();
    expect(f.beforeModel).toHaveBeenCalledTimes(1);
    f.run.assertComplete();
  });
  it('denies changed target, argument, output, missing and repeated pairs before reserving delivery', async () => {
    for (const key of [
      'reference',
      'question',
      'arguments',
      'output',
      'missing',
      'extra',
    ]) {
      const f = setup(),
        step = f.stage();
      const wire = structuredClone(f.wire);
      const reference = { ...f.reference };
      if (key === 'reference') reference.modelKey = 'other';
      if (key === 'question') wire[0].content = 'other';
      if (key === 'arguments') wire[1].tool_calls![0].function.arguments = '{}';
      if (key === 'output') wire[2].content = '{}';
      if (key === 'missing') wire.pop();
      if (key === 'extra') wire.push(wire[2]);
      await expect(
        step.beforeSend!(reference, wire, f.signal),
      ).rejects.toThrow();
      expect(f.beforeModel).not.toHaveBeenCalled();
      expect(f.run.ready()).toEqual([]);
    }
  });
  it('does not reuse a different owner with the same graph call ID', async () => {
    const f = setup('alpha'),
      other = setup('beta');
    const a = f.stage(),
      b = other.stage();
    await expect(
      a.beforeSend!(f.reference, other.wire, f.signal),
    ).rejects.toThrow();
    const commit = await b.beforeSend!(
      other.reference,
      other.wire,
      other.signal,
    );
    commit();
    expect(f.delivery).not.toHaveBeenCalled();
    expect(other.delivery).toHaveBeenCalledOnce();
  });
  it('rejects malformed graph pairs or unauthorized completion and does not send on a failed proof refresh', async () => {
    const f = setup();
    expect(() => f.run.hold(f.activity)).toThrow();
    f.run.stage(f.call, f.activity.id);
    expect(() =>
      f.run.step({ ...f.request, messages: [] }, f.refresh),
    ).toThrow();
    f.refresh.mockRejectedValue(new Error('stale'));
    const step = f.run.step(f.request, f.refresh);
    await expect(
      step.beforeSend!(f.reference, f.wire, f.signal),
    ).rejects.toThrow();
    expect(f.beforeModel).not.toHaveBeenCalled();
  });
  it('drops cancellation, late return and final synchronous refusal without publishing success', async () => {
    for (const cause of ['cancel', 'close', 'refused']) {
      const f = setup(),
        step = f.stage();
      const commit = await step.beforeSend!(f.reference, f.wire, f.signal);
      if (cause === 'cancel') f.stop.abort();
      if (cause === 'close') f.run.close();
      if (cause === 'refused')
        f.delivery.mockImplementation(() => {
          throw Error();
        });
      expect(() => commit()).toThrow();
      expect(() => commit()).toThrow();
      expect(f.run.ready()).toEqual([]);
      f.run.close();
      expect(f.close).toHaveBeenCalledTimes(1);
    }
  });
  it('cancels on original registration loss and rejects substituted bindings', async () => {
    const f = setup(),
      linkId = randomUUID(),
      revocation = new AbortController();
    const registration = {
      signal: revocation.signal,
      assertLive: vi.fn(),
      unregister: vi.fn(),
    };
    const selection = {
      scope: { pin: { linkId } },
      binding: { bindingKey: 'original' },
      registration,
    };
    const temporary = { ...registration, unregister: vi.fn() };
    f.select.mockResolvedValueOnce(selection).mockResolvedValueOnce({
      ...selection,
      registration: temporary,
      binding: { bindingKey: 'changed' },
    });
    const admitted = await f.run.select(linkId);
    await expect(f.run.verify(admitted, f.signal)).rejects.toThrow();
    expect(temporary.unregister).toHaveBeenCalledOnce();
    revocation.abort();
    expect(f.revoke).toHaveBeenCalledOnce();
    expect(() => f.run.step(f.request, f.refresh)).toThrow();
    f.run.close();
    f.run.close();
    expect(registration.unregister).toHaveBeenCalledOnce();
  });
  it('rejects substituted content over the real context budget before sending', () => {
    vi.stubEnv('BEST_MODEL_CONTEXT_WINDOWS_JSON', undefined);
    try {
      const f = setup('x'.repeat(100_000));
      expect(() => f.stage()).toThrow(
        expect.objectContaining({ reason: 'context-limit' }),
      );
      expect(f.beforeModel).not.toHaveBeenCalled();
      expect(f.delivery).not.toHaveBeenCalled();
      expect(JSON.stringify(f.request.messages)).not.toContain('xxxx');
      expect(f.run.ready()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

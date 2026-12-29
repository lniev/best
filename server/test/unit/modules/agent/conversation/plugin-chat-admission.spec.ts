import { randomUUID } from 'node:crypto';
import { ErrorCode, type SendPluginMessage } from '@best/contracts';
import {
  admitPluginTurn,
  type PluginChatServices,
} from '../../../../../src/modules/agent/conversation/plugin-chat-admission.js';
import { readPluginProof } from '../../../../../src/modules/agent/conversation/plugin-chat-proof.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';

function fixture() {
  const events: string[] = [];
  const stop = new AbortController();
  const signal = stop.signal;
  const login = { userId: 2, sessionId: randomUUID() };
  const session = {
    ...login,
    domains: [],
    signal,
    assertCurrent: vi.fn(),
    assertLive: vi.fn(),
  };
  const conversationId = randomUUID(),
    modelId = randomUUID();
  const link = {
    ref: 'days',
    linkId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    revision: 1,
  };
  const at = {
    installationId: randomUUID(),
    expectedRevisionId: randomUUID(),
    expectedVersion: 2,
  };
  const input: SendPluginMessage = {
    clientMessageId: randomUUID(),
    content: 'query',
    pluginSelection: { ...at, tools: [link] },
  };
  const pin = {
    ...link,
    bindingKey: 'a'.repeat(64),
    definitionHash: 'b'.repeat(64),
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    bindingRef: 'calendar',
    at: {
      userId: 2,
      installationId: at.installationId,
      revisionId: at.expectedRevisionId,
      version: 2,
      pluginId: 'calendar',
      packageDigest: 'c'.repeat(64),
      source: 'directory',
    },
  };
  const existing = vi.fn().mockResolvedValue(null);
  const findFirst = vi.fn().mockResolvedValue(null);
  const create = vi.fn(({ data }: { data: { role: string } }) => {
    events.push(data.role);
    return { id: randomUUID(), ...data };
  });
  const tx = {
    message: { findFirst, create },
    conversation: { update: vi.fn(() => events.push('update')) },
    $executeRaw: vi.fn(() => events.push('recover')),
  };
  const current = vi.fn((arg: unknown): { pin: typeof pin } | null => {
    expect(arg).toBe(tx);
    events.push('current');
    return { pin };
  });
  const access = {
    declaration: { chatTools: ['days'] },
    current,
    transaction: vi.fn(async (fn: (tx: Tx) => Promise<unknown>) => {
      events.push('catalog');
      const value = await fn(tx as unknown as Tx);
      events.push('commit');
      return value;
    }),
  };
  const prepare = vi.fn(() => {
    events.push('prepare');
    return access;
  });
  const beforeStart = vi.fn(() => events.push('available'));
  const services = {
    db: { message: { findFirst: existing } },
    models: {
      resolveModel: vi.fn(() => {
        events.push('model');
        return {
          id: modelId,
          providerId: 'provider',
          modelKey: 'key',
          maxOutputTokens: null,
        };
      }),
    },
    lockConversation: vi.fn((arg: unknown) => {
      expect(arg).toBe(tx);
      events.push('conversation');
      return { id: conversationId, modelId, title: '旧', now: new Date() };
    }),
    bindings: { prepare },
    beforeStart,
    skills: { bindSelection: vi.fn() },
    registry: { register: vi.fn() },
  };
  const context = { login, signal };
  const run = (body = input) =>
    admitPluginTurn(
      services as unknown as PluginChatServices,
      session,
      conversationId,
      body,
      context,
    );
  return {
    events,
    stop,
    session,
    context,
    conversationId,
    input,
    at,
    link,
    existing,
    modelId,
    models: services.models,
    update: tx.conversation.update,
    findFirst,
    create,
    current,
    access,
    prepare,
    beforeStart,
    run,
  };
}

describe('plugin chat admission', () => {
  it('binds a newly selected model to plugin evidence and rejects duplicate IDs targeting a different model', async () => {
    const f = fixture();
    const id = randomUUID();
    f.models.resolveModel.mockReturnValueOnce({
      id,
      providerId: 'provider',
      modelKey: 'new',
      maxOutputTokens: null,
    });
    const body = { ...f.input, modelId: id };
    const started = await f.run(body);
    if (started.kind !== 'started') throw new Error();
    expect(started.reference.id).toBe(id);
    expect(started.answer.modelId).toBe(id);
    expect(f.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          modelId: id,
          creationModelId: f.modelId,
        }),
      }),
    );
    f.existing.mockResolvedValue({
      ...started.answer,
      parent: {
        ...started.question,
        role: 'user',
        status: 'completed',
        clientMessageId: body.clientMessageId,
      },
      skillUse: null,
    });
    expect((await f.run(body)).kind).toBe('duplicate');
    await expect(f.run({ ...body, modelId: f.modelId })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(f.models.resolveModel).toHaveBeenCalledTimes(1);
  });
  it('uses the verified L8 transaction and snapshots the request before the first await', async () => {
    const f = fixture();
    const prior = structuredClone(f.input);
    const result = f.run();
    f.input.content = 'mutated';
    f.link.linkId = randomUUID();
    const started = await result;
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') throw new Error();
    expect(f.prepare).toHaveBeenCalledWith(
      f.session,
      f.at,
      expect.any(AbortSignal),
    );
    expect(f.events).toEqual([
      'prepare',
      'catalog',
      'conversation',
      'recover',
      'model',
      'current',
      'available',
      'user',
      'assistant',
      'update',
      'commit',
    ]);
    expect(started.question.content).toBe(prior.content);
    expect(started.answer.parentId).toBe(started.question.id);
    expect(readPluginProof(started.answer)?.admission.selection).toEqual(
      prior.pluginSelection,
    );
    expect(f.create.mock.calls[0][0].data).not.toHaveProperty('requestedMcp');
    await expect(
      started.select(prior.pluginSelection.tools[0].linkId, f.context.signal),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  });
  it('rejects legacy retry, client evidence and logical duplicates before lookup', async () => {
    const f = fixture();
    for (const patch of [
      { retryOf: randomUUID() },
      { source: 'direct' },
      { mcpSelection: { toolIds: [f.link.toolId] } },
    ]) {
      await expect(f.run({ ...f.input, ...patch })).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
      });
    }
    expect(f.existing).not.toHaveBeenCalled();
  });
  it('requires the matching live session and signal before preparation', async () => {
    const f = fixture();
    f.session.sessionId = randomUUID();
    await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    f.session.sessionId = f.context.login.sessionId;
    f.stop.abort();
    await expect(f.run()).rejects.toThrow();
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it('rejects a sidebar-only ref outside the transaction', async () => {
    const f = fixture();
    f.access.declaration.chatTools = [];
    await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(f.access.transaction).not.toHaveBeenCalled();
  });
  it('does not fall back from an unavailable link or a busy turn', async () => {
    const f = fixture();
    f.current.mockReturnValueOnce(null);
    await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    f.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'generating' });
    await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(f.current).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
  });
  it('rolls back before writing when the model provider is unavailable', async () => {
    const f = fixture();
    f.beforeStart.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    await expect(f.run()).rejects.toThrow('unavailable');
    expect(f.create).not.toHaveBeenCalled();
  });
  it('returns only a duplicate locator both before prepare and across the lock race', async () => {
    const f = fixture();
    const first = await f.run();
    if (first.kind !== 'started') throw new Error();
    const existing = {
      ...first.answer,
      parent: {
        ...first.question,
        role: 'user',
        status: 'completed',
        clientMessageId: f.input.clientMessageId,
      },
      skillUse: null,
    };
    f.existing.mockResolvedValueOnce(existing);
    f.findFirst.mockResolvedValueOnce(existing);
    const duplicate = { kind: 'duplicate', assistantId: first.answer.id };
    expect(await f.run()).toEqual(duplicate);
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(await f.run()).toEqual(duplicate);
    expect(f.beforeStart).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(2);
    f.existing.mockResolvedValue(existing);
    await expect(f.run({ ...f.input, content: 'new' })).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    existing.parent.content = 'new';
    await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  });
  it('refuses an old or incomplete proof for the same client ID', async () => {
    const f = fixture();
    for (const toolHistory of [null, { version: 2 }, { version: 3 }]) {
      f.existing.mockResolvedValueOnce({
        toolHistory,
        id: randomUUID(),
        mcpHistoryHash: null,
      });
      await expect(f.run()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    }
    expect(f.prepare).not.toHaveBeenCalled();
  });
  it('never retries an uncertain commit or returns a live handle after it', async () => {
    const f = fixture();
    const original = f.access.transaction.getMockImplementation()!;
    f.access.transaction.mockReset().mockImplementation(async (fn) => {
      await original(fn);
      throw new Error('uncertain');
    });
    await expect(f.run()).rejects.toThrow('uncertain');
    expect(f.access.transaction).toHaveBeenCalledTimes(1);
    expect(f.create).toHaveBeenCalledTimes(2);
  });
});

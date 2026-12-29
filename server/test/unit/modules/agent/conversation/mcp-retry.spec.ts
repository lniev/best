import { randomUUID } from 'node:crypto';
import type { ChatActivityEntry } from '@best/contracts';
import { compileTool, describeTool, publishTool } from '@best/mcp-client';
import { Prisma } from '../../../../../src/generated/prisma/client.js';
import { generationWriter } from '../../../../../src/modules/agent/conversation/generation.js';
import {
  interruptedActivity,
  needsReview,
  retryDigest,
  reviewRetry,
  retryStillCurrent,
} from '../../../../../src/modules/agent/conversation/mcp-retry.js';

const request = {
  login: { userId: 1, sessionId: randomUUID() },
  assistantId: randomUUID(),
  conversationId: randomUUID(),
  question: { id: randomUUID(), content: 'question' },
  reference: {
    id: randomUUID(),
    modelKey: 'key',
    providerId: 'provider',
    maxOutputTokens: 256,
  },
  selection: { toolIds: ['mcp.t' + randomUUID().replaceAll('-', '') + '@1'] },
};
const toolId = request.selection.toolIds[0];
const activityId = randomUUID();
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: { count: { type: 'integer' } },
  required: ['count'],
};
const raw = {
  name: 'Read',
  annotations: { readOnlyHint: true },
  inputSchema: schema,
  outputSchema: schema,
};
const discovered = compileTool(raw, raw.name)!;
const display = describeTool(publishTool(discovered));
function entry(
  status: 'pending' | 'running' | 'cancelled' | 'failed' | 'completed',
  connection: 'local' | 'remote' = 'remote',
): ChatActivityEntry {
  return {
    offset: 0,
    part: {
      id: activityId,
      type: 'data-activity',
      data: {
        kind: 'mcp',
        connection,
        name: 'Read',
        service: 'Service',
        status,
        inputCount: 1,
      },
    },
  };
}
const digest = retryDigest(request, activityId, 'stopped');
const row = {
  id: request.assistantId,
  modelId: null,
  role: 'assistant' as const,
  sequence: 2,
  status: 'stopped' as const,
  content: 'hidden',
  activities: [entry('cancelled')],
  mcpHistoryHash: null,
  parent: {
    ...request.question,
    requestedMcp: request.selection,
    attachmentMeta: null,
  },
  skillUse: null,
  toolHistory: { interruptedMcp: digest, previous: null, selectionCount: 1 },
  mcpSelections: [{ toolId, proof: 'x'.repeat(64) }],
};
const connection = { id: randomUUID(), serviceId: randomUUID(), revision: 3 };
function setup() {
  const latest = {
    ...structuredClone(row),
    conversation: { modelId: request.reference.id },
  };
  const look = vi.fn().mockResolvedValue(latest);
  const read = vi
    .fn()
    .mockImplementation(async (_conversation, _assistant, raw, entries) =>
      !raw && !entries.length ? { calls: [], sources: [] } : undefined,
    );
  const active = vi.fn().mockResolvedValue(true);
  const historyBinding = vi.fn().mockResolvedValue('scope');
  const resolve = vi.fn().mockResolvedValue({
    bindingKey: 'scope',
    definitionHash: discovered.definitionHash,
    wireName: discovered.wireName,
    protocolVersion: '2026-07-28',
    tool: {
      ...display,
      effect: 'read',
      status: 'available',
      id: toolId,
      connectionId: connection.id,
      serviceId: connection.serviceId,
      revision: connection.revision,
      transport: 'streamable-http',
    },
  });
  const deps = {
    db: {
      message: { findFirst: look },
      $transaction: vi.fn((fn) => fn({})),
      mcpConnection: {
        findFirst: vi.fn().mockResolvedValue({ id: connection.id }),
      },
    },
    sessions: { active },
    models: { resolveModel: vi.fn().mockResolvedValue(request.reference) },
    reader: { read },
    catalog: {
      resolve,
      historyBinding,
      definition: vi.fn().mockResolvedValue(discovered),
    },
  };
  const check = (login = request.login) =>
    reviewRetry(
      deps as unknown as Parameters<typeof reviewRetry>[0],
      login,
      request.conversationId,
      request.assistantId,
    );
  return { check, read, active, latest, look, historyBinding, resolve, deps };
}
describe('MCP retry after an interrupted approval', () => {
  it('stores only the before-dispatch boundary in the conditional terminal write', async () => {
    const execute = vi.fn().mockResolvedValue(1);
    const seal = vi.fn().mockReturnValue(digest);
    const writer = generationWriter(
      { $executeRaw: execute } as unknown as Prisma.TransactionClient,
      1,
      request.assistantId,
      seal,
    );
    expect(await writer.checkpoint('hidden', [entry('pending')])).toBe(true);
    expect(seal).not.toHaveBeenCalled();
    expect(await writer.finish('stopped', 'hidden', [entry('cancelled')])).toBe(
      true,
    );
    expect(seal).toHaveBeenCalledExactlyOnceWith(activityId, 'stopped');
    const fragment = execute.mock.calls[1][4] as Prisma.Sql;
    expect(fragment.values).toEqual([digest]);
    expect(fragment.sql).toContain('m.tool_history');
    expect(JSON.stringify(fragment)).not.toContain(request.login.sessionId);
    expect(await writer.finish('stopped', 'hidden', [entry('cancelled')])).toBe(
      false,
    );
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it('only marks the exact pending-to-terminal transition before any MCP dispatch', () => {
    expect(
      interruptedActivity([entry('pending')], [entry('failed')], 'failed'),
    ).toBe(activityId);
    for (const old of [
      [],
      [entry('running')],
      [entry('pending', 'local')],
      [entry('completed'), entry('pending')],
    ]) {
      expect(
        interruptedActivity(old, [entry('cancelled')], 'stopped'),
      ).toBeUndefined();
    }
    expect(
      interruptedActivity([entry('pending')], [entry('failed')], 'stopped'),
    ).toBeUndefined();
  });
  it('ties the marker to the login, question, original selection, model and attempt', () => {
    for (const changed of [
      { login: { ...request.login, sessionId: randomUUID() } },
      { assistantId: randomUUID() },
      { conversationId: randomUUID() },
      { question: { ...request.question, content: 'replacement' } },
      { selection: undefined },
      { reference: { ...request.reference, modelKey: 'different' } },
    ])
      expect(
        retryDigest({ ...request, ...changed }, activityId, 'stopped'),
      ).not.toBe(digest);
  });
  it('requires original direct selection, valid source, reviewed definition and fresh login', async () => {
    const { check, latest, historyBinding, resolve, active, deps } = setup();
    expect((await check())?.pending).toBe(true);
    expect(historyBinding).toHaveBeenCalledWith(
      { userId: 1 },
      {
        conversationId: request.conversationId,
        assistantId: request.assistantId,
      },
      toolId,
      { kind: 'direct' },
      expect.any(AbortSignal),
    );
    expect(
      await check({ ...request.login, sessionId: randomUUID() }),
    ).toBeUndefined();
    historyBinding.mockResolvedValueOnce(null);
    expect(await check()).toBeUndefined();
    resolve.mockResolvedValueOnce(null);
    expect(await check()).toBeUndefined();
    active.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await check()).toBeUndefined();
    expect(deps.catalog.definition).toHaveBeenCalledWith(
      { userId: 1 },
      toolId,
      'scope',
      expect.any(AbortSignal),
    );
    deps.catalog.definition.mockResolvedValueOnce(
      compileTool({ ...raw, description: 'updated' }, raw.name),
    );
    expect(await check()).toBeUndefined();
    deps.catalog.definition.mockResolvedValueOnce(null);
    expect(await check()).toBeUndefined();
    latest.mcpSelections = [];
    expect(await check()).toBeUndefined();
  });
  it('rejects lost prior proof, an unmarked cancellation and a stale latest attempt', async () => {
    const { read, look, check, latest } = setup();
    read.mockResolvedValueOnce(undefined);
    expect(await check()).toBeUndefined();
    look.mockResolvedValueOnce({ ...latest, toolHistory: null });
    expect(await check()).toBeUndefined();
    look.mockResolvedValueOnce({ ...latest, id: randomUUID() });
    expect(await check()).toBeUndefined();
    expect(needsReview({ ...row, toolHistory: null })).toBe(true);
  });
  it('rechecks the exact admission snapshot, session and revisions under the lock', async () => {
    const { check } = setup();
    const reviewed = await check();
    assert(reviewed);
    const session = vi
      .fn()
      .mockResolvedValue([{ id: request.login.sessionId }]);
    const count = vi.fn().mockResolvedValue(1);
    const tx = {
      $queryRaw: session,
      mcpConnection: { count },
    } as unknown as Prisma.TransactionClient;
    const admit = (old: typeof reviewed.row) =>
      retryStillCurrent(tx, old, request.reference, request.login, reviewed);
    expect(await admit(row)).toBe(true);
    expect(await admit({ ...row, sequence: 4 })).toBe(false);
    session.mockResolvedValueOnce([]);
    expect(await admit(row)).toBe(false);
    count.mockResolvedValueOnce(0);
    expect(await admit(row)).toBe(false);
  });
});

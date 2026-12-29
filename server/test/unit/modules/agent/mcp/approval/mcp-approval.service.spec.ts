import { randomUUID } from 'node:crypto';
import { type McpInvocation, mcpApprovalPreviewSchema } from '@best/contracts';
import {
  compileTool,
  type McpClient,
  type DiscoveredTool,
} from '@best/mcp-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as remote from '../../../../../../src/modules/agent/mcp/remote/remote-client.js';
import {
  approvalFixture,
  decision,
} from '../../../../../mcp-approval.fixture.js';

let f: ReturnType<typeof approvalFixture>;
let client: { [K in keyof McpClient]: ReturnType<typeof vi.fn<McpClient[K]>> };
let tool: DiscoveredTool;
let context: remote.RemoteMcpContext;

function compileConversion(field = 'centimetres', type = 'number') {
  const schema = (name: string, kind: string) => ({
    type: 'object',
    additionalProperties: false,
    required: [name],
    properties: { [name]: { type: kind } },
  });
  const result = compileTool(
    {
      name: f.binding.wireName,
      annotations: { readOnlyHint: true },
      inputSchema: schema('metres', 'number'),
      outputSchema: schema(field, type),
    },
    f.binding.wireName,
  );
  if (!result) throw new Error('Invalid conversion fixture');
  f.catalog.resolve.mockResolvedValue({
    ...f.binding,
    definitionHash: result.definitionHash,
  });
  return result;
}

beforeEach(() => {
  f = approvalFixture();
  tool = compileConversion();
  client = {
    discover: vi.fn<McpClient['discover']>(async () => ({
      protocolVersion: f.binding.protocolVersion,
      tools: [tool],
      unsupported: [],
    })),
    call: vi.fn<McpClient['call']>(
      async (_tool: DiscoveredTool, request: McpInvocation) => ({
        callId: request.callId,
        output: { centimetres: 125 },
      }),
    ),
    close: vi.fn(async () => {}),
  };
  vi.spyOn(remote, 'createRemoteMcpClient').mockImplementation((ctx) => {
    context = ctx;
    return client;
  });
});
afterEach(() => {
  f.controller.abort();
  f.approvals.onModuleDestroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('binds the generating assistant, model, selection and skill version and rechecks before sending', async () => {
  f.run.source = { kind: 'skill', skill: { id: randomUUID(), version: 8 } };
  const outcome = f.approvals.invoke(f.run);
  const first = await f.pending();
  expect(first.source).toEqual(f.run.source);
  expect(f.prisma.message.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: f.run.turn.assistantId,
        conversationId: f.run.turn.conversationId,
        role: 'assistant',
        status: 'generating',
        conversation: expect.objectContaining({
          userId: f.login.userId,
          deletedAt: null,
          model: expect.objectContaining({ ...f.run.reference, enabled: true }),
        }),
      }),
    }),
  );
  expect(f.catalog.historyBinding).toHaveBeenCalledWith(
    { userId: 41 },
    f.run.turn,
    f.run.selection.toolId,
    f.run.source,
    expect.any(AbortSignal),
  );
  expect(f.prisma.authSession.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: f.login.sessionId,
        userId: 41,
        revokedAt: null,
        expiresAt: { gt: expect.any(Date) },
        user: { isActive: true },
      },
    }),
  );
  expect(
    mcpApprovalPreviewSchema.safeParse({ ...first, output: {} }).success,
  ).toBe(false);
  expect(remote.createRemoteMcpClient).not.toHaveBeenCalled();
  first.arguments.metres = 99;
  await f.approvals.decide(f.login, decision(first));
  const release = await f.pending('release');
  expect(release.arguments).toEqual({ metres: 1.25 });
  expect(release.phase === 'release' && release.output).toEqual({
    centimetres: 125,
  });
  if (release.phase === 'release') release.output.centimetres = 9999;
  expect(client.close).toHaveBeenCalledOnce();
  await f.approvals.decide(f.login, decision(release));
  expect(await outcome).toEqual({
    callId: first.callId,
    output: { centimetres: 125 },
  });
  expect(context.signal.aborted).toBe(true);
});

it('narrows R checks to one exact action and rejects changed arguments, service, version and wire name', async () => {
  let finish!: () => void;
  client.call.mockImplementation(async (_tool, request) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { callId: request.callId, output: { centimetres: 125 } };
  });
  const result = f.approvals.invoke(f.run);
  const first = await f.pending();
  await f.approvals.decide(f.login, decision(first));
  await vi.waitFor(() => expect(client.call).toHaveBeenCalledOnce(), {
    interval: 5,
  });
  const invocation = client.call.mock.calls[0][1];
  const op = {
    kind: 'call' as const,
    wireName: tool.wireName,
    definitionHash: tool.definitionHash,
    invocation,
  };
  expect(await context.isAuthorized(op, f.run.signal)).toBe(true);
  for (const override of [
    { arguments: { metres: 2 } },
    { revision: 4 },
    { serviceId: randomUUID() },
    { callId: randomUUID() },
    { assistantId: randomUUID() },
    { conversationId: randomUUID() },
  ]) {
    expect(
      await context.isAuthorized(
        { ...op, invocation: { ...invocation, ...override } },
        f.run.signal,
      ),
    ).toBe(false);
  }
  expect(
    await context.isAuthorized({ ...op, wireName: 'substitute' }, f.run.signal),
  ).toBe(false);
  expect(
    await context.isAuthorized(
      { ...op, definitionHash: '0'.repeat(64) },
      f.run.signal,
    ),
  ).toBe(false);
  expect(await context.isAuthorized({ kind: 'discover' }, f.run.signal)).toBe(
    false,
  );
  finish();
  const release = await f.pending('release');
  expect(await context.isAuthorized(op, f.run.signal)).toBe(false);
  await f.approvals.decide(f.login, decision(release, 'deny'));
  expect(await result).toEqual({ callId: first.callId, reason: 'denied' });
});

it.each([
  'session',
  'model',
  'grant',
  'authorization',
  'stop',
  'logout',
  'shutdown',
])('removes pending release after %s loss', async (kind) => {
  const result = f.approvals.invoke(f.run);
  await f.approvals.decide(f.login, decision(await f.pending()));
  const release = await f.pending('release');
  switch (kind) {
    case 'session':
      f.sessions.clear();
      break;
    case 'model':
      f.prisma.message.findFirst.mockResolvedValue(null);
      break;
    case 'grant':
      f.catalog.historyBinding.mockResolvedValue('b'.repeat(64));
      break;
    case 'authorization':
      vi.mocked(f.run.authorize).mockResolvedValue(false);
      break;
    case 'stop':
      f.controller.abort();
      break;
    case 'logout':
      f.approvals.revoke(f.login);
      break;
    case 'shutdown':
      f.approvals.onModuleDestroy();
      break;
  }
  expect(await f.approvals.list(f.login)).toEqual({ list: [] });
  await expect(
    f.approvals.decide(f.login, decision(release)),
  ).rejects.toMatchObject({ code: 10003 });
  expect(await result).toEqual({
    callId: release.callId,
    reason: ['stop', 'shutdown'].includes(kind) ? 'cancelled' : 'denied',
  });
  expect(client.call).toHaveBeenCalledOnce();
});

it('does not let a late authorize callback continue a stopped invocation', async () => {
  const result = f.approvals.invoke(f.run);
  const first = await f.pending();
  let finish!: (allowed: boolean) => void;
  vi.mocked(f.run.authorize).mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const vote = f.approvals.decide(f.login, decision(first));
  f.controller.abort();
  finish(true);
  await expect(vote).rejects.toMatchObject({ code: 10003 });
  expect(await result).toEqual({ callId: first.callId, reason: 'cancelled' });
  expect(remote.createRemoteMcpClient).not.toHaveBeenCalled();
});

it('rechecks after the running callback and suppresses a revoked dispatch', async () => {
  f.run.running = async () => {
    f.catalog.historyBinding.mockResolvedValue(null);
  };
  const result = f.approvals.invoke(f.run);
  await f.approvals.decide(f.login, decision(await f.pending()));
  expect(await result).toMatchObject({ reason: 'denied' });
  expect(client.call).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledOnce();
});

it.each([
  'local',
  'revision',
  'service',
  'owner',
  'history',
  'model',
  'session',
  'private',
  'credential',
])('blocks %s mismatch or unsafe input before approval', async (kind) => {
  switch (kind) {
    case 'local':
      f.binding.tool.transport = 'stdio';
      break;
    case 'revision':
      f.remote.revision++;
      break;
    case 'service':
      f.remote.serviceId = randomUUID();
      break;
    case 'owner':
      f.remote.ownerId++;
      break;
    case 'history':
      f.catalog.historyBinding.mockResolvedValue(null);
      break;
    case 'model':
      f.run.reference.providerId = '';
      break;
    case 'session':
      f.run.login = { userId: 41, sessionId: '' };
      break;
    case 'private':
      f.run.arguments = { nested: { password: 'secret' } };
      break;
    case 'credential':
      f.run.arguments = { text: 'reflected synthetic-remote-only' };
      break;
  }
  expect(await f.approvals.invoke(f.run)).toMatchObject({
    reason: ['private', 'credential'].includes(kind) ? 'invalid' : 'denied',
  });
  expect(f.run.pending).not.toHaveBeenCalled();
  expect(remote.createRemoteMcpClient).not.toHaveBeenCalled();
});

it.each([
  'synthetic-remote-only',
  Buffer.from('synthetic-remote-only').toString('base64'),
  Buffer.from('synthetic-remote-only').toString('hex'),
])('rejects reflected credentials in output variant %#', async (value) => {
  vi.mocked(client.discover).mockResolvedValue({
    protocolVersion: f.binding.protocolVersion,
    tools: [compileConversion('data', 'string')],
    unsupported: [],
  });
  vi.mocked(client.call).mockImplementation(async (_tool, request) => ({
    callId: request.callId,
    output: { data: 'copy ' + value },
  }));
  const result = f.approvals.invoke(f.run);
  const first = await f.pending();
  await f.approvals.decide(f.login, decision(first));
  expect(await result).toEqual({ callId: first.callId, reason: 'invalid' });
  expect(client.call).toHaveBeenCalledOnce();
  expect((await f.approvals.list(f.login)).list).toHaveLength(0);
});

it('rejects a substituted call ID and discards the output', async () => {
  vi.mocked(client.call).mockResolvedValue({
    callId: randomUUID(),
    output: { centimetres: 125 },
  });
  const result = f.approvals.invoke(f.run);
  const first = await f.pending();
  await f.approvals.decide(f.login, decision(first));
  expect(await result).toEqual({ callId: first.callId, reason: 'invalid' });
});

it.each(['invoke', 'release'] as const)(
  'expires %s independently and refuses late approval',
  async (phase) => {
    vi.useFakeTimers();
    const result = f.approvals.invoke(f.run);
    await vi.advanceTimersByTimeAsync(1);
    if (phase === 'release')
      await f.approvals.decide(f.login, decision(await f.pending()));
    await vi.advanceTimersByTimeAsync(1);
    const current = await f.pending(phase);
    await vi.advanceTimersByTimeAsync(30001);
    expect(await result).toEqual({ callId: current.callId, reason: 'timeout' });
    await expect(
      f.approvals.decide(f.login, decision(current)),
    ).rejects.toMatchObject({ code: 10003 });
    expect(client.call).toHaveBeenCalledTimes(phase === 'release' ? 1 : 0);
  },
);

it('allows two 25 second reviews without spending or resetting the cumulative sixty second work budget', async () => {
  vi.useFakeTimers();
  f.run.pending = async () => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
  };
  const result = f.approvals.invoke(f.run);
  await vi.advanceTimersByTimeAsync(31000);
  await f.approvals.decide(f.login, decision(await f.pending()));
  await vi.advanceTimersByTimeAsync(25000);
  const release = await f.pending('release');
  vi.mocked(f.run.authorize)
    .mockResolvedValueOnce(true)
    .mockImplementation(() => new Promise(() => {}));
  await f.approvals.decide(f.login, decision(release));
  await vi.advanceTimersByTimeAsync(54_001);
  expect(await result).toEqual({ callId: release.callId, reason: 'timeout' });
  expect(client.call).toHaveBeenCalledOnce();
});

it('withholds a release if another pending check delays listing past cancellation', async () => {
  const outcome = f.approvals.invoke(f.run);
  await f.approvals.decide(f.login, decision(await f.pending()));
  const release = await f.pending('release');
  const other = new AbortController();
  const authorize = vi.fn(async () => true);
  const second = f.approvals.invoke({
    ...f.run,
    turn: { ...f.run.turn, assistantId: randomUUID() },
    signal: other.signal,
    authorize,
  });
  await vi.waitFor(
    async () => expect((await f.approvals.list(f.login)).list).toHaveLength(2),
    { interval: 5 },
  );
  let finish!: (value: boolean) => void;
  authorize.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const listing = f.approvals.list(f.login);
  await new Promise((resolve) => setImmediate(resolve));
  f.controller.abort();
  finish(true);
  const { list } = await listing;
  expect(list.map((entry) => entry.phase)).toEqual(['invoke']);
  expect(await outcome).toEqual({
    callId: release.callId,
    reason: 'cancelled',
  });
  other.abort();
  expect(await second).toMatchObject({ reason: 'cancelled' });
});

it('revokes after a release vote when the final scope check fails', async () => {
  const outcome = f.approvals.invoke(f.run);
  await f.approvals.decide(f.login, decision(await f.pending()));
  const release = await f.pending('release');
  vi.mocked(f.run.authorize)
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false);
  await f.approvals.decide(f.login, decision(release));
  expect(await outcome).toEqual({ callId: release.callId, reason: 'denied' });
  expect((await f.approvals.list(f.login)).list).toHaveLength(0);
});

it('drops stale pending entries even without UI activity', async () => {
  vi.useFakeTimers();
  const result = f.approvals.invoke(f.run);
  await vi.advanceTimersByTimeAsync(1);
  f.sessions.clear();
  await vi.advanceTimersByTimeAsync(2001);
  expect(await result).toMatchObject({ reason: 'denied' });
});

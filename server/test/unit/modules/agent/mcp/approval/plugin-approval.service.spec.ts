import { randomUUID } from 'node:crypto';
import {
  mcpToolAlias,
  type McpApprovalPreviewV2,
  type McpDecision,
} from '@best/contracts';
import { compileTool } from '@best/mcp-client';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaService } from '../../../../../../src/database/prisma.service.js';
import type { ModelCatalogService } from '../../../../../../src/modules/admin/model/model-catalog.service.js';
import type { AuthSessionLifecycle } from '../../../../../../src/modules/auth/auth-session-lifecycle.js';
import * as admission from '../../../../../../src/modules/agent/conversation/plugin-chat-admission.js';
import {
  pluginProofFields,
  envelopeSchema,
  pluginMarker,
  modelHash,
  type PluginEnvelope,
} from '../../../../../../src/modules/agent/conversation/plugin-chat-proof.js';
import { releasedRecord } from '../../../../../../src/modules/agent/conversation/plugin-history.js';
import {
  PluginApprovalService,
  type ApprovalSelection,
} from '../../../../../../src/modules/agent/mcp/approval/plugin-approval.service.js';
import type { McpCatalogService } from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import type { PluginReadBindingService } from '../../../../../../src/modules/agent/plugin/plugin-read-binding.service.js';
import { PluginReadRegistry } from '../../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import * as source from '../../../../../../src/modules/agent/plugin/plugin-read-source.js';
import type { PluginPackageStorage } from '../../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';
import { approvalFixture } from '../../../../../mcp-approval.fixture.js';
import { fixture, modern, service } from '../remote/https.fixture.js';

let peer: Awaited<ReturnType<typeof fixture>>;
let f: ReturnType<typeof setup>;
const calls = () => peer.posts.filter((x) => x.method === 'tools/call');
const decision = (
  { approvalId, callId, phase }: McpApprovalPreviewV2,
  value: McpDecision['decision'] = 'allow',
) => ({ approvalId, callId, phase, decision: value });

function setup() {
  const old = approvalFixture();
  const { login, controller, run, prisma, catalog, approvals: legacy } = old;
  const { turn, reference } = run;
  const schema = (key: string) => ({
    type: 'object',
    additionalProperties: false,
    required: [key],
    properties: { [key]: { type: 'number' } },
  });
  const definition = compileTool(
    {
      name: 'convert',
      annotations: { readOnlyHint: true },
      inputSchema: schema('metres'),
      outputSchema: schema('centimetres'),
    },
    'convert',
  )!;
  const binding = { ...old.binding, definitionHash: definition.definitionHash };
  catalog.resolve.mockResolvedValue(binding);
  const { connectionId, serviceId, revision, id: toolId } = binding.tool;
  const installationId = randomUUID(),
    revisionId = randomUUID(),
    ref = 'convert',
    linkId = randomUUID();
  const pin = {
    at: {
      userId: login.userId,
      installationId,
      revisionId,
      version: 1,
      source: 'directory' as const,
      pluginId: 'convert',
      packageDigest: 'e'.repeat(64),
    },
    connectionId,
    serviceId,
    revision,
    ref,
    linkId,
    bindingRef: 'ruler',
    toolId,
    bindingKey: binding.bindingKey,
    definitionHash: binding.definitionHash,
  };
  const session = {
    ...login,
    signal: controller.signal,
    domains: [],
    assertLive: () => controller.signal.throwIfAborted(),
    assertCurrent: async () => controller.signal.throwIfAborted(),
  };
  const registry = new PluginReadRegistry();
  const registration = registry.register(login, pin, controller.signal);
  const selection: ApprovalSelection = {
    registration,
    binding,
    scope: {
      login,
      pin,
      origin: { kind: 'plugin', installationId, revisionId, ref, linkId },
      use: { kind: 'chat', turn, reference },
    },
  };
  const { toolHistory } = pluginProofFields(
    { ...turn, userId: login.userId, questionId: randomUUID() },
    {
      clientMessageId: randomUUID(),
      content: 'test',
      pluginSelection: {
        installationId,
        expectedRevisionId: revisionId,
        expectedVersion: 1,
        tools: [{ linkId, ref, revision, toolId }],
      },
    },
    login,
    reference,
    [pin],
  );
  const proof: PluginEnvelope = toolHistory;
  const model = { name: '测试模型' };
  prisma.message.findFirst.mockImplementation(async () => ({
    id: turn.assistantId,
    conversation: { model },
    toolHistory: proof,
    mcpHistoryHash: pluginMarker(envelopeSchema.parse(proof)),
  }));
  // Exercise the real stage adapter against independent synthetic selection
  // evidence. Database locking and storage are outside this unit fixture.
  const evidence = vi
    .spyOn(admission, 'pluginChatEvidence')
    .mockImplementation(async () => ({
      scope: structuredClone(selection.scope),
      stage: 'selected',
      validUntil: Date.now() + 2000,
    }));
  const stages: string[] = [];
  vi.spyOn(source, 'pluginReadSource').mockImplementation((_session, data) => ({
    async check(scope, point, signal) {
      const actual = await data.evidence(
        {} as never,
        { ...scope, call: undefined },
        signal,
      );
      if (!actual) throw new Error('revoked');
      expect(actual.scope).toEqual(scope);
      stages.push(point + '/' + actual.stage);
      return binding;
    },
  }));
  const approvals = new PluginApprovalService(
    prisma as unknown as PrismaService,
    {} as ModelCatalogService,
    {} as PluginPackageStorage,
    { prepare: async () => ({}) } as unknown as PluginReadBindingService,
    {
      ...catalog,
      definition: async () => definition,
    } as unknown as McpCatalogService,
    {
      watch: (_login: unknown, s: AbortSignal) => s,
    } as unknown as AuthSessionLifecycle,
    legacy,
  );
  const owner = approvals.open(session, session.signal);
  owner.bind(turn, reference);
  const activityId = randomUUID();
  const short = new AbortController();
  const input = {
    modelCallId: 'call-' + randomUUID(),
    arguments: { metres: 1.25 },
    signal: short.signal,
    authorize: vi.fn(async () => true),
    pending: vi.fn(async () => activityId),
    running: vi.fn(async () => {}),
    waiting: vi.fn(),
  };
  const start = () => owner.invokePlugin(selection, input);
  const personal = () => owner.invokePersonal({ ...run, ...input });
  const pending = (phase: McpDecision['phase']) =>
    vi.waitFor(
      async () => {
        const { list } = await approvals.list(session);
        expect(list[0]?.phase).toBe(phase);
        return list[0];
      },
      { interval: 5, timeout: 2000 },
    );
  const allow = async (phase: McpDecision['phase']) => {
    const preview = await pending(phase);
    await approvals.decide(session, decision(preview));
    return preview;
  };
  async function record() {
    const task = start();
    const invoke = await allow('invoke');
    const release = await allow('release');
    const { result, ticket } = await task;
    expect(owner.take(structuredClone(ticket))).toBeNull();
    const receipt = owner.take(ticket)!;
    expect(owner.take(ticket)).toBeNull();
    expect(receipt.invokeApprovalId).toBe(invoke.approvalId);
    expect(receipt.releaseApprovalId).toBe(release.approvalId);
    const pair = {
      name: mcpToolAlias(toolId),
      callId: input.modelCallId,
      args: { metres: 1.25 },
      result: JSON.stringify({ ok: true, data: result.output }),
    };
    proof.history = {
      personal: {
        version: 2,
        assistantId: turn.assistantId,
        calls: [],
        inherited: [],
      },
      inherited: [],
      modelHash: modelHash(reference),
      calls: [releasedRecord(receipt, { ...pair, activityId })],
    };
    short.abort();
    receipt.assertLive();
    return { pair, receipt };
  }
  return {
    old,
    owner,
    selection,
    registration,
    session,
    reference,
    proof,
    model,
    start,
    personal,
    pending,
    allow,
    input,
    approvals,
    legacy,
    evidence,
    stages,
    record,
  };
}

beforeAll(async () => {
  peer = await fixture();
});
beforeEach(() => {
  peer.posts.length = 0;
  peer.settings.handler = service(modern);
  peer.inject();
  f = setup();
});
afterEach(() => {
  f.owner.close();
  f.registration.unregister();
  f.approvals.onModuleDestroy();
  f.old.controller.abort();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await peer.close();
});

it('keeps both decisions private to the initiating login, phase, protocol and call', async () => {
  const task = f.start();
  f.input.arguments.metres = 77;
  const first = await f.pending('invoke');
  expect(first.arguments).toEqual({ metres: 1.25 });
  expect(peer.posts).toHaveLength(0);
  const body = decision(first);
  const other = { ...f.session, sessionId: randomUUID() };
  expect((await f.approvals.list(other)).list).toEqual([]);
  expect((await f.legacy.list(f.old.login)).list).toEqual([]);
  await expect(f.approvals.decide(other, body)).rejects.toMatchObject({
    code: 10003,
  });
  await expect(f.legacy.decide(f.old.login, body)).rejects.toMatchObject({
    code: 10003,
  });
  await expect(
    f.approvals.decide(f.session, { ...body, callId: randomUUID() }),
  ).rejects.toMatchObject({ code: 10003 });
  await expect(
    f.approvals.decide(f.session, { ...body, phase: 'release' }),
  ).rejects.toMatchObject({ code: 10003 });
  await expect(
    f.approvals.decide(f.session, { ...body, output: {} } as McpDecision),
  ).rejects.toMatchObject({ code: 10001 });
  const click = () => f.approvals.decide(f.session, body);
  expect(
    (await Promise.allSettled([click(), click()])).filter(
      (r) => r.status === 'fulfilled',
    ),
  ).toHaveLength(1);
  const second = await f.pending('release');
  expect(second.callId).toBe(first.callId);
  expect(second.approvalId).not.toBe(first.approvalId);
  expect(second.phase === 'release' && second.output).toEqual({
    centimetres: 125,
  });
  await expect(click()).rejects.toMatchObject({ code: 10003 });
  await f.approvals.decide(f.session, decision(second, 'deny'));
  await expect(task).rejects.toThrow('denied');
  expect(calls()).toHaveLength(1);
  expect(f.input.running).toHaveBeenCalledOnce();
});

it('binds the single-use receipt and last model handoff to a durable exact pair', async () => {
  const { pair, receipt } = await f.record();
  const send = await f.owner.beforeModel(f.reference, [pair], f.session.signal);
  send();
  expect(send).toThrow();
  expect(calls()).toHaveLength(1);
  expect(new Set(f.stages)).toEqual(
    new Set([
      'invoke/selected',
      'dispatch/invoked',
      'receive/invoked',
      'release/returned',
      'model/released',
    ]),
  );
  await expect(
    f.owner.beforeModel(f.reference, [pair], f.session.signal),
  ).rejects.toThrow('denied');
  expect(() => receipt.assertLive()).toThrow();
});

it.each([
  'record',
  'model',
  'result',
  'arguments',
  'late mutation',
  'registration',
  'credential',
  'source',
])('prevents a second use or changed %s at delivery', async (loss) => {
  const { pair } = await f.record();
  const reference = { ...f.reference };
  if (loss === 'record') delete f.proof.history;
  if (loss === 'model') reference.modelKey = 'other';
  if (loss === 'result') pair.result = pair.result.replace('125', '225');
  if (loss === 'arguments') pair.args.metres = 42;
  if (loss === 'source') f.evidence.mockResolvedValue(null);
  if (loss === 'credential')
    f.old.catalog.remoteBinding.mockResolvedValue({
      ...f.old.remote,
      credential: 'replaced',
    } as typeof f.old.remote);
  const ready = f.owner.beforeModel(reference, [pair], f.session.signal);
  if (loss === 'late mutation' || loss === 'registration') {
    const consume = await ready;
    if (loss === 'registration') f.registration.unregister();
    else pair.result = '{}';
    expect(consume).toThrow();
    expect(consume).toThrow();
  } else await expect(ready).rejects.toThrow('denied');
  expect(calls()).toHaveLength(1);
});

it.each([
  'declined',
  'expired',
  'disconnected',
  'revoked',
  'current definition',
  'unbound',
  'renamed model',
])('never discovers or sends when invoke is %s', async (loss) => {
  const task = f.start();
  const failed = expect(task).rejects.toThrow('denied');
  const first = await f.pending('invoke');
  if (loss === 'declined')
    await f.approvals.decide(f.session, decision(first, 'deny'));
  if (loss === 'expired')
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(first.expiresAt));
  if (loss === 'disconnected') f.old.controller.abort();
  if (loss === 'revoked') f.registration.cancel();
  if (loss === 'current definition')
    f.old.catalog.resolve.mockResolvedValue({
      ...f.selection.binding,
      definitionHash: 'a'.repeat(64),
    });
  if (loss === 'unbound') f.evidence.mockResolvedValue(null);
  if (loss === 'renamed model') f.model.name = 'Other';
  await expect(
    f.approvals.decide(f.session, decision(first)),
  ).rejects.toThrow();
  await failed;
  expect(peer.posts).toEqual([]);
});

it('discards the late HTTPS response on exact N4 cancellation without disabling a shared connection', async () => {
  let reply: (() => void) | undefined;
  const normal = service(modern);
  peer.settings.handler = (entry, res) => {
    if (entry.method === 'tools/call') reply = () => normal(entry, res);
    else normal(entry, res);
  };
  const task = f.start();
  const failed = expect(task).rejects.toThrow('denied');
  await f.allow('invoke');
  await vi.waitFor(() => expect(reply).toBeDefined(), { interval: 5 });
  f.registration.cancel();
  reply!();
  await failed;
  expect((await f.approvals.list(f.session)).list).toEqual([]);
  expect(f.old.catalog.invalidate).not.toHaveBeenCalled();
  expect(calls()).toHaveLength(1);
});

it('prevents crossing into a legacy turn, impersonating the plugin as personal, or reusing a model id', async () => {
  await expect(f.legacy.invoke(f.old.run)).resolves.toMatchObject({
    reason: 'denied',
  });
  await expect(f.personal()).rejects.toThrow('denied');
  await expect(f.start()).rejects.toThrow('denied');
  f.old.prisma.message.findFirst.mockResolvedValue({
    conversation: { model: f.model },
  });
  f.input.modelCallId = 'other-call';
  await expect(f.start()).rejects.toThrow('denied');
  expect(peer.posts).toHaveLength(0);
});

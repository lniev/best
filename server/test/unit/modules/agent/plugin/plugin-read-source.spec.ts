import { randomUUID } from 'node:crypto';
import { compileTool, publishTool } from '@best/mcp-client';
import type {
  McpConnection,
  McpTool,
  Prisma,
} from '../../../../../src/generated/prisma/client.js';
import { CatalogDirectory } from '../../../../../src/modules/agent/mcp/catalog/catalog-directory.js';
import {
  hash,
  logicalId,
} from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import {
  affectsRead,
  pluginReadSource,
  type GuardPoint,
  type ReadInvalidation,
  type ScopedRead,
  type SourceData,
  type SourceEvidence,
  type Usage,
  type VerifiedRevision,
} from '../../../../../src/modules/agent/plugin/plugin-read-source.js';

const userId = 42;
const signal = new AbortController().signal;
const denied = { reason: 'denied' };
const reference = {
  id: randomUUID(),
  providerId: 'provider',
  modelKey: 'calendar-test',
  maxOutputTokens: 200,
};
const turn = { conversationId: randomUUID(), assistantId: randomUUID() };
const chat: Usage = { kind: 'chat', turn, reference };
const app: Usage = {
  kind: 'app',
  instanceId: randomUUID(),
  viewId: 'month',
  requestId: randomUUID(),
};
const display: Usage = {
  kind: 'history',
  turn,
  destination: { kind: 'display' },
};
const model: Usage = {
  kind: 'history',
  turn,
  destination: { kind: 'model', reference },
};
const input = {
  callId: randomUUID(),
  argumentsHash: hash([
    { from: '2026-12-24T16:00:00Z', until: '2026-12-25T16:00:00Z' },
  ]),
};
const output = {
  ...input,
  outputHash: hash([
    { events: [{ title: '合成事件甲', at: '2026-12-25T01:00:00Z' }] },
  ]),
};
function calendarTool() {
  const date = { type: 'string', format: 'date-time' };
  const definition = compileTool(
    {
      name: 'listEvents',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { from: date, until: date },
        required: ['from', 'until'],
      },
      outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['events'],
        properties: {
          events: {
            type: 'array',
            maxItems: 12,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'at'],
              properties: {
                title: { type: 'string', maxLength: 32 },
                at: date,
              },
            },
          },
        },
      },
    },
    'listEvents',
  );
  if (!definition) throw new Error('Invalid calendar fixture');
  return publishTool(definition);
}

async function fixture(
  use: Usage = chat,
  stage: SourceEvidence['stage'] = 'selected',
  call?: ScopedRead['call'],
) {
  const controller = new AbortController();
  const login = { userId, sessionId: randomUUID() };
  const session = {
    ...login,
    signal: controller.signal,
    domains: [],
    assertLive: vi.fn(),
    assertCurrent: vi.fn(async () => {}),
  };
  const connection: McpConnection = {
    userId,
    id: randomUUID(),
    serviceId: randomUUID(),
    enabled: true,
    label: '日历',
    revision: 7,
    protocolVersion: '2025-11-25',
    endpoint: 'https://calendar.example',
    credential: null,
    credentialRevision: 1,
    deviceId: null,
    profileHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };
  const directory = new CatalogDirectory();
  const publication = calendarTool();
  const tool: McpTool = {
    id: randomUUID(),
    version: 2,
    connectionId: connection.id,
    enabled: true,
    grantHash: null,
    definitionHash: publication.definitionHash,
    wireHash: hash([publication.wireName]),
    publication: publication as Prisma.JsonObject,
  };
  tool.grantHash = directory.confirm(connection, tool);
  const rows = new Map<string, ReturnType<typeof installation>>();
  function installation(pluginId: string) {
    const installationId = randomUUID(),
      revisionId = randomUUID();
    // A future verified projection. Production static packages still mark
    // chat, tools and MCP unsupported, covered by the negative case below.
    const summary = {
      name: pluginId,
      kind: 'hybrid',
      sidebarView: 'month',
      openViews: ['month'],
      requestedPermissions: [],
      unsupported: [] as string[],
    };
    const revision = {
      id: revisionId,
      installationId,
      userId,
      source: 'directory',
      pluginId,
      packageVersion: '1.0.0',
      packageDigest: hash([pluginId]),
      state: 'live',
      summary,
    };
    return {
      id: installationId,
      userId,
      version: 4,
      revisionId,
      pluginId,
      url: null,
      icon: null,
      source: 'directory' as const,
      enabled: true,
      removing: false,
      name: pluginId,
      revision,
    };
  }
  const active = vi.fn(async () => [{ id: login.sessionId }]);
  const findFirst = vi.fn(async ({ where }: Prisma.McpToolFindFirstArgs) => {
    expect(where).toMatchObject({
      id: tool.id.replaceAll('-', ''),
      enabled: true,
      connection: {
        userId,
        deviceId: null,
        enabled: true,
        deletedAt: null,
        protocolVersion: { not: null },
      },
    });
    return tool.enabled &&
      connection.enabled &&
      connection.deletedAt === null &&
      connection.protocolVersion &&
      connection.userId === userId &&
      connection.deviceId === null
      ? { ...tool, connection }
      : null;
  });
  const tx = {
    $queryRaw: active,
    personalPlugin: {
      findUnique: async ({ where }: Prisma.PersonalPluginFindUniqueArgs) =>
        rows.get(where.userId_id!.id),
    },
    mcpTool: { findFirst },
  } as unknown as Prisma.TransactionClient;
  const personal = () => directory.resolve(tx, { userId }, logicalId(tool));
  const initial = await personal();
  if (!initial) throw new Error('Invalid catalog fixture');
  const verified = new Map<string, VerifiedRevision>();
  const proofs = new Map<string, SourceEvidence>();
  function plugin(pluginId: string) {
    const row = installation(pluginId);
    rows.set(row.id, row);
    const at = {
      userId,
      installationId: row.id,
      pluginId,
      source: row.source,
      version: row.version,
      revisionId: row.revisionId,
      packageDigest: row.revision.packageDigest,
    };
    const declaration: VerifiedRevision = {
      at: structuredClone(at),
      declared: {
        entrypoints: {
          sidebar: { view: 'month' },
          chat: { tools: ['listEvents'] },
        },
        tools: [{ id: 'listEvents', name: 'listEvents', binding: 'calendar' }],
        mcp: [{ id: 'calendar', transport: 'remote', label: '本人日历' }],
      },
    };
    verified.set(row.id, declaration);
    const linkId = randomUUID();
    const pin = {
      at,
      linkId,
      ref: 'listEvents',
      bindingRef: 'calendar',
      connectionId: connection.id,
      revision: connection.revision,
      serviceId: connection.serviceId,
      toolId: logicalId(tool),
      definitionHash: publication.definitionHash,
      bindingKey: initial!.bindingKey,
    };
    const scope: ScopedRead = {
      login,
      pin,
      origin: {
        kind: 'plugin',
        installationId: row.id,
        revisionId: row.revisionId,
        ref: pin.ref,
        linkId,
      },
      use: structuredClone(use),
      ...(call && { call: { ...call } }),
    };
    const proof = {
      scope: structuredClone(scope),
      stage,
      validUntil: Date.now() + 60000,
    };
    proofs.set(linkId, proof);
    return { scope, row, declaration, proof };
  }
  const a = plugin('calendar-a'),
    b = plugin('calendar-b');
  const data: SourceData = {
    inspect: async (_, at) => verified.get(at.installationId)!,
    assertCurrent: vi.fn(async () => {}),
    transaction: async (_, read) => read(tx),
    evidence: async (_, request) => proofs.get(request.pin.linkId) ?? null,
  };
  const guard = pluginReadSource(session, data);
  const check = (point: GuardPoint = 'select', scope = a.scope) =>
    guard.check(scope, point, signal);
  return {
    a,
    b,
    data,
    session,
    controller,
    active,
    guard,
    check,
    personal,
    connection,
    tool,
    initial,
    proofs,
    directory,
  };
}

describe('plugin read source', () => {
  it('removes A alone while B and the independent personal tool stay live', async () => {
    const { a, b, check, proofs, personal, initial } = await fixture();
    expect(await check()).toEqual(initial);
    proofs.delete(a.scope.pin.linkId);
    await expect(check()).rejects.toMatchObject(denied);
    expect(await check('select', b.scope)).toEqual(initial);
    expect(await personal()).toEqual(initial);
    proofs.set(a.scope.pin.linkId, b.proof);
    await expect(check()).rejects.toMatchObject(denied);
  });

  it('targets only the revoked lifetime and ignores delayed events', async () => {
    const { a, b } = await fixture();
    const { pin } = a.scope;
    const link: ReadInvalidation = { kind: 'link', userId, linkId: pin.linkId };
    const install: ReadInvalidation = {
      kind: 'installation',
      userId,
      installationId: pin.at.installationId,
      revisionId: pin.at.revisionId,
      version: pin.at.version,
    };
    const upstream: ReadInvalidation = {
      kind: 'connection',
      userId,
      connectionId: pin.connectionId,
      serviceId: pin.serviceId,
      revision: pin.revision,
    };
    for (const event of [link, install, upstream]) {
      expect(affectsRead(pin, event)).toBe(true);
      expect(affectsRead(b.scope.pin, event)).toBe(event.kind === 'connection');
      expect(affectsRead(pin, { ...event, userId: 43 })).toBe(false);
    }
    expect(affectsRead(pin, { ...link, linkId: randomUUID() })).toBe(false);
    expect(affectsRead(pin, { ...install, version: 3 })).toBe(false);
    expect(affectsRead(pin, { ...install, revisionId: randomUUID() })).toBe(
      false,
    );
    expect(affectsRead(pin, { ...upstream, revision: 6 })).toBe(false);
    expect(affectsRead(pin, { ...upstream, serviceId: randomUUID() })).toBe(
      false,
    );
  });

  it('blocks both origins after upstream disable and never revives an old pin on re-enable', async () => {
    const { b, check, connection, tool, directory, personal, initial } =
      await fixture();
    tool.enabled = false;
    tool.grantHash = null;
    connection.revision++;
    await expect(check()).rejects.toMatchObject(denied);
    await expect(check('select', b.scope)).rejects.toMatchObject(denied);
    tool.enabled = true;
    tool.grantHash = directory.confirm(connection, tool);
    connection.revision++;
    expect((await personal())?.bindingKey).not.toBe(initial.bindingKey);
    await expect(check()).rejects.toMatchObject(denied);
  });

  const changes: Record<
    string,
    (f: Awaited<ReturnType<typeof fixture>>) => void
  > = {
    'other login': ({ a }) => {
      a.scope.login = { userId, sessionId: randomUUID() };
    },
    'other user': ({ a }) => {
      a.scope.login = { ...a.scope.login, userId: 43 };
    },
    'revoked session': ({ active }) => {
      active.mockResolvedValue([]);
    },
    'disabled installation': ({ a }) => {
      a.row.enabled = false;
    },
    'removing installation': ({ a }) => {
      a.row.removing = true;
    },
    'retired revision': ({ a }) => {
      a.row.revision.state = 'retired';
    },
    'stale installation version': ({ a }) => {
      a.row.version++;
    },
    'switched revision': ({ a }) => {
      a.row.revisionId = a.row.revision.id = randomUUID();
    },
    'other installation owner': ({ a }) => {
      a.row.userId = a.row.revision.userId = 43;
    },
    'other package digest': ({ a }) => {
      a.row.revision.packageDigest = hash(['other']);
    },
    'stale verified projection': ({ a, b }) => {
      a.declaration.at = b.declaration.at;
    },
    'unsupported historical declaration': ({ a }) => {
      a.row.revision.summary.unsupported = ['chat', 'tools', 'mcp'];
    },
    'missing chat entry': ({ a }) => {
      a.declaration.declared.entrypoints = { sidebar: { view: 'month' } };
    },
    'wrong binding slot': ({ a }) => {
      a.declaration.declared.tools![0].binding = 'other';
    },
    'ambiguous slot': ({ a }) => {
      const slots = a.declaration.declared.mcp!;
      slots.push(slots[0]);
    },
    'wire name mismatch': ({ a }) => {
      a.declaration.declared.tools![0].name = 'other';
    },
    'unverified skill': ({ a }) => {
      a.scope.origin.skill = { skillRef: 'agenda', skillLinkId: randomUUID() };
    },
    'other plugin origin': ({ a, b }) => {
      a.scope.origin = b.scope.origin;
    },
    'connection removed': ({ connection }) => {
      connection.deletedAt = new Date();
    },
    'other connection owner': ({ connection }) => {
      connection.userId = 43;
    },
    'credential rotated': ({ connection }) => {
      connection.credentialRevision++;
    },
    'connection refresh': ({ connection }) => {
      connection.protocolVersion = null;
    },
    'different service': ({ connection }) => {
      connection.serviceId = randomUUID();
    },
    'disabled grant': ({ tool }) => {
      tool.grantHash = null;
    },
    'updated definition': ({ tool }) => {
      tool.version++;
    },
    'broken declaration': ({ tool }) => {
      tool.publication = null;
    },
    'different definition hash': ({ a }) => {
      a.scope.pin = { ...a.scope.pin, definitionHash: hash(['other']) };
    },
    'other pin': ({ a }) => {
      a.scope.pin = { ...a.scope.pin, bindingKey: hash(['other']) };
    },
    'expired proof': ({ a }) => {
      a.proof.validUntil = Date.now() - 1;
    },
    'replaced link': ({ a }) => {
      a.proof.scope.origin = { ...a.proof.scope.origin, linkId: randomUUID() };
    },
    'different assistant': ({ a }) => {
      a.proof.scope.use = {
        ...chat,
        turn: { ...turn, assistantId: randomUUID() },
      };
    },
    'different receiving model': ({ a }) => {
      a.proof.scope.use = {
        ...chat,
        reference: { ...reference, modelKey: 'different' },
      };
    },
  };
  it.each(Object.keys(changes))(
    'rejects %s without falling back',
    async (label) => {
      const f = await fixture();
      changes[label](f);
      await expect(f.check()).rejects.toMatchObject(denied);
    },
  );

  const cases: [
    Usage,
    GuardPoint,
    SourceEvidence['stage'],
    ScopedRead['call'],
  ][] = [
    [app, 'select', 'selected', undefined],
    [app, 'invoke', 'selected', input],
    [app, 'dispatch', 'invoked', input],
    [app, 'receive', 'invoked', input],
    [app, 'display', 'returned', output],
    [chat, 'select', 'selected', undefined],
    [chat, 'invoke', 'selected', input],
    [chat, 'dispatch', 'invoked', input],
    [chat, 'receive', 'invoked', input],
    [chat, 'release', 'returned', output],
    [chat, 'model', 'released', output],
    [display, 'display', 'recorded', output],
    [model, 'model', 'recorded', output],
  ];
  it.each(
    cases.map(([use, point, stage, call]) => ({
      kind: use.kind,
      use,
      point,
      stage,
      call,
    })),
  )(
    'requires the exact stage and scope for $kind at $point',
    async ({ use, point, stage, call }) => {
      const { check, a, initial } = await fixture(use, stage, call);
      expect(await check(point)).toEqual(initial);
      a.proof.stage = stage === 'recorded' ? 'released' : 'recorded';
      await expect(check(point)).rejects.toMatchObject(denied);
    },
  );

  it('rejects a local device grant and a recycled service despite the same name', async () => {
    const { connection, check, tool, directory } = await fixture();
    connection.deviceId = randomUUID();
    tool.grantHash = directory.confirm(connection, tool);
    await expect(check()).rejects.toMatchObject(denied);
    connection.deviceId = null;
    connection.id = tool.connectionId = randomUUID();
    connection.serviceId = randomUUID();
    tool.grantHash = directory.confirm(connection, tool);
    await expect(check()).rejects.toMatchObject(denied);
  });

  it('does not accept missing or extra result data at a confirmation boundary', async () => {
    const { check, a } = await fixture(chat, 'released', input);
    await expect(check('model')).rejects.toMatchObject(denied);
    a.proof.stage = 'invoked';
    a.proof.scope.call = a.scope.call = { ...output };
    await expect(check('dispatch')).rejects.toMatchObject(denied);
    a.proof.stage = 'returned';
    a.proof.scope.call = a.scope.call = { ...output, outputHash: 'invalid' };
    await expect(check('release')).rejects.toMatchObject(denied);
  });

  it('does not reuse app approval in another instance or for chat/model release', async () => {
    const { a, check } = await fixture(app, 'returned', output);
    await expect(check('model')).rejects.toMatchObject(denied);
    await expect(check('release')).rejects.toMatchObject(denied);
    a.scope.use = { ...app, instanceId: randomUUID() };
    await expect(check('display')).rejects.toMatchObject(denied);
    a.scope.use = chat;
    await expect(check('release')).rejects.toMatchObject(denied);
    a.scope.use = app;
    a.declaration.declared.entrypoints!.sidebar = { view: 'other' };
    await expect(check('display')).rejects.toMatchObject(denied);
  });

  it('requires separate decisions and discards stale or substituted results', async () => {
    const { a, check, proofs } = await fixture(chat, 'selected', input);
    await expect(check('dispatch')).rejects.toMatchObject(denied);
    a.proof.stage = 'invoked';
    a.scope.call = { ...input, argumentsHash: hash(['changed']) };
    await expect(check('dispatch')).rejects.toMatchObject(denied);
    a.scope.call = { ...output };
    a.proof.scope.call = { ...output };
    a.proof.stage = 'returned';
    await expect(check('model')).rejects.toMatchObject(denied);
    a.proof.stage = 'released';
    a.scope.call.outputHash = hash(['changed']);
    await expect(check('model')).rejects.toMatchObject(denied);
    a.scope.call = { ...output };
    proofs.delete(a.scope.pin.linkId);
    await expect(check('model')).rejects.toMatchObject(denied);
  });

  it('never dispatches, prompts or changes destination from a recorded proof', async () => {
    const { check, a } = await fixture(display, 'recorded', output);
    for (const point of [
      'select',
      'invoke',
      'dispatch',
      'receive',
      'release',
      'model',
    ] as const)
      await expect(check(point)).rejects.toMatchObject(denied);
    a.scope.use = model;
    await expect(check('model')).rejects.toMatchObject(denied);
    a.scope.use = display;
    a.row.enabled = false;
    await expect(check('display')).rejects.toMatchObject(denied);
  });

  it('does not accept a rebound pin, a stale stage or a forged slot on both sides', async () => {
    const { a, check } = await fixture(chat, 'invoked', input);
    const original = a.scope.pin;
    for (const mismatch of [
      { connectionId: randomUUID() },
      { serviceId: randomUUID() },
      { revision: 8 },
      { definitionHash: hash(['other']) },
      { bindingKey: hash(['wrong']) },
      { bindingRef: 'other' },
      { toolId: original.toolId.replace('@2', '@3') },
    ]) {
      a.scope.pin = { ...original, ...mismatch };
      a.proof.scope.pin = structuredClone(a.scope.pin);
      await expect(check('dispatch')).rejects.toMatchObject(denied);
    }
    a.scope.pin = original;
    a.proof.scope.pin = structuredClone(original);
    a.proof.scope.call = { ...input, callId: randomUUID() };
    await expect(check('dispatch')).rejects.toMatchObject(denied);
    a.proof.scope.call = { ...input };
    a.scope.call = undefined;
    await expect(check('invoke')).rejects.toMatchObject(denied);
  });

  it('loses A while deciding without cancelling an independent call from B', async () => {
    const { a, b, check, data, proofs, initial } = await fixture(
      chat,
      'returned',
      output,
    );
    const previous = data.evidence.bind(data);
    data.evidence = async (tx, scope, s) => {
      if (scope.pin.linkId === a.scope.pin.linkId)
        proofs.delete(scope.pin.linkId);
      return previous(tx, scope, s);
    };
    const [left, right] = await Promise.allSettled([
      check('release'),
      check('release', b.scope),
    ]);
    expect(left).toMatchObject({ status: 'rejected', reason: denied });
    expect(right).toEqual({ status: 'fulfilled', value: initial });
  });

  it('checks expiry after the transaction and rejects a late completion', async () => {
    const { a, check, data } = await fixture();
    vi.useFakeTimers();
    try {
      const run = data.transaction.bind(data);
      data.transaction = async (s, read) => {
        const result = await run(s, read);
        vi.setSystemTime(a.proof.validUntil);
        return result;
      };
      await expect(check()).rejects.toMatchObject(denied);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on stale data, mutation and cancellation while waiting', async () => {
    const { a, data, check, guard, controller } = await fixture();
    data.assertCurrent = async () => {
      throw new Error('private storage failure');
    };
    await expect(check()).rejects.toMatchObject(denied);
    data.assertCurrent = async () => {
      a.scope.origin = { ...a.scope.origin, ref: 'other' };
    };
    await expect(check()).rejects.toMatchObject(denied);
    a.scope.origin = { ...a.scope.origin, ref: 'listEvents' };
    const parent = new AbortController();
    const reason = new Error('cancelled');
    let complete!: (proof: SourceEvidence) => void;
    data.evidence = () =>
      new Promise((resolve) => {
        complete = resolve;
        parent.abort(reason);
      });
    const task = guard.check(a.scope, 'select', parent.signal);
    await expect(task).rejects.toBe(reason);
    complete(a.proof);
    controller.abort(new Error('session closed'));
    await expect(check()).rejects.toBe(controller.signal.reason);
  });
});

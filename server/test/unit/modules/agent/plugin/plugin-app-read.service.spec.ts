import { randomUUID } from 'node:crypto';
import {
  validatePluginPackage,
  type PluginAppApproval,
  type PluginAppInput,
} from '@best/contracts';
import { compileTool, publishTool } from '@best/mcp-client';
import { isDeepStrictEqual } from 'node:util';
import type { AuthSessionLifecycle } from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import {
  PluginAppReadService,
  type AppDispatch,
  type AppIntent,
  type AppReadView,
} from '../../../../../src/modules/agent/plugin/plugin-app-read.service.js';
import { McpCatalogService } from '../../../../../src/modules/agent/mcp/catalog/mcp-catalog.service.js';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { CatalogDirectory } from '../../../../../src/modules/agent/mcp/catalog/catalog-directory.js';
import {
  hash,
  logicalId,
} from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import { prepareUpload } from '../../../../../src/modules/agent/plugin/plugin-package.js';
import { PluginReadBindingService } from '../../../../../src/modules/agent/plugin/plugin-read-binding.service.js';
import { PluginReadRegistry } from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import type { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

const manifest = {
  schemaVersion: 1,
  id: 'calendar',
  name: 'Calendar',
  packageVersion: '1.0.0',
  views: [
    {
      id: 'month',
      surface: 'workspace',
      kind: 'page',
      source: { type: 'bundle', path: 'ui/index.html' },
    },
  ],
  entrypoints: { sidebar: { view: 'month' }, chat: { tools: ['days'] } },
  mcp: [{ id: 'calendar', label: 'Untrusted', transport: 'remote' }],
  tools: [{ id: 'days', binding: 'calendar', name: 'listEvents' }],
};

async function fixture(legacy = false) {
  const userId = 3,
    installationId = randomUUID(),
    revisionId = randomUUID();
  const target = { expectedVersion: 2, expectedRevisionId: revisionId };
  const preview = await validatePluginPackage([
    {
      path: 'plugin.json',
      kind: 'file',
      bytes: Buffer.from(JSON.stringify(manifest)),
    },
    {
      path: 'ui/index.html',
      kind: 'file',
      bytes: Buffer.from('<main>Calendar</main>'),
    },
  ]);
  const { record, bytes } = await prepareUpload(null, {
    source: 'directory',
    operationId: randomUUID(),
    expectedCatalogVersion: 1,
    packageDigest: preview.digest,
    files: preview.files.map((f) => ({
      path: f.path,
      base64: Buffer.from(f.bytes).toString('base64'),
    })),
    ...(!legacy && { readSupport: 'remote-read-v1' as const }),
  });
  const revision = {
    ...record,
    userId,
    installationId,
    id: revisionId,
    source: 'directory',
    state: 'live',
    objectVersion: 'v1',
  };
  const item = {
    userId,
    id: installationId,
    source: 'directory',
    pluginId: manifest.id,
    revisionId,
    revision,
    version: 2,
    url: null,
    name: manifest.name,
    icon: null,
    enabled: true,
    removing: false,
  };
  const stop = new AbortController();
  const session = {
    userId,
    sessionId: randomUUID(),
    domains: [],
    signal: stop.signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
  };
  const connection = {
    userId,
    id: randomUUID(),
    serviceId: randomUUID(),
    revision: 5,
    enabled: true,
    label: 'Work',
    endpoint: 'https://calendar.example.org/private',
    credentialRevision: 1,
    credential: null,
    deviceId: null,
    profileHash: null,
    protocolVersion: '2026-07-28',
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };
  const shape = {
    type: 'object',
    additionalProperties: false,
    properties: { day: { type: 'number', minimum: 1, maximum: 31 } },
    required: ['day'],
  };
  const found = compileTool(
    {
      name: 'listEvents',
      description: 'private',
      inputSchema: shape,
      outputSchema: shape,
      annotations: { readOnlyHint: true },
    },
    'listEvents',
  );
  if (!found) throw Error('test discovery');
  const draft = {
    id: randomUUID(),
    connectionId: connection.id,
    version: 1,
    enabled: true,
    grantHash: null,
    publication: publishTool(found),
    definitionHash: found.definitionHash,
    wireHash: hash([found.wireName]),
  };
  const tool = {
    ...draft,
    grantHash: new CatalogDirectory().confirm(connection, draft),
  };
  const link = {
    ref: 'days',
    toolId: logicalId(tool),
    revision: 5,
    linkId: randomUUID(),
  };
  const stored = {
    ...link,
    version: 2,
    connectionId: connection.id,
    serviceId: connection.serviceId,
    bindingRef: 'calendar',
    grantHash: tool.grantHash,
    definitionHash: tool.definitionHash,
  };
  const personalPlugin = {
    findUnique: vi.fn(async () => structuredClone(item)),
    findFirst: vi.fn(async () => item),
  };
  const read = vi.fn().mockResolvedValue(bytes);
  const storage = { read } as unknown as PluginPackageStorage;

  const query = vi.fn(async (parts: TemplateStringsArray) => {
    if (parts.join('').includes('FROM plugin_read_links')) return [stored];
    return [{ id: installationId }];
  });
  const tx = {
    personalPlugin,
    $queryRaw: query,
    $executeRaw: vi.fn(),
    mcpConnection: {
      findFirst: vi.fn(async () => connection),
    },
    mcpTool: { findFirst: vi.fn(async () => ({ ...tool, connection })) },
  } as unknown as Tx;

  const run = (action: (client: Tx) => Promise<unknown>) => action(tx);
  const db = { personalPlugin, $transaction: run } as unknown as PrismaService;
  const registry = new PluginReadRegistry();
  const lifetime = new AbortController();
  const login = { userId, sessionId: session.sessionId };
  const view: AppReadView = {
    login,
    at: { installationId, ...target },
    viewId: 'month',
    signal: lifetime.signal,
    isCurrent: () => !lifetime.signal.aborted,
  };
  const tickets = new WeakMap<
    object,
    { view: AppReadView; intent: AppIntent }
  >();
  const dispatch = vi.fn(
    async ({ invocation, beforeCall, signal }: AppDispatch) => {
      await beforeCall(signal);
      return { callId: invocation.callId, output: { day: 12 } };
    },
  );
  const service = new PluginAppReadService({
    db,
    storage,
    registry,
    bindings: new PluginReadBindingService(db, storage, registry),
    sessions: {
      watch: (_login: unknown, parent: AbortSignal) => parent,
    } as unknown as AuthSessionLifecycle,
    catalog: new McpCatalogService(db, {}),
    hosts: {
      take(proof, owner, intent) {
        const ticket = tickets.get(proof);
        tickets.delete(proof);
        return ticket &&
          isDeepStrictEqual(owner, ticket.view.login) &&
          isDeepStrictEqual(ticket.intent, intent)
          ? ticket.view
          : null;
      },
    },
    transport: { dispatch },
  });
  const send = vi.fn();
  function request(intent: AppIntent, host = view) {
    const proof = {};
    tickets.set(proof, { view: host, intent: structuredClone(intent) });
    return { session, installationId, proof };
  }
  const input = { ...target, viewId: view.viewId, link };
  const describe = () =>
    service.describePluginAppRead(
      request({ kind: 'input', installationId, body: input }),
      input,
    );
  const prepare = (form: PluginAppInput, day = 12) => {
    const body = { requestId: form.requestId, args: { day } };
    return service.preparePluginAppRead(
      request({ kind: 'prepare', installationId, body }),
      body,
    );
  };
  const decide = (
    approval: PluginAppApproval,
    decision: 'deny' | 'allow' = 'allow',
    host = view,
  ) => {
    const { approvalId, requestId, callId, phase } = approval;
    const body = { approvalId, requestId, callId, phase, decision };
    return service.decidePluginAppRead(
      request({ kind: 'decide', installationId, body }, host),
      body,
      send,
    );
  };
  const pending = async () => prepare(await describe());
  return {
    service,
    describe,
    prepare,
    decide,
    pending,
    dispatch,
    send,
    view,
    session,
    installationId,
    input,
    link,
    stored,
    read,
    stop,
    registry,
    lifetime,
  };
}

describe('app-only plugin reads', () => {
  it('requires an independent live host proof before accessing the package', async () => {
    const f = await fixture();
    await expect(
      f.service.describePluginAppRead(
        {
          session: f.session,
          installationId: f.installationId,
          proof: { instanceId: randomUUID() },
        },
        f.input,
      ),
    ).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });
  it('never treats a legacy tool declaration as an approved package', async () => {
    const f = await fixture(true);
    await expect(f.describe()).rejects.toThrow();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it('gives the host only the closed input and exact preview before consuming a refusal', async () => {
    const f = await fixture();
    const form = await f.describe();
    expect(Object.keys(form).sort()).toEqual([
      'at',
      'expiresAt',
      'inputSchema',
      'link',
      'requestId',
      'viewId',
    ]);
    expect(form.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['day'],
    });
    const approval = await f.prepare(form);
    expect(approval).toMatchObject({
      arguments: { day: 12 },
      service: 'Work',
      origin: 'https://calendar.example.org',
      source: { kind: 'plugin', linkId: f.link.linkId },
    });
    expect(JSON.stringify(approval)).not.toMatch(
      /private|bindingKey|definitionHash|assistantId|conversationId|modelId/,
    );
    await f.decide(approval, 'deny');
    await expect(f.decide(approval)).rejects.toThrow();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(null);
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it('keeps one in-flight owner through re-entry, changed input, wrong window and double-clicks', async () => {
    const f = await fixture();
    const form = await f.describe();
    await expect(f.describe()).rejects.toThrow();
    const approval = await f.prepare(form);
    await expect(f.prepare(form, 8)).rejects.toThrow();
    await expect(f.decide(approval, 'allow', { ...f.view })).rejects.toThrow();
    approval.arguments.day = 20;
    const pair = await Promise.allSettled([
      f.decide(approval),
      f.decide(approval),
    ]);
    expect(pair.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.dispatch.mock.calls[0][0].invocation.arguments).toEqual({
      day: 12,
    });
    expect(f.send).toHaveBeenCalledExactlyOnceWith({
      requestId: form.requestId,
      callId: approval.callId,
      output: { day: 12 },
    });
  });
  it('revalidates compiled fields and discards invalid inputs without dispatch', async () => {
    const f = await fixture();
    const form = await f.describe();
    await expect(f.prepare(form, 32)).rejects.toThrow();
    await expect(f.prepare(form)).rejects.toThrow();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it.each(['login', 'host', 'link', 'grant', 'shutdown'])(
    'blocks %s loss during confirmation',
    async (change) => {
      const f = await fixture();
      const approval = await f.pending();
      if (change === 'login') f.session.sessionId = randomUUID();
      if (change === 'host') f.lifetime.abort();
      if (change === 'link')
        f.registry.invalidate([
          { kind: 'link', userId: f.session.userId, linkId: f.link.linkId },
        ]);
      if (change === 'grant') f.stored.grantHash = '0'.repeat(64);
      if (change === 'shutdown') f.service.onModuleDestroy();
      await expect(f.decide(approval)).rejects.toThrow();
      expect(f.dispatch).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      f.service.onModuleDestroy();
    },
  );
  it.each(['skipped', 'modified', 'callId', 'schema', 'repeat', 'unknown'])(
    'rejects %s at the dispatch boundary and never retries',
    async (kind) => {
      const f = await fixture();
      f.dispatch.mockImplementationOnce(
        async ({ invocation, beforeCall, signal }) => {
          if (kind === 'modified') invocation.arguments.day = 18;
          if (kind !== 'skipped') await beforeCall(signal);
          if (kind === 'repeat') await beforeCall(signal);
          if (kind === 'unknown') throw Error('ambiguous transport failure');
          return {
            callId: kind === 'callId' ? randomUUID() : invocation.callId,
            output: { day: kind === 'schema' ? 42 : 12 },
          };
        },
      );
      const approval = await f.pending();
      await expect(f.decide(approval)).rejects.toThrow();
      await expect(f.decide(approval)).rejects.toThrow();
      expect(f.dispatch).toHaveBeenCalledOnce();
      expect(f.send).not.toHaveBeenCalled();
    },
  );
  it.each(['host', 'request', 'link', 'missed notification'])(
    'drops a late result on %s loss',
    async (change) => {
      const f = await fixture();
      f.dispatch.mockImplementationOnce(
        async ({ invocation, beforeCall, signal }) => {
          await beforeCall(signal);
          if (change === 'host') f.lifetime.abort();
          if (change === 'request') f.stop.abort();
          if (change === 'link')
            f.registry.invalidate([
              { kind: 'link', userId: f.session.userId, linkId: f.link.linkId },
            ]);
          if (change === 'missed notification')
            f.stored.grantHash = 'c'.repeat(64);
          return { callId: invocation.callId, output: { day: 12 } };
        },
      );
      await expect(f.decide(await f.pending())).rejects.toThrow();
      expect(f.send).not.toHaveBeenCalled();
    },
  );
  it('checks the original link again just before the single outbound send', async () => {
    const f = await fixture();
    const sent = vi.fn();
    f.dispatch.mockImplementationOnce(
      async ({ invocation, beforeCall, signal, check }) => {
        await check(signal);
        f.stored.grantHash = 'e'.repeat(64);
        await beforeCall(signal);
        sent();
        return { callId: invocation.callId, output: { day: 12 } };
      },
    );
    await expect(f.decide(await f.pending())).rejects.toThrow();
    expect(sent).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects any change to reviewed parameters even after beforeCall returns', async () => {
    const f = await fixture();
    f.dispatch.mockImplementationOnce(
      async ({ invocation, beforeCall, signal }) => {
        await beforeCall(signal);
        invocation.arguments.day = 29;
        return { callId: invocation.callId, output: { day: 12 } };
      },
    );
    await expect(f.decide(await f.pending())).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
  });
});

import { randomUUID } from 'node:crypto';
import { ErrorCode, validatePluginPackage } from '@best/contracts';
import { compileTool, publishTool } from '@best/mcp-client';
import { ServiceUnavailableException } from '@nestjs/common';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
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
  const pick = {
    ref: 'days',
    toolId: logicalId(tool),
    connectionId: connection.id,
    expectedRevision: 5,
    expectedLinkId: null,
  };
  const link = {
    ref: pick.ref,
    toolId: pick.toolId,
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
  const candidates = vi.fn(async () => [{ ...connection, tools: [tool] }]);
  const query = vi.fn(async (parts: TemplateStringsArray) => {
    if (parts.join('').includes('FROM plugin_read_links')) return [stored];
    return [{ id: installationId }];
  });
  const tx = {
    personalPlugin,
    $queryRaw: query,
    $executeRaw: vi.fn(),
    mcpConnection: {
      findMany: candidates,
      findFirst: vi.fn(async () => connection),
    },
    mcpTool: { findFirst: vi.fn(async () => ({ ...tool, connection })) },
  } as unknown as Tx;
  const commit = vi.fn();
  const run = vi.fn(async (action: (client: Tx) => Promise<unknown>) => {
    const result = await action(tx);
    commit();
    return result;
  });
  const db = { personalPlugin, $transaction: run } as unknown as PrismaService;
  const registry = new PluginReadRegistry();
  const notify = vi.spyOn(registry, 'invalidate');
  const service = new PluginReadBindingService(db, storage, registry);
  const options = () =>
    service.listPluginReadOptions(session, installationId, target);
  const bind = () =>
    service.bindPluginReadTool(session, installationId, { ...target, pick });
  const unbind = () =>
    service.unbindPluginReadTool(session, installationId, {
      ...target,
      linkId: link.linkId,
    });
  const prepare = () =>
    service.prepare(session, { ...target, installationId }, stop.signal);
  return {
    options,
    bind,
    unbind,
    prepare,
    connection,
    tool,
    link,
    session,
    item,
    read,
    candidates,
    run,
    commit,
    notify,
    stop,
  };
}

describe('personal plugin read bindings', () => {
  it('projects real enabled discoveries separately from untrusted declarations', async () => {
    const f = await fixture();
    const result = await f.options();
    expect(result.declaration.mcp[0].label).toBe('Untrusted');
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      connection: { label: 'Work' },
      origin: 'https://calendar.example.org',
    });
    expect(result.links).toEqual([f.link]);
    expect(f.candidates).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          deviceId: null,
          userId: f.session.userId,
          deletedAt: null,
          enabled: true,
        }),
      }),
    );
    expect(JSON.stringify(result)).not.toMatch(
      /private|bindingKey|grantHash|definitionHash|publication/,
    );
    expect(f.notify).not.toHaveBeenCalled();
  });
  it.each(['grant', 'wire', 'protocol', 'endpoint', 'credential'])(
    'filters stale %s evidence from both candidates and links',
    async (key) => {
      const f = await fixture();
      if (key === 'grant') f.tool.grantHash = '0'.repeat(64);
      if (key === 'wire') f.tool.wireHash = '1'.repeat(64);
      if (key === 'protocol') f.connection.protocolVersion = '2025-11-25';
      if (key === 'endpoint') f.connection.endpoint = 'http://localhost';
      if (key === 'credential') f.connection.credentialRevision++;
      expect(await f.options()).toMatchObject({ links: [], candidates: [] });
      await expect(f.bind()).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
      });
    },
  );
  it('rejects a legacy declaration before reading storage or candidates', async () => {
    const f = await fixture(true);
    await expect(f.options()).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.candidates).not.toHaveBeenCalled();
  });
  it('rejects the old version after storage, before a write or notification', async () => {
    const f = await fixture();
    const bytes = await f.read();
    f.read.mockImplementationOnce(() => {
      f.item.version++;
      return bytes;
    });
    await expect(f.unbind()).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(f.notify).not.toHaveBeenCalled();
  });
  it('never uses a mutated caller link or declaration to select a different tool', async () => {
    const f = await fixture();
    const access = await f.prepare();
    access.declaration.tools[0].name = 'foreign';
    expect(access.declaration.tools[0].name).toBe('listEvents');
    const found = await access.transaction((tx) => access.current(tx, f.link));
    expect(found?.binding.wireName).toBe('listEvents');
    for (const patch of [
      { revision: 8 },
      { ref: 'different' },
      { toolId: logicalId({ ...f.tool, version: 2 }) },
    ])
      expect(
        await access.transaction((tx) =>
          access.current(tx, { ...f.link, ...patch }),
        ),
      ).toBeNull();
    f.session.sessionId = randomUUID();
    await expect(
      access.transaction((tx) => access.current(tx, f.link)),
    ).rejects.toThrow();
  });
  it('preserves cancellation before using the prepared access', async () => {
    const f = await fixture();
    const access = await f.prepare();
    f.stop.abort(Error('gone'));
    await expect(
      access.transaction((tx) => access.current(tx, f.link)),
    ).rejects.toThrow('gone');
  });
  it('returns only the four link fields on retry and sends no empty notification', async () => {
    const f = await fixture();
    expect(await f.bind()).toEqual(f.link);
    expect(f.notify).not.toHaveBeenCalled();
  });
  it('invalidates a committed link before rejecting a late session response', async () => {
    const f = await fixture();
    f.session.assertCurrent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new BusinessException(ErrorCode.TOKEN_INVALID));
    await expect(f.unbind()).rejects.toMatchObject({
      code: ErrorCode.TOKEN_INVALID,
    });
    expect(f.notify).toHaveBeenCalledExactlyOnceWith([
      { kind: 'link', userId: f.session.userId, linkId: f.link.linkId },
    ]);
    expect(f.commit.mock.invocationCallOrder.at(-1)).toBeLessThan(
      f.notify.mock.invocationCallOrder[0],
    );
  });
  it('does not publish on a failed commit or repeat a write when notification fails', async () => {
    const f = await fixture();
    f.commit
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw Error('commit failed');
      });
    await expect(f.unbind()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(f.notify).not.toHaveBeenCalled();
    f.notify.mockImplementationOnce(() => {
      throw Error('offline');
    });
    expect(await f.unbind()).toBeNull();
    expect(f.run).toHaveBeenCalledTimes(4);
    expect(f.notify).toHaveBeenCalledOnce();
  });
});

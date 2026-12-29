import { randomUUID } from 'node:crypto';
import { ErrorCode } from '@best/contracts';
import { compileTool, publishTool } from '@best/mcp-client';
import type { McpConnection } from '../../../../../src/generated/prisma/client.js';
import { CatalogDirectory } from '../../../../../src/modules/agent/mcp/catalog/catalog-directory.js';
import {
  hash,
  logicalId,
} from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import {
  pluginReadLinks,
  invalidate,
  reconcileConnection,
  type PickTool,
} from '../../../../../src/modules/agent/plugin/plugin-read-link.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import type { VerifiedRevision } from '../../../../../src/modules/agent/plugin/plugin-read-source.js';

function fixture() {
  const userId = 7;
  const session = {
    userId,
    sessionId: randomUUID(),
    domains: [],
    signal: new AbortController().signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
  };
  const verified: VerifiedRevision = {
    at: {
      userId,
      source: 'directory',
      pluginId: 'calendar',
      version: 3,
      installationId: randomUUID(),
      revisionId: randomUUID(),
      packageDigest: 'a'.repeat(64),
    },
    declared: {
      tools: [{ id: 'days', binding: 'calendar', name: 'dates' }],
      mcp: [{ id: 'calendar', label: 'Calendar', transport: 'remote' }],
    },
  };
  const connection: McpConnection = {
    userId,
    id: randomUUID(),
    serviceId: randomUUID(),
    revision: 4,
    label: 'Calendar',
    enabled: true,
    protocolVersion: '2026-07-28',
    endpoint: 'https://calendar.example.org/mcp',
    credential: null,
    credentialRevision: 1,
    deviceId: null,
    profileHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };
  const shape = {
    type: 'object',
    properties: { day: { type: 'number', minimum: 1, maximum: 31 } },
    required: ['day'],
    additionalProperties: false,
  };
  const definition = compileTool(
    {
      name: 'dates',
      description: 'calendar',
      inputSchema: shape,
      outputSchema: shape,
      annotations: { readOnlyHint: true },
    },
    'dates',
  );
  if (!definition) throw Error('invalid test definition');
  const draft = {
    id: randomUUID(),
    version: 1,
    enabled: true,
    connectionId: connection.id,
    definitionHash: definition.definitionHash,
    publication: publishTool(definition),
    wireHash: hash([definition.wireName]),
    grantHash: null,
  };
  const grantHash = new CatalogDirectory().confirm(connection, draft);
  const tool = { ...draft, connection, grantHash };
  const pick: PickTool = {
    ref: 'days',
    connectionId: connection.id,
    toolId: logicalId(tool),
    expectedRevision: 4,
    expectedLinkId: null,
  };
  const link = {
    ref: pick.ref,
    bindingRef: 'calendar',
    linkId: randomUUID(),
    previousLinkId: randomUUID(),
    version: 3,
    toolId: pick.toolId,
    connectionId: connection.id,
    serviceId: connection.serviceId,
    revision: 4,
    definitionHash: tool.definitionHash,
    grantHash,
  };
  const records: Record<string, unknown>[] = [];
  const query = vi.fn(async (parts: TemplateStringsArray) => {
    const sql = parts.join('?');
    if (sql.includes('FROM plugin_read_links')) return records;
    return [{ id: session.sessionId }];
  });
  const execute = vi.fn();
  const findFirst = vi.fn().mockResolvedValue(tool);
  const tx = {
    $queryRaw: query,
    $executeRaw: execute,
    mcpTool: { findFirst },
    mcpConnection: {
      findFirst: vi.fn().mockResolvedValue({ ...connection, revision: 5 }),
    },
  } as unknown as Tx;
  const assertCurrent = vi.fn();
  const links = pluginReadLinks({ inspect: vi.fn(), assertCurrent });
  const bind = (input: PickTool = pick) =>
    links.bind(tx, session, verified, input);
  const current = () => links.current(tx, session, verified, link.linkId);
  return {
    userId,
    session,
    verified,
    connection,
    tool,
    pick,
    link,
    records,
    query,
    execute,
    findFirst,
    tx,
    assertCurrent,
    links,
    bind,
    current,
  };
}

describe('plugin tool links', () => {
  it('pins only a restored personal read and never copies the publication or grant into the pin', async () => {
    const f = fixture();
    const result = await f.bind();
    const real = await new CatalogDirectory().resolve(
      f.tx,
      { userId: f.userId },
      f.pick.toolId,
    );
    expect(result.pin).toEqual({
      at: f.verified.at,
      linkId: expect.any(String),
      ref: 'days',
      bindingRef: 'calendar',
      connectionId: f.connection.id,
      serviceId: f.connection.serviceId,
      revision: 4,
      toolId: f.pick.toolId,
      definitionHash: f.tool.definitionHash,
      bindingKey: real?.bindingKey,
    });
    expect(result.changes).toEqual([]);
    expect(f.assertCurrent).toHaveBeenCalledBefore(f.findFirst);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.query.mock.calls[0][0].join('')).toContain('plugin_catalogs');
    expect(f.session.assertLive).toHaveBeenCalledTimes(2);
  });

  it.each([
    'serviceId',
    'userId',
    'definitionHash',
    'grantHash',
    'bindingKey',
    'wireName',
  ])('rejects a self-asserted %s before SQL', async (key) => {
    const f = fixture();
    await expect(f.bind({ ...f.pick, [key]: 'forged' })).rejects.toMatchObject({
      reason: 'invalid',
    });
    expect(f.query).not.toHaveBeenCalled();
  });

  it.each([
    'owner',
    'tool',
    'slot',
    'duplicate',
    'wire',
    'target',
    'revision',
    'version',
    'publication',
    'grant',
    'credential',
    'missing',
  ])('denies a mismatched %s without creating a slot', async (key) => {
    const f = fixture();
    const d = f.verified.declared;
    switch (key) {
      case 'owner':
        f.session.userId++;
        break;
      case 'tool':
        d.tools = [];
        break;
      case 'slot':
        d.mcp = [];
        break;
      case 'duplicate':
        d.tools = [...d.tools!, ...d.tools!];
        break;
      case 'wire':
        d.tools![0].name = 'unreviewed';
        break;
      case 'target':
        f.pick.connectionId = randomUUID();
        break;
      case 'revision':
        f.pick.expectedRevision++;
        break;
      case 'version':
        f.tool.version++;
        break;
      case 'publication':
        f.findFirst.mockResolvedValue({ ...f.tool, publication: null });
        break;
      case 'grant':
        f.tool.grantHash = 'a'.repeat(64);
        break;
      case 'credential':
        f.connection.credentialRevision++;
        break;
      case 'missing':
        f.findFirst.mockResolvedValue(null);
        break;
    }
    await expect(f.bind()).rejects.toMatchObject({ reason: 'denied' });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('stops at failed installation verification or a cancelled login', async () => {
    const f = fixture();
    f.assertCurrent.mockRejectedValueOnce(Error('changed'));
    await expect(f.bind()).rejects.toThrow('changed');
    f.session.signal = AbortSignal.abort(Error('closed'));
    await expect(f.bind()).rejects.toThrow('closed');
    expect(f.findFirst).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('returns the same id for identical insert and swap retries but rejects a stale expectation', async () => {
    const f = fixture();
    f.records.push(f.link);
    for (const expectedLinkId of [null, f.link.linkId, f.link.previousLinkId]) {
      const result = await f.bind({ ...f.pick, expectedLinkId });
      expect(result.pin.linkId).toBe(f.link.linkId);
      expect(result.changes).toEqual([]);
    }
    await expect(
      f.bind({ ...f.pick, expectedLinkId: randomUUID() }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('requires explicit replacement of all siblings on connection switch', async () => {
    const f = fixture();
    const old = { ...f.link, connectionId: randomUUID() };
    const sibling = { ...old, ref: 'years', linkId: randomUUID() };
    f.records.push(old, sibling);
    const pick = { ...f.pick, expectedLinkId: old.linkId };
    for (const expectedSlotLinkIds of [
      undefined,
      [old.linkId],
      [old.linkId, old.linkId],
      [old.linkId, randomUUID()],
    ]) {
      await expect(
        f.bind({ ...pick, expectedSlotLinkIds }),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    }
    expect(f.execute).not.toHaveBeenCalled();
    const result = await f.bind({
      ...pick,
      expectedSlotLinkIds: [sibling.linkId, old.linkId],
    });
    expect(result.pin.linkId).not.toBe(old.linkId);
    expect(result.changes).toEqual(
      [old, sibling].map(({ linkId }) => ({
        kind: 'link',
        userId: f.userId,
        linkId,
      })),
    );
  });

  it.each([
    'version',
    'revision',
    'connectionId',
    'serviceId',
    'definitionHash',
    'grantHash',
    'bindingRef',
    'toolId',
  ])('fails closed for changed stored %s', async (key) => {
    const f = fixture();
    f.records.push({
      ...f.link,
      [key]:
        key === 'toolId' ? logicalId({ ...f.tool, version: 2 }) : 'changed',
    });
    expect(await f.current()).toBeNull();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('has no fallback for missing links and does not remove a later replacement', async () => {
    const f = fixture();
    expect(await f.current()).toBeNull();
    expect(
      await f.links.unbind(f.tx, f.session, f.verified, f.link.linkId),
    ).toEqual([]);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.findFirst).not.toHaveBeenCalled();
  });

  it('returns precise post-commit scopes from deleted rows and the original connection', async () => {
    const f = fixture();
    f.records.push({ linkId: f.link.linkId });
    const { userId, installationId, revisionId } = f.verified.at;
    const link = { kind: 'link', userId, linkId: f.link.linkId };
    expect(await invalidate(f.tx, userId, installationId, revisionId)).toEqual([
      link,
    ]);
    expect(await reconcileConnection(f.tx, f.connection)).toEqual([
      {
        kind: 'connection',
        userId,
        connectionId: f.connection.id,
        serviceId: f.connection.serviceId,
        revision: 4,
      },
      link,
    ]);
  });
  it('reloads only currently verified links and never rewrites a stale target', async () => {
    const f = fixture();
    f.verified.declared.tools!.push({
      id: 'alternate',
      binding: 'calendar',
      name: 'dates',
    });
    f.records.push(f.link, {
      ...f.link,
      ref: 'alternate',
      linkId: randomUUID(),
      serviceId: randomUUID(),
    });
    const pins = await f.links.list(f.tx, f.session, f.verified);
    expect(pins.map((p) => p.linkId)).toEqual([f.link.linkId]);
    expect(f.findFirst).toHaveBeenCalledTimes(2);
    expect(f.execute).not.toHaveBeenCalled();
  });
});

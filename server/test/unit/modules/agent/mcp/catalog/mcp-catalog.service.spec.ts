import { randomBytes, randomUUID } from 'node:crypto';
import { mcpToolAlias } from '@best/contracts';
import {
  estimateMcpTokens,
  compileTool,
  describeTool,
  publishTool,
  restoreTool,
} from '@best/mcp-client';
import type { ReadInvalidation } from '../../../../../../src/modules/agent/plugin/plugin-read-source.js';
import { CatalogDirectory } from '../../../../../../src/modules/agent/mcp/catalog/catalog-directory.js';
import type { PrismaService } from '../../../../../../src/database/prisma.service.js';
import type {
  McpConnection,
  McpTool,
} from '../../../../../../src/generated/prisma/client.js';
import {
  McpCatalogService,
  type CatalogSnapshot,
} from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import {
  hash,
  logicalId,
} from '../../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import { selectionProof } from '../../../../../../src/modules/agent/mcp/catalog/catalog-selection.js';

const digest = () => randomBytes(32).toString('hex');
const owner = { userId: 1 };
const endpoint = 'https://catalog.example.org/mcp';
function discovered(
  name = 'measure',
  limit = 100,
  description = 'external description',
) {
  const shape = {
    type: 'object',
    additionalProperties: false,
    properties: { value: { type: 'number', minimum: 0, maximum: limit } },
    required: ['value'],
  };
  const raw = {
    name,
    description,
    inputSchema: shape,
    outputSchema: shape,
    annotations: { readOnlyHint: true },
  };
  const definition = compileTool(raw, name);
  if (!definition) throw new Error('fixture');
  return definition;
}
const declaration = publishTool(discovered());
const snapshot: CatalogSnapshot = {
  protocolVersion: '2026-07-28',
  tools: [discovered()],
  unsupported: [],
};
const row: McpConnection = {
  ...owner,
  id: randomUUID(),
  serviceId: randomUUID(),
  revision: 4,
  endpoint,
  enabled: true,
  label: 'Personal',
  credential: null,
  credentialRevision: 1,
  protocolVersion: snapshot.protocolVersion,
  deviceId: null,
  profileHash: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};
const at = { connectionId: row.id, expectedRevision: row.revision };

function fixture(notify?: (changes: readonly ReadInvalidation[]) => void) {
  const tx = {
    $queryRaw: vi
      .fn()
      .mockImplementation(async (sql: TemplateStringsArray) =>
        sql[0].includes('FROM users') ? [{ id: 1 }] : [],
      ),
    $executeRaw: vi.fn().mockResolvedValue(0),
    mcpConnection: {
      findFirst: vi.fn().mockResolvedValue(row),
      update: vi.fn().mockResolvedValue({ ...row, revision: 5 }),
    },
    mcpTool: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn(),
      createMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
    },
    mcpDevice: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  const prisma = {
    $transaction: vi.fn((action: (client: typeof tx) => Promise<unknown>) =>
      action(tx),
    ),
  };
  const service = new McpCatalogService(
    prisma as unknown as PrismaService,
    undefined,
    notify,
  );
  return { tx, prisma, service };
}

function tool(): McpTool {
  const item = {
    id: randomUUID(),
    connectionId: row.id,
    wireHash: hash([declaration.wireName]),
    definitionHash: declaration.definitionHash,
    enabled: true,
    version: 1,
  };
  const draft = { ...item, publication: declaration, grantHash: null };
  return { ...draft, grantHash: new CatalogDirectory().confirm(row, draft) };
}

describe('MCP catalog', () => {
  it('aggregates tool usage only when requested, counting valid tools', async () => {
    const { service, tx } = fixture();
    const approved = tool();
    const wrong = randomUUID();
    const findMany = vi.fn().mockResolvedValue([
      {
        ...row,
        tools: [
          approved,
          { ...approved, enabled: false },
          { ...approved, grantHash: null },
          { ...approved, publication: null },
          { ...approved, connectionId: wrong },
        ],
      },
      { ...row, id: randomUUID(), serviceId: randomUUID(), tools: [] },
    ]);
    Object.assign(tx.mcpConnection, { findMany });
    const ordinary = await service.list(owner);
    expect(ordinary[0]).not.toHaveProperty('toolTokens');
    expect(findMany).toHaveBeenCalledOnce();
    findMany.mockClear();
    const [first, second] = await service.list(owner, undefined, true);
    expect(findMany).toHaveBeenCalledOnce();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: owner.userId, deviceId: null, deletedAt: null },
        include: expect.objectContaining({
          tools: expect.objectContaining({ where: { enabled: true } }),
        }),
      }),
    );
    expect(tx.mcpTool.findMany).not.toHaveBeenCalled();
    expect(tx.mcpTool.findFirst).not.toHaveBeenCalled();
    const tokens = await estimateMcpTokens([
      {
        name: mcpToolAlias(logicalId(approved)),
        description: describeTool(declaration).description,
        inputSchema: declaration.declaration.inputSchema,
      },
    ]);
    expect(tokens).toBeGreaterThan(0);
    expect(first.toolCount).toBe(1);
    expect(first.toolTokens).toBe(tokens);
    expect(second).not.toHaveProperty('toolTokens');
    expect(second).not.toHaveProperty('toolCount');
    for (const field of ['tools', 'publication', 'credential', 'endpoint'])
      expect(first).not.toHaveProperty(field);
  });

  it('keeps the management list usable if estimation fails after commit', async () => {
    const { service, tx, prisma } = fixture();
    Object.assign(tx.mcpConnection, {
      findMany: vi.fn().mockResolvedValue([{ ...row, tools: [tool()] }]),
    });
    let committed = false;
    prisma.$transaction.mockImplementationOnce(async (action) => {
      const rows = await action(tx);
      committed = true;
      return rows;
    });
    let observed = false;
    const spy = vi
      .spyOn(CatalogDirectory.prototype, 'toolUsage')
      .mockImplementationOnce(async () => {
        observed = committed;
        throw new Error('unavailable');
      });
    try {
      const list = await service.list(owner, undefined, true);
      expect(observed).toBe(true);
      expect(list).toHaveLength(1);
      expect(list[0].connectionId).toBe(row.id);
      expect(list[0]).not.toHaveProperty('toolTokens');
      expect(list[0]).not.toHaveProperty('toolCount');
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects unknown authority, device inputs and invalid or cancelled writes before any SQL', async () => {
    const { service, prisma } = fixture();
    for (const endpoint of [
      'http://catalog.example.org',
      'https://10.0.0.1',
      'https://x.local',
      'https://x.org:9000',
      'https://x.org/%2e',
      'https://x.org/a/../b',
      'https://x.org//a',
      'https://u@x.org',
      'https://x.org/?private=1',
      'https://foo..com',
    ]) {
      await expect(
        service.createRemote(1, { label: 'Public', endpoint }),
      ).rejects.toMatchObject({ reason: 'invalid' });
    }
    await expect(
      service.publish(owner, at, {
        ...snapshot,
        unsupported: [declaration.wireName],
      }),
    ).rejects.toMatchObject({ reason: 'invalid' });
    await expect(
      service.publish(owner, at, {
        ...snapshot,
        tools: Array(257).fill(discovered()),
      }),
    ).rejects.toMatchObject({ reason: 'invalid' });
    await expect(
      service.publish(owner, at, snapshot, AbortSignal.abort()),
    ).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(
      service.list({
        ...owner,
        device: { deviceId: randomUUID(), keyHash: 'unknown', generation: 1 },
      }),
    ).rejects.toMatchObject({ reason: 'invalid' });
    await expect(
      service.list({ ...owner, lease: 'request' } as typeof owner),
    ).rejects.toMatchObject({ reason: 'invalid' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('requires a complete validated publication and never trusts a hint or display field', async () => {
    const { service, prisma } = fixture();
    for (const invalid of [
      declaration,
      restoreTool(declaration)!,
      { ...discovered() },
      {
        wireName: declaration.wireName,
        definitionHash: declaration.definitionHash,
        readOnlyHint: true,
      },
      { ...declaration, definitionHash: digest() },
      { ...declaration, wireName: 'other' },
      {
        ...declaration,
        declaration: { ...declaration.declaration, sourceHash: digest() },
      },
      {
        ...declaration,
        declaration: {
          ...declaration.declaration,
          inputSchema: { type: 'object', additionalProperties: true },
        },
      },
    ]) {
      await expect(
        service.publish(owner, at, {
          ...snapshot,
          tools: [invalid as typeof declaration],
        }),
      ).rejects.toMatchObject({ reason: 'invalid' });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('projects disabled tools without administrator configuration and persists only the verified data', async () => {
    const { service, tx } = fixture();
    const second = discovered('Measure');
    const found = await service.publish(owner, at, {
      ...snapshot,
      tools: [discovered(), second],
    });
    expect(found.tools.list).toHaveLength(2);
    expect(found.tools.list[0]).toMatchObject({
      ...describeTool(declaration),
      status: 'disabled',
      revision: 5,
    });
    expect(found.tools.list[0].id).not.toBe(found.tools.list[1].id);
    const record = tx.mcpTool.createMany.mock.calls[0][0].data[0];
    expect(record).toMatchObject({
      enabled: false,
      grantHash: null,
      publication: declaration,
    });
    expect(Object.keys(record.publication).sort()).toEqual([
      'declaration',
      'definitionHash',
      'wireName',
    ]);
    for (const item of [found, record])
      expect(JSON.stringify(item)).not.toContain('external description');
    for (const key of [
      'inputSchema',
      'declaration',
      'definitionHash',
      'sourceHash',
    ])
      expect(JSON.stringify(found)).not.toContain(key);
    expect(tx.mcpConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: row.id,
          userId: 1,
          revision: 4,
          serviceId: row.serviceId,
          deletedAt: null,
        },
      }),
    );
    tx.mcpTool.findFirst.mockResolvedValue({ ...record, connection: row });
    expect(await service.resolve(owner, logicalId(record))).toBeNull();
    expect(
      await service.definition(owner, logicalId(record), digest()),
    ).toBeNull();
    await service.setToolEnabled(owner, at, logicalId(record), true);
    expect(tx.mcpTool.findFirst).toHaveBeenLastCalledWith({
      where: { id: record.id.replaceAll('-', ''), connectionId: row.id },
    });
    expect(tx.mcpTool.update).toHaveBeenCalledWith({
      where: { id: record.id },
      data: {
        enabled: true,
        grantHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
  });

  it('invalidates previously enabled declarations on a changed definition, protocol or grant', async () => {
    const { service, tx } = fixture();
    const original = tool();
    tx.mcpTool.findMany.mockResolvedValue([original]);
    const same = await service.publish(owner, at, snapshot);
    expect(same.tools.list[0]).toMatchObject({
      id: logicalId(original),
      status: 'available',
    });
    for (const next of [
      discovered('measure', 20),
      discovered('measure', 100, 'updated external description'),
    ]) {
      const updated = await service.publish(owner, at, {
        ...snapshot,
        tools: [next],
      });
      expect(updated.tools.list[0]).toMatchObject({
        id: logicalId({ ...original, version: 2 }),
        status: 'disabled',
      });
    }
    await service.publish(owner, at, {
      ...snapshot,
      protocolVersion: '2025-11-25',
    });
    expect(tx.mcpTool.createMany.mock.lastCall![0].data[0]).toMatchObject({
      enabled: false,
      grantHash: null,
    });
    for (const patch of [
      { grantHash: digest() },
      { publication: null },
      { wireHash: digest() },
    ]) {
      tx.mcpTool.findMany.mockResolvedValue([{ ...original, ...patch }]);
      const changed = await service.publish(owner, at, snapshot);
      expect(changed.tools.list[0].status).toBe('disabled');
    }
  });

  it('loads a strict definition only for the current personal binding and never exposes it via resolve', async () => {
    const { service, tx } = fixture();
    const original = tool();
    const id = logicalId(original);
    tx.mcpTool.findFirst.mockResolvedValue({ ...original, connection: row });
    const binding = await service.resolve(owner, id);
    expect(binding).not.toBeNull();
    expect(binding).not.toHaveProperty('declaration');
    const key = binding!.bindingKey;
    const def = await service.definition(owner, id, key);
    expect(def?.input.safeParse({ value: 1 }).success).toBe(true);
    expect(def?.input.safeParse({ value: 101 }).success).toBe(false);
    expect(def?.output.safeParse({ value: 1, extra: 1 }).success).toBe(false);
    expect(await service.definition(owner, id, digest())).toBeNull();
    expect(
      await service.definition(owner, id, key, AbortSignal.abort()),
    ).toBeNull();
    for (const patch of [
      { userId: 2 },
      { serviceId: randomUUID() },
      { credentialRevision: 2 },
      { endpoint: endpoint + '/v2' },
      { deviceId: randomUUID(), profileHash: digest() },
      { revision: 5 },
      { protocolVersion: null },
    ]) {
      tx.mcpTool.findFirst.mockResolvedValue({
        ...original,
        connection: { ...row, ...patch },
      });
      expect(await service.definition(owner, id, key)).toBeNull();
    }
    for (const patch of [
      { enabled: false },
      { grantHash: digest() },
      { publication: null },
      { publication: { ...declaration, wireName: 'other' } },
      { definitionHash: digest() },
      { wireHash: digest() },
    ]) {
      tx.mcpTool.findFirst.mockResolvedValue({
        ...original,
        ...patch,
        connection: row,
      });
      expect(await service.definition(owner, id, key)).toBeNull();
    }
  });

  it('discards pending consent on a second refresh or explicit invalidation', async () => {
    const { service, tx } = fixture();
    const disable = vi.fn();
    Object.assign(tx.mcpTool, { updateMany: disable });
    await service.beginRefresh(owner, at);
    expect(tx.mcpConnection.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { protocolVersion: null, revision: { increment: 1 } },
      }),
    );
    expect(disable).not.toHaveBeenCalled();
    tx.mcpConnection.findFirst.mockResolvedValue({
      ...row,
      protocolVersion: null,
    });
    await service.beginRefresh(owner, at);
    await service.invalidate(owner, at);
    expect(disable).toHaveBeenCalledTimes(2);
    expect(disable).toHaveBeenCalledWith({
      where: { connectionId: row.id },
      data: { enabled: false, grantHash: null },
    });
  });

  it('rejects old digest-only rows and malformed stored publications even with an enabled flag', async () => {
    const { service, tx } = fixture();
    for (const publication of [
      null,
      { ...declaration, definitionHash: digest() },
    ]) {
      const item = { ...tool(), publication };
      tx.mcpTool.findMany.mockResolvedValue([item]);
      tx.mcpTool.findFirst.mockResolvedValue(item);
      expect(await service.tools(owner, row.id)).toEqual({ list: [] });
      await expect(
        service.setToolEnabled(owner, at, logicalId(item), true),
      ).rejects.toMatchObject({ reason: 'denied' });
    }
    expect(tx.mcpTool.update).not.toHaveBeenCalled();
  });

  it('accepts only the minimal paired host publication and never inherits a previous local decision', async () => {
    const { service, tx, prisma } = fixture();
    const device = { deviceId: randomUUID(), keyHash: digest(), generation: 2 };
    const desktop = { ...owner, device };
    const local = {
      ...row,
      endpoint: null,
      deviceId: device.deviceId,
      profileHash: digest(),
    };
    const previous = tool();
    previous.grantHash = new CatalogDirectory().confirm(local, previous);
    for (const tools of [
      [discovered()],
      [{ ...declaration, definitionHash: digest() }],
      [{ ...declaration, argv: [] }],
    ]) {
      await expect(
        service.publish(desktop, at, { ...snapshot, tools }),
      ).rejects.toMatchObject({ reason: 'invalid' });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
    tx.mcpDevice.findFirst.mockResolvedValue(device);
    tx.mcpConnection.findFirst.mockResolvedValue(local);
    tx.mcpConnection.update.mockResolvedValue({ ...local, revision: 5 });
    tx.mcpTool.findMany.mockResolvedValue([previous]);
    const result = await service.publish(desktop, at, {
      ...snapshot,
      tools: [structuredClone(declaration)],
    });
    expect(result.tools.list[0]).toMatchObject({
      transport: 'stdio',
      status: 'disabled',
      id: logicalId(previous),
    });
    expect(
      tx.mcpTool.createMany.mock.lastCall![0].data[0].grantHash,
    ).toBeNull();
    await expect(service.beginRefresh(desktop, at)).rejects.toMatchObject({
      reason: 'denied',
    });
  });

  it('checks the active owner, device generation and revision before changing a directory', async () => {
    const { service, tx } = fixture();
    tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(service.publish(owner, at, snapshot)).rejects.toMatchObject({
      reason: 'denied',
    });
    const device = { deviceId: randomUUID(), keyHash: digest(), generation: 3 };
    await expect(
      service.publish({ ...owner, device }, at, {
        ...snapshot,
        tools: [declaration],
      }),
    ).rejects.toMatchObject({ reason: 'denied' });
    expect(tx.mcpDevice.findFirst).toHaveBeenCalledWith({
      where: {
        userId: 1,
        id: device.deviceId,
        keyHash: device.keyHash,
        generation: 3,
        revokedAt: null,
      },
    });
    tx.mcpConnection.findFirst.mockResolvedValueOnce(null);
    await expect(service.publish(owner, at, snapshot)).rejects.toMatchObject({
      reason: 'denied',
    });
    expect(tx.mcpConnection.findFirst).toHaveBeenCalledWith({
      where: {
        userId: 1,
        id: row.id,
        deviceId: null,
        revision: 4,
        deletedAt: null,
      },
    });
    expect(tx.mcpTool.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects late cancellation inside the transaction and maps database faults to fixed errors', async () => {
    const { service, tx } = fixture();
    const stop = new AbortController();
    tx.mcpConnection.update.mockImplementationOnce(() => {
      stop.abort();
      return { ...row, revision: 5 };
    });
    await expect(
      service.publish(owner, at, snapshot, stop.signal),
    ).rejects.toMatchObject({ reason: 'cancelled' });
    tx.mcpConnection.update.mockRejectedValueOnce(new Error('private details'));
    await expect(service.publish(owner, at, snapshot)).rejects.toThrow(
      /^unavailable$/,
    );
    tx.$queryRaw.mockRejectedValue(new Error('private details'));
    expect(await service.resolve(owner, logicalId(tool()))).toBeNull();
    expect(await service.current(owner, at)).toBe(false);
  });

  it('binds the original attempt and source without saving raw authorization content', async () => {
    const turn = { conversationId: randomUUID(), assistantId: randomUUID() };
    const item = {
      toolId: logicalId(tool()),
      source: { kind: 'direct' as const },
      bindingKey: digest(),
    };
    const proof = selectionProof(owner, turn, item);
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(
      selectionProof(owner, { ...turn, assistantId: randomUUID() }, item),
    ).not.toBe(proof);
    expect(
      selectionProof(owner, turn, {
        ...item,
        source: { kind: 'skill', skill: { id: randomUUID(), version: 1 } },
      }),
    ).not.toBe(proof);
    const { service, prisma } = fixture();
    await expect(
      service.recordSelection(owner, turn, [item, item]),
    ).rejects.toMatchObject({ reason: 'invalid' });
    await expect(
      service.recordSelection(owner, turn, [
        { ...item, source: { kind: 'untrusted' } as never },
      ]),
    ).rejects.toMatchObject({ reason: 'invalid' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
describe('remote catalog plugin invalidation', () => {
  const change = {
    kind: 'connection',
    ...owner,
    connectionId: row.id,
    serviceId: row.serviceId,
    revision: row.revision,
  };

  it.each([
    'replace',
    'credential',
    'connection',
    'tool',
    'remove',
    'suspend',
    'invalidate',
    'publish',
  ])(
    'reconciles %s inside the original write and notifies once after commit',
    async (kind) => {
      const notify = vi.fn();
      const { tx, prisma, service } = fixture(notify);
      const linkId = randomUUID();
      const original = tool();
      tx.mcpTool.findFirst.mockResolvedValue(original);
      tx.$queryRaw
        .mockResolvedValueOnce([{ id: owner.userId }])
        .mockResolvedValueOnce([{ linkId }]);
      const committed = vi.fn();
      prisma.$transaction.mockImplementationOnce(async (action) => {
        const result = await action(tx);
        expect(tx.mcpConnection.update).toHaveBeenCalledOnce();
        expect(tx.mcpConnection.findFirst).toHaveBeenLastCalledWith({
          where: {
            id: row.id,
            userId: owner.userId,
            deviceId: null,
            revision: row.revision + 1,
          },
          select: {
            serviceId: true,
            revision: true,
            enabled: true,
            deletedAt: true,
          },
        });
        expect(tx.$executeRaw).toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
        committed();
        return result;
      });
      switch (kind) {
        case 'replace':
          await service.replaceRemote(owner.userId, at, {
            endpoint,
            label: 'Updated',
          });
          break;
        case 'credential':
          await service.replaceCredential(owner.userId, at, null);
          break;
        case 'connection':
          await service.setEnabled(owner, { ...at, enabled: false });
          break;
        case 'tool':
          await service.setToolEnabled(owner, at, logicalId(original), false);
          break;
        case 'remove':
          expect(await service.remove(owner, at)).toBeUndefined();
          break;
        case 'suspend':
          await service.beginRefresh(owner, at);
          break;
        case 'invalidate':
          await service.invalidate(owner, at);
          break;
        case 'publish':
          await service.publish(owner, at, snapshot);
          break;
      }
      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(committed).toHaveBeenCalledBefore(notify);
      expect(notify).toHaveBeenCalledExactlyOnceWith([
        change,
        { kind: 'link', ...owner, linkId },
      ]);
    },
  );

  it('propagates a link SQL failure without notifying or repeating the write', async () => {
    const notify = vi.fn();
    const { service, tx, prisma } = fixture(notify);
    tx.$executeRaw.mockRejectedValueOnce(Error('private details'));
    await expect(service.remove(owner, at)).rejects.toThrow(/^unavailable$/);
    expect(tx.mcpTool.deleteMany).toHaveBeenCalledOnce();
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not notify on failed commit, stale revision or cancellation before commit', async () => {
    const notify = vi.fn();
    const { service, tx, prisma } = fixture(notify);
    prisma.$transaction.mockImplementationOnce(async (action) => {
      await action(tx);
      throw Error('commit failed');
    });
    await expect(service.invalidate(owner, at)).rejects.toThrow(
      /^unavailable$/,
    );
    tx.mcpConnection.findFirst.mockResolvedValueOnce(null);
    await expect(service.invalidate(owner, at)).rejects.toThrow(/^denied$/);
    const stop = new AbortController();
    tx.$executeRaw.mockImplementationOnce(() => {
      stop.abort();
      return 0;
    });
    await expect(service.invalidate(owner, at, stop.signal)).rejects.toThrow(
      /^cancelled$/,
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['throw', 'reject'])(
    'ignores a listener %s without turning a committed update into failure',
    async (kind) => {
      const notify = vi.fn(() => {
        if (kind === 'throw') throw Error('not delivered');
        return Promise.reject(Error('not delivered'));
      });
      const { service, tx, prisma } = fixture(notify);
      await expect(service.beginRefresh(owner, at)).resolves.toMatchObject({
        revision: 5,
      });
      expect(notify).toHaveBeenCalledExactlyOnceWith([change]);
      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(tx.mcpConnection.update).toHaveBeenCalledOnce();
    },
  );

  it('leaves a device edit entirely outside the plugin store', async () => {
    const notify = vi.fn();
    const { service, tx } = fixture(notify);
    const device = { deviceId: randomUUID(), generation: 1, keyHash: digest() };
    const local = {
      ...row,
      deviceId: device.deviceId,
      profileHash: digest(),
      endpoint: null,
    };
    tx.mcpDevice.findFirst.mockResolvedValue(device);
    tx.mcpConnection.findFirst.mockResolvedValue(local);
    tx.mcpConnection.update.mockResolvedValue({ ...local, revision: 5 });
    await service.remove({ ...owner, device }, at);
    expect(tx.mcpConnection.findFirst).toHaveBeenCalledOnce();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });
});

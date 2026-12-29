import { createHash, randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { ErrorCode } from '@best/contracts';
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { PluginCleanup } from '../../../../../src/modules/agent/plugin/plugin-cleanup.js';
import * as links from '../../../../../src/modules/agent/plugin/plugin-read-link.js';
import type { NotifyReadInvalidations } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import { PluginService } from '../../../../../src/modules/agent/plugin/plugin.service.js';
import type { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

const userId = 101;
const id = randomUUID();
const second = randomUUID();
const input = {
  operationId: randomUUID(),
  url: 'https://calendar.example.org/month',
  name: '日历',
};
const item = {
  id,
  userId,
  name: input.name,
  url: input.url,
  icon: null,
  enabled: true,
  version: 2,
};
const expectedVersion = 2;

function fixture(notify?: NotifyReadInvalidations) {
  const session = {
    userId,
    sessionId: randomUUID(),
    domains: [],
    signal: new AbortController().signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn().mockResolvedValue(undefined),
  };
  const catalog = { userId, catalogVersion: 8, pinsVersion: 3 };
  const db = {
    $executeRaw: vi.fn(),
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([catalog])
      .mockResolvedValue([{ id: session.sessionId }]),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) =>
      run(db),
    ),
    pluginCatalog: {
      update: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(catalog),
    },
    personalPlugin: {
      create: vi.fn().mockResolvedValue({ id }),
      update: vi.fn(),
      delete: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(item),
      findMany: vi.fn().mockResolvedValue([item]),
    },
    pluginPin: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi
        .fn()
        .mockResolvedValue([
          { installationId: id },
          { installationId: second },
        ]),
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    pluginOperation: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
    },
  };
  return {
    session,
    catalog,
    db,
    service: new PluginService(
      db as unknown as PrismaService,
      {} as PluginPackageStorage,
      notify,
    ),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
});

it('serves a versioned catalog and an isolated legacy projection with identical pins', async () => {
  const { db, service, session, catalog } = fixture();
  const readDeclaration = {
    kind: 'remote-read',
    version: 1,
    chatTools: ['listEvents'],
    tools: [{ id: 'listEvents', binding: 'cal', name: 'listEvents' }],
    mcp: [{ id: 'cal', label: '日历', transport: 'remote' }],
  };
  const revisionId = randomUUID();
  const owner = { userId, source: 'directory', pluginId: 'calendar' };
  const row = {
    ...item,
    ...owner,
    id: second,
    url: null,
    revisionId,
    removing: false,
    revision: {
      ...owner,
      id: revisionId,
      installationId: second,
      state: 'live',
      packageVersion: '1.0.0',
      packageDigest: 'a'.repeat(64),
      summary: {
        name: item.name,
        kind: 'hybrid',
        sidebarView: 'main',
        openViews: ['main'],
        requestedPermissions: [],
        unsupported: [],
        readDeclaration,
      },
    },
  };
  db.personalPlugin.findMany.mockResolvedValue([item, row]);
  const old = await service.listPluginCatalog(session);
  expect(old).not.toHaveProperty('protocolVersion');
  expect(old.list[1]).not.toHaveProperty('readDeclaration');
  expect(old.list[1]).toMatchObject({ unsupported: ['chat', 'tools', 'mcp'] });
  const current = await service.listPluginCatalogV2(session);
  expect(current).toMatchObject({
    ...catalog,
    protocolVersion: 2,
    pinnedIds: [id, second],
  });
  expect(current.list[1]).toMatchObject({ readDeclaration, unsupported: [] });
  expect(old.pinnedIds).toEqual(current.pinnedIds);
  expect(old.list[0]).toEqual(current.list[0]);
});

it('returns the original receipt for a canonical replay without touching a removed installation', async () => {
  const { db, service, session } = fixture();
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'createPlugin',
        null,
        { icon: null, name: input.name, url: input.url },
      ]),
    )
    .digest('hex');
  db.pluginOperation.findUnique.mockResolvedValue({
    digest,
    installationId: id,
    catalogVersion: 2,
  });
  await expect(
    service.create(session, {
      ...input,
      url: 'https://CALENDAR.example.org:443/month',
    }),
  ).resolves.toEqual({
    userId,
    operationId: input.operationId,
    installationId: id,
    catalogVersion: 2,
  });
  await expect(
    service.create(session, { ...input, name: 'changed' }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  expect(db.personalPlugin.create).not.toHaveBeenCalled();
  expect(db.pluginCatalog.update).not.toHaveBeenCalled();
  expect(db.pluginOperation.create).not.toHaveBeenCalled();
});

it('checks ownership and version even when an edit would be a no-op', async () => {
  const { db, service, session } = fixture();
  db.personalPlugin.findUnique.mockResolvedValueOnce(null);
  await expect(
    service.replace(session, id, { ...input, expectedVersion }),
  ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  expect(db.personalPlugin.findUnique).toHaveBeenCalledWith({
    where: { userId_id: { userId, id } },
  });
  expect(db.pluginOperation.create).not.toHaveBeenCalled();
  const stale = fixture();
  await expect(
    stale.service.replace(stale.session, id, { ...input, expectedVersion: 1 }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
});

it('records a no-op receipt without advancing installation, pins or catalog versions', async () => {
  const { db, service, session } = fixture();
  await expect(
    service.replace(session, id, { ...input, expectedVersion }),
  ).resolves.toMatchObject({ catalogVersion: 8 });
  expect(db.personalPlugin.update).not.toHaveBeenCalled();
  expect(db.pluginCatalog.update).not.toHaveBeenCalled();
  expect(db.pluginOperation.create).toHaveBeenCalledOnce();
});

it('disables and unpins only on a changed binding, compacting the remaining positions', async () => {
  const { db, service, session } = fixture();
  await service.replace(session, id, {
    ...input,
    expectedVersion,
    url: 'https://calendar.example.org/year',
  });
  expect(db.personalPlugin.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ enabled: false, version: 3 }),
    }),
  );
  expect(db.pluginPin.createMany).toHaveBeenCalledWith({
    data: [{ userId, installationId: second, position: 0 }],
  });
  expect(db.pluginCatalog.update).toHaveBeenCalledWith({
    where: { userId },
    data: { catalogVersion: 9, pinsVersion: 4 },
  });
});

it('retains disabled pins and forbids adding disabled installations', async () => {
  for (const retained of [true, false]) {
    const { db, service, session } = fixture();
    db.personalPlugin.findMany.mockResolvedValue([{ ...item, enabled: false }]);
    db.pluginPin.findMany.mockResolvedValue(
      retained ? [{ installationId: id }] : [],
    );
    const write = service.replacePins(session, {
      operationId: randomUUID(),
      expectedPinsVersion: 3,
      pins: [{ installationId: id, expectedVersion }],
    });
    if (retained)
      await expect(write).resolves.toMatchObject({
        catalogVersion: 8,
        installationId: null,
      });
    else
      await expect(write).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(db.pluginPin.deleteMany).not.toHaveBeenCalled();
  }
});

it('rejects stale pins and stale refs before changing any positions', async () => {
  for (const [expectedPinsVersion, version] of [
    [2, 2],
    [3, 1],
  ]) {
    const { service, session, db } = fixture();
    await expect(
      service.replacePins(session, {
        operationId: randomUUID(),
        expectedPinsVersion,
        pins: [{ installationId: id, expectedVersion: version }],
      }),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(db.pluginPin.deleteMany).not.toHaveBeenCalled();
  }
});

it('rejects a revoked login inside the write transaction and does not deliver a receipt', async () => {
  const { db, service, session } = fixture();
  db.$queryRaw.mockResolvedValueOnce([]);
  await expect(
    service.remove(session, id, { operationId: randomUUID(), expectedVersion }),
  ).rejects.toMatchObject({ code: ErrorCode.TOKEN_INVALID });
  expect(session.assertCurrent).not.toHaveBeenCalled();
});

it('rechecks login and installation after DNS and rejects a late target', async () => {
  const { service, db, session } = fixture();
  vi.spyOn(Resolver.prototype, 'resolveCname').mockResolvedValue([]);
  vi.spyOn(Resolver.prototype, 'resolve4').mockResolvedValue(['93.184.216.34']);
  vi.spyOn(Resolver.prototype, 'resolve6').mockResolvedValue([]);
  db.personalPlugin.findUnique
    .mockResolvedValueOnce(item)
    .mockResolvedValueOnce({ ...item, version: 3, enabled: false });
  await expect(
    service.resolve(session, id, { expectedVersion }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  expect(session.assertCurrent).toHaveBeenCalledOnce();
  expect(db.pluginOperation.create).not.toHaveBeenCalled();
});

it('keeps hidden slots during visible reordering but compacts them after an unpin', async () => {
  const third = randomUUID();
  for (const ids of [
    [third, second, id],
    [second, third],
    [second, id, third],
  ]) {
    const { db, session, service } = fixture();
    db.pluginPin.findMany.mockResolvedValue(
      [id, second, third].map((installationId) => ({ installationId })),
    );
    db.personalPlugin.findMany.mockResolvedValue(
      ids.map((key) => ({ ...item, id: key, enabled: key !== second })),
    );
    const result = service.replacePins(session, {
      operationId: randomUUID(),
      expectedPinsVersion: 3,
      pins: ids.map((installationId) => ({ installationId, expectedVersion })),
    });
    if (ids[0] === second && ids.length === 3) {
      await expect(result).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(db.pluginPin.deleteMany).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toMatchObject({ catalogVersion: 9 });
      expect(db.pluginPin.createMany).toHaveBeenCalledWith({
        data: ids.map((installationId, position) => ({
          userId,
          installationId,
          position,
        })),
      });
    }
  }
});

it('rejects a legacy pin replacement when the old projection hides a static pin', async () => {
  const { db, service, session } = fixture();
  db.pluginPin.findFirst.mockResolvedValue({ position: 1 });
  db.personalPlugin.findMany.mockResolvedValue([]);
  await expect(
    service.replacePins(session, {
      operationId: randomUUID(),
      expectedPinsVersion: 3,
      pins: [],
    }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  expect(db.pluginPin.deleteMany).not.toHaveBeenCalled();
  expect(db.pluginOperation.create).not.toHaveBeenCalled();
});

it('never treats an installed package as an editable or resolvable URL', async () => {
  const { db, service, session } = fixture();
  db.personalPlugin.findUnique.mockResolvedValue({ ...item, url: null });
  const dns = vi.spyOn(Resolver.prototype, 'resolveCname');
  await expect(
    service.resolve(session, id, { expectedVersion }),
  ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  await expect(
    service.replace(session, id, { ...input, expectedVersion }),
  ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
  expect(dns).not.toHaveBeenCalled();
  expect(db.personalPlugin.update).not.toHaveBeenCalled();
});

function directoryFixture() {
  const notify = vi.fn<NotifyReadInvalidations>();
  const { session, db, service } = fixture(notify);
  const row = { ...item, url: null, revisionId: randomUUID() };
  const changes = [{ kind: 'link' as const, userId, linkId: randomUUID() }];
  const revoke = vi.spyOn(links, 'invalidate').mockResolvedValue(changes);
  db.personalPlugin.findUnique.mockResolvedValue(row);
  const body = { operationId: randomUUID(), expectedVersion, enabled: false };
  const disable = () => service.setEnabled(session, id, body);
  return { session, db, row, notify, changes, revoke, disable, body, service };
}

it('revokes the original revision in the write transaction and notifies only after commit', async () => {
  const { db, row, revoke, changes, notify, disable, session, body } =
    directoryFixture();
  db.$transaction.mockImplementation(async (run) => {
    const tx = { ...db };
    const result = await run(tx);
    expect(revoke.mock.calls[0][0]).toBe(tx);
    expect(revoke).toHaveBeenCalledExactlyOnceWith(
      tx,
      userId,
      id,
      row.revisionId,
    );
    expect(notify).not.toHaveBeenCalled();
    return result;
  });
  await expect(disable()).resolves.toStrictEqual({
    userId,
    installationId: id,
    operationId: body.operationId,
    catalogVersion: 9,
  });
  expect(notify).toHaveBeenCalledExactlyOnceWith(changes);
  expect(notify).toHaveBeenCalledBefore(session.assertCurrent);
  expect(db.pluginOperation.create).toHaveBeenCalledOnce();
});

it.each(['invalidate', 'commit'])(
  'propagates a failed %s and never notifies',
  async (stage) => {
    const { db, revoke, notify, disable } = directoryFixture();
    const failure = new Error(stage);
    if (stage === 'invalidate') revoke.mockRejectedValue(failure);
    else
      db.$transaction.mockImplementation(async (run) => {
        await run(db);
        throw failure;
      });
    await expect(disable()).rejects.toBe(failure);
    expect(revoke).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalledOnce();
  },
);

it('delivers revocation even when the final login check rejects the receipt', async () => {
  const { session, notify, changes, disable } = directoryFixture();
  const failure = new Error('signed out');
  session.assertCurrent.mockRejectedValue(failure);
  await expect(disable()).rejects.toBe(failure);
  expect(notify).toHaveBeenCalledExactlyOnceWith(changes);
});

it.each(['throw', 'reject'])(
  'keeps a committed receipt when the notification fails by %s',
  async (mode) => {
    const { db, disable, notify } = directoryFixture();
    const log = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    notify.mockImplementation(() => {
      const error = new Error('private failure');
      if (mode === 'throw') throw error;
      return Promise.reject(error);
    });
    await expect(disable()).resolves.toMatchObject({ catalogVersion: 9 });
    expect(notify).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Plugin read invalidation notification failed',
      'PluginRepository',
    );
    expect(db.$transaction).toHaveBeenCalledOnce();
  },
);

it('never notifies an empty invalidation', async () => {
  const { revoke, disable, notify } = directoryFixture();
  revoke.mockResolvedValue([]);
  await disable();
  expect(revoke).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
});

it('revokes on first removal before collection and skips it on cleanup retry', async () => {
  const { session, db, row, notify, changes, revoke, service } =
    directoryFixture();
  const collect = vi
    .spyOn(PluginCleanup.prototype, 'collect')
    .mockResolvedValue(undefined);
  const revision = { update: vi.fn(), updateMany: vi.fn() };
  Object.assign(db, { pluginPackageRevision: revision });
  await service.remove(session, id, {
    operationId: randomUUID(),
    expectedVersion,
  });
  expect(revoke).toHaveBeenCalledExactlyOnceWith(
    db,
    userId,
    id,
    row.revisionId,
  );
  expect(revoke).toHaveBeenCalledBefore(revision.update);
  expect(notify).toHaveBeenCalledExactlyOnceWith(changes);
  expect(notify).toHaveBeenCalledBefore(collect);
  db.$queryRaw.mockResolvedValueOnce([
    { userId, catalogVersion: 9, pinsVersion: 4 },
  ]);
  db.personalPlugin.findUnique.mockResolvedValue({
    ...row,
    removing: true,
    enabled: false,
    version: 3,
  });
  await service.remove(session, id, {
    operationId: randomUUID(),
    expectedVersion: 3,
  });
  expect(revision.updateMany).toHaveBeenCalledOnce();
  expect(collect).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
});

it.each(['no-op', 'url', 'replay'])(
  'skips invalidation for %s',
  async (branch) => {
    const { db, row, revoke, disable, notify, body } = directoryFixture();
    if (branch === 'no-op')
      db.personalPlugin.findUnique.mockResolvedValue({
        ...row,
        enabled: false,
      });
    if (branch === 'url') db.personalPlugin.findUnique.mockResolvedValue(item);
    if (branch === 'replay') {
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            'setPluginEnabled',
            id,
            { enabled: false, expectedVersion },
          ]),
        )
        .digest('hex');
      db.pluginOperation.findUnique.mockResolvedValue({
        digest,
        installationId: id,
        catalogVersion: 3,
      });
      await expect(disable()).resolves.toMatchObject({
        operationId: body.operationId,
        catalogVersion: 3,
      });
    } else await disable();
    expect(revoke).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  },
);

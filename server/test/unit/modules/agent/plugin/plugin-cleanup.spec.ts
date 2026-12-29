import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import { PluginCleanup } from '../../../../../src/modules/agent/plugin/plugin-cleanup.js';
import type { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

function fixture(state = 'garbage') {
  const job = { id: randomUUID(), userId: 11 };
  const row = {
    ...job,
    installationId: randomUUID(),
    objectVersion: 'version-of-this-attempt',
    state,
    gcAfter: new Date(0),
  };
  const now = new Date(1_000_000);
  const db = {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ now, catalogVersion: 4 }]),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) =>
      run(db),
    ),
    personalPlugin: {
      findUnique: vi.fn().mockResolvedValue(null),
      delete: vi.fn(),
    },
    pluginCatalog: { update: vi.fn() },
    pluginPackageRevision: {
      findUnique: vi.fn().mockResolvedValue(row),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([job]),
      update: vi.fn().mockImplementation(({ data }) => ({ ...row, ...data })),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
  };
  const remove = vi.fn().mockResolvedValue(undefined);
  const gc = new PluginCleanup(
    db as unknown as PrismaService,
    { remove } as unknown as PluginPackageStorage,
  );
  return { gc, job, row, remove, db, revision: db.pluginPackageRevision };
}
it('quarantines an expired unacknowledged write and ignores live, unknown and future jobs', async () => {
  for (const state of ['pending', 'uncertain', 'live', 'staged']) {
    const { gc, revision, row, remove } = fixture(state);
    if (state === 'staged') row.gcAfter = new Date(2_000_000);
    await gc.sweep();
    if (state === 'pending')
      expect(revision.update).toHaveBeenCalledWith({
        where: { id: row.id },
        data: { state: 'uncertain' },
      });
    else expect(revision.update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(revision.delete).not.toHaveBeenCalled();
  }
});
it('never deletes the active revision or finalizes an installation with other revisions outstanding', async () => {
  for (const removing of [true, false]) {
    const { gc, row, db, remove, revision } = fixture();
    db.personalPlugin.findUnique.mockResolvedValue({
      removing,
      revisionId: row.id,
      version: 8,
    });
    revision.findFirst.mockResolvedValue({ id: randomUUID() });
    await gc.sweep();
    expect(remove).not.toHaveBeenCalled();
    expect(db.personalPlugin.delete).not.toHaveBeenCalled();
  }
});
it('leases exactly the acknowledged revision and confirms the lease again after deletion', async () => {
  for (const stale of [true, false]) {
    const { gc, row, db, remove, revision } = fixture('staged');
    if (stale)
      revision.findUnique
        .mockResolvedValueOnce(row)
        .mockResolvedValueOnce(null);
    await gc.sweep();
    expect(remove).toHaveBeenCalledWith(
      {
        userId: row.userId,
        installationId: row.installationId,
        revisionId: row.id,
      },
      { objectVersion: row.objectVersion },
      expect.any(AbortSignal),
    );
    expect(revision.delete).toHaveBeenCalledTimes(stale ? 0 : 1);
    expect(db.personalPlugin.delete).not.toHaveBeenCalled();
  }
});
it('keeps failed deletes for retry, then removes only the blocked installation and advances its owner catalog', async () => {
  const { gc, job, row, db, remove, revision } = fixture();
  db.personalPlugin.findUnique.mockResolvedValue({
    removing: true,
    revisionId: row.id,
    version: 8,
  });
  remove.mockRejectedValueOnce(new Error('private'));
  await gc.collect(job);
  expect(db.personalPlugin.delete).not.toHaveBeenCalled();
  expect(revision.updateMany).toHaveBeenCalledWith({
    where: { ...job, state: 'deleting', gcAfter: expect.any(Date) },
    data: { state: 'garbage' },
  });
  await gc.collect(job);
  expect(db.personalPlugin.delete).toHaveBeenCalledWith({
    where: {
      id: row.installationId,
      userId: row.userId,
      revisionId: row.id,
      version: 8,
      removing: true,
    },
  });
  expect(db.pluginCatalog.update).toHaveBeenCalledWith({
    where: { userId: row.userId },
    data: { catalogVersion: 5 },
  });
  expect(revision.delete).toHaveBeenCalledOnce();
});
it('stops scheduling work at module shutdown', async () => {
  vi.useFakeTimers();
  try {
    const { gc, remove } = fixture();
    gc.start();
    await vi.advanceTimersByTimeAsync(30_000);
    await gc.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

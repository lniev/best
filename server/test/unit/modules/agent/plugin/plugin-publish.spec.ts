import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  pluginPackageSummary,
  type PluginPackagePreview,
  validatePluginPackage,
} from '@best/contracts';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type { PluginCleanup } from '../../../../../src/modules/agent/plugin/plugin-cleanup.js';
import { publishPackage } from '../../../../../src/modules/agent/plugin/plugin-publish.js';
import * as links from '../../../../../src/modules/agent/plugin/plugin-read-link.js';
import { operationDigest } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import {
  PluginStorageError,
  type PluginPackageStorage,
} from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

async function fixture() {
  const preview = await validatePluginPackage([
    {
      path: 'plugin.json',
      kind: 'file',
      bytes: Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          id: 'clock',
          name: '时钟',
          packageVersion: '1.0.0',
          entrypoints: { sidebar: { view: 'home' } },
          views: [
            {
              id: 'home',
              surface: 'workspace',
              kind: 'page',
              source: { type: 'bundle', path: 'ui/index.html' },
            },
          ],
        }),
      ),
    },
    {
      path: 'ui/index.html',
      kind: 'file',
      bytes: Buffer.from('<main>时钟</main>'),
    },
  ]);
  const body = {
    operationId: randomUUID(),
    source: 'directory' as const,
    expectedCatalogVersion: 1,
    packageDigest: preview.digest,
    files: preview.files.map((f) => ({
      path: f.path,
      base64: Buffer.from(f.bytes).toString('base64'),
    })),
  };
  const userId = 13;
  const session = {
    userId,
    sessionId: randomUUID(),
    signal: new AbortController().signal,
    domains: [],
    assertLive: vi.fn(),
    assertCurrent: vi.fn().mockResolvedValue(undefined),
  };
  let locked = false;
  const scopeStates: string[] = [];
  let row: Record<string, unknown> = {};
  const revision = {
    create: vi.fn(({ data }) => {
      row = { ...data, objectVersion: null };
      scopeStates.push(data.state);
      return row;
    }),
    update: vi.fn(({ data }) => {
      row = { ...row, ...data };
      scopeStates.push(data.state);
      return row;
    }),
    updateMany: vi.fn(({ where, data }) => {
      const matches =
        typeof where.state === 'string'
          ? where.state === row.state
          : where.state.in.includes(row.state);
      if (matches) {
        row = { ...row, ...data };
        scopeStates.push(data.state);
      }
      return { count: Number(matches) };
    }),
    deleteMany: vi.fn(),
  };
  const db = {
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
      locked = true;
      try {
        return await run(db);
      } finally {
        locked = false;
      }
    }),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([
      {
        userId,
        catalogVersion: 1,
        pinsVersion: 1,
        now: new Date(),
        busy: false,
      },
    ]),
    pluginCatalog: { update: vi.fn() },
    pluginOperation: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
    },
    personalPlugin: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(),
      update: vi.fn(),
    },
    pluginPackageRevision: revision,
  };
  let object: Uint8Array;
  const put = vi.fn(async (_scope: unknown, data: Uint8Array) => {
    expect(locked).toBe(false);
    object = data;
    return { objectVersion: 'v1' };
  });
  const read = vi.fn(async () => {
    expect(locked).toBe(false);
    return object;
  });
  const collect = vi.fn();
  const run = () =>
    publishPackage(
      db as unknown as PrismaService,
      { put, read } as unknown as PluginPackageStorage,
      { collect } as unknown as PluginCleanup,
      session,
      null,
      body,
    );
  return {
    session,
    db,
    put,
    read,
    collect,
    run,
    scopeStates,
    revision,
    body,
    preview,
  };
}

function currentInstallation(userId: number, preview: PluginPackagePreview) {
  const id = randomUUID();
  const revisionId = randomUUID();
  const owner = { userId, source: 'directory', pluginId: 'clock' };
  const summary = pluginPackageSummary(preview);
  return {
    ...owner,
    id,
    revisionId,
    version: 2,
    enabled: true,
    removing: false,
    name: '时钟',
    icon: null,
    url: null,
    revision: {
      ...owner,
      id: revisionId,
      installationId: id,
      state: 'live',
      packageVersion: '0.9.0',
      packageDigest: 'a'.repeat(64),
      summary,
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it.each(['prepare', 'commit'])(
  'checks the current declaration at %s and blocks a legacy downgrade',
  async (point) => {
    const { session, db, put, read, collect, body, preview } = await fixture();
    const { userId } = session;
    const row = currentInstallation(userId, preview);
    const { id, revisionId } = row;
    const { summary } = row.revision;
    const registered = {
      ...row,
      revision: {
        ...row.revision,
        summary: {
          ...summary,
          kind: 'hybrid',
          readDeclaration: {
            kind: 'remote-read',
            version: 1,
            chatTools: ['today'],
            tools: [{ id: 'today', binding: 'calendar', name: 'today' }],
            mcp: [{ id: 'calendar', label: 'Calendar', transport: 'remote' }],
          },
        },
      },
    };
    if (point === 'commit')
      db.personalPlugin.findUnique.mockResolvedValueOnce(row);
    db.personalPlugin.findUnique.mockResolvedValue(registered);
    const { expectedCatalogVersion: _version, ...upload } = body;
    const invalidate = vi.spyOn(links, 'invalidate');
    await expect(
      publishPackage(
        db as unknown as PrismaService,
        { put, read } as unknown as PluginPackageStorage,
        { collect } as unknown as PluginCleanup,
        session,
        id,
        { ...upload, expectedVersion: 2, expectedRevisionId: revisionId },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(put).toHaveBeenCalledTimes(point === 'commit' ? 1 : 0);
    expect(collect).toHaveBeenCalledTimes(point === 'commit' ? 1 : 0);
    expect(db.personalPlugin.update).not.toHaveBeenCalled();
    expect(db.pluginOperation.create).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  },
);

it.each(['prepare', 'commit'])(
  'blocks a busy upgrade at %s before invalidating the current revision',
  async (point) => {
    const { session, db, put, read, collect, body, preview } = await fixture();
    const { userId } = session;
    const row = currentInstallation(userId, preview);
    const { id, revisionId } = row;
    db.personalPlugin.findUnique.mockResolvedValue(row);
    let checks = 0;
    db.$queryRaw.mockImplementation((sql: TemplateStringsArray) => {
      if (sql.join('').includes('task_busy_until')) {
        checks++;
        return [{ busy: point === 'prepare' || checks === 2 }];
      }
      return [{ userId, catalogVersion: 2, pinsVersion: 1, now: new Date() }];
    });
    const invalidate = vi.spyOn(links, 'invalidate');
    const { expectedCatalogVersion: _version, ...upload } = body;
    await expect(
      publishPackage(
        db as unknown as PrismaService,
        { put, read } as unknown as PluginPackageStorage,
        { collect } as unknown as PluginCleanup,
        session,
        id,
        { ...upload, expectedVersion: 2, expectedRevisionId: revisionId },
      ),
    ).rejects.toMatchObject({ code: ErrorCode.PLUGIN_TASK_BUSY, status: 409 });
    const staged = point === 'commit' ? 1 : 0;
    expect(checks).toBe(staged + 1);
    expect(put).toHaveBeenCalledTimes(staged);
    expect(collect).toHaveBeenCalledTimes(staged);
    expect(db.personalPlugin.update).not.toHaveBeenCalled();
    expect(db.pluginOperation.create).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  },
);

it('invalidates only the replaced revision and notifies before collecting it', async () => {
  const { session, db, put, read, collect, body, preview } = await fixture();
  const { userId } = session;
  const row = currentInstallation(userId, preview);
  const { id, revisionId } = row;
  db.personalPlugin.findUnique.mockResolvedValue(row);
  const changes = [{ kind: 'link' as const, userId, linkId: randomUUID() }];
  const revoke = vi.spyOn(links, 'invalidate').mockResolvedValue(changes);
  const notify = vi.fn();
  const { expectedCatalogVersion: _version, ...upload } = body;
  await publishPackage(
    db as unknown as PrismaService,
    { put, read } as unknown as PluginPackageStorage,
    { collect } as unknown as PluginCleanup,
    session,
    id,
    { ...upload, expectedVersion: 2, expectedRevisionId: revisionId },
    notify,
  );
  expect(read).toHaveBeenCalledBefore(revoke);
  expect(db.personalPlugin.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ taskBusyUntil: null }),
    }),
  );
  expect(revoke).toHaveBeenCalledExactlyOnceWith(db, userId, id, revisionId);
  expect(notify).toHaveBeenCalledExactlyOnceWith(changes);
  expect(notify).toHaveBeenCalledBefore(collect);
  expect(collect).toHaveBeenCalledExactlyOnceWith({ id: revisionId, userId });
});

it('prepares and reads outside the owner lock and publishes the exact acknowledged version once', async () => {
  const { run, put, read, scopeStates, db, collect } = await fixture();
  const receipt = await run();
  expect(receipt.catalogVersion).toBe(2);
  expect(scopeStates).toEqual(['pending', 'staged', 'live']);
  expect(put).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(db.personalPlugin.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      id: receipt.installationId,
      name: '时钟',
      pluginId: 'clock',
      source: 'directory',
    }),
  });
  expect(db.pluginOperation.create).toHaveBeenCalledOnce();
  expect(collect).not.toHaveBeenCalled();
});
it('distinguishes definitive refusal from ambiguous PUT without issuing a delete', async () => {
  for (const code of ['not-written', 'conflict', 'uncertain'] as const) {
    const { run, put, read, collect, db, scopeStates, revision } =
      await fixture();
    put.mockRejectedValueOnce(new PluginStorageError(code));
    await expect(run()).rejects.toMatchObject({ status: 503 });
    expect(read).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(db.pluginOperation.create).not.toHaveBeenCalled();
    if (code === 'uncertain') {
      expect(scopeStates).toEqual(['pending', 'uncertain']);
      expect(revision.deleteMany).not.toHaveBeenCalled();
    } else expect(revision.deleteMany).toHaveBeenCalledOnce();
  }
});
it('discards only an acknowledged candidate if storage read-back fails', async () => {
  const { run, read, collect, scopeStates, db } = await fixture();
  read.mockRejectedValueOnce(new Error('private'));
  await expect(run()).rejects.toMatchObject({ status: 503 });
  expect(scopeStates).toEqual(['pending', 'staged', 'garbage']);
  expect(db.personalPlugin.create).not.toHaveBeenCalled();
  expect(collect).toHaveBeenCalledOnce();
});
it('does not discard a committed object if the login expires while delivering the receipt', async () => {
  const { session, run, collect, scopeStates, db } = await fixture();
  session.assertCurrent.mockImplementation(async () => {
    if (db.pluginOperation.create.mock.calls.length) throw new Error('expired');
  });
  await expect(run()).rejects.toThrow();
  expect(scopeStates).toEqual(['pending', 'staged', 'live']);
  expect(collect).not.toHaveBeenCalled();
});
it('replays matching operations before touching storage and refuses conflicting reuse', async () => {
  for (const match of [true, false]) {
    const { run, body, db, put, collect } = await fixture();
    const digest = operationDigest('installPluginPackage', null, body);
    const original = { installationId: randomUUID(), catalogVersion: 2 };
    db.pluginOperation.findUnique.mockResolvedValue({
      ...original,
      digest: match ? digest : 'other',
    });
    if (match) await expect(run()).resolves.toMatchObject(original);
    else
      await expect(run()).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(put).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
  }
});

import { randomUUID } from 'node:crypto';
import { validatePluginPackage } from '@best/contracts';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import * as packages from '../../../../../src/modules/agent/plugin/plugin-package.js';
import {
  pluginReadRevision,
  type ReadToolDeclaration,
} from '../../../../../src/modules/agent/plugin/plugin-read-revision.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import type { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

const tools = [{ id: 'today', binding: 'work', name: 'calendar_list' }];
const mcp = [{ id: 'work', label: '日历', transport: 'remote' as const }];
const entrypoints = { sidebar: { view: 'main' } };
const support = { kind: 'remote-read' as const, tools, mcp };
const manifest = {
  schemaVersion: 1,
  id: 'calendar',
  name: '日历',
  packageVersion: '1.0.0',
  entrypoints,
  views: [
    {
      id: 'main',
      surface: 'workspace',
      kind: 'page',
      source: { type: 'bundle', path: 'ui/main.html' },
    },
  ],
};
function root(extra: object) {
  return {
    path: 'plugin.json',
    base64: Buffer.from(JSON.stringify({ ...manifest, ...extra })).toString(
      'base64',
    ),
  };
}

afterEach(() => vi.restoreAllMocks());

async function fixture(legacyTools = false) {
  const files = [
    root(legacyTools ? { tools, mcp } : {}),
    {
      path: 'ui/main.html',
      base64: Buffer.from('<main>日历</main>').toString('base64'),
    },
  ];
  const { digest } = await validatePluginPackage(
    files.map(({ path, base64 }) => ({
      path,
      kind: 'file',
      bytes: Buffer.from(base64, 'base64'),
    })),
  );
  const { record, bytes } = await packages.prepareUpload(null, {
    source: 'directory',
    operationId: randomUUID(),
    expectedCatalogVersion: 1,
    packageDigest: digest,
    files,
  });
  const userId = 7;
  const installationId = randomUUID();
  const revisionId = randomUUID();
  const version = 3;
  const at = {
    userId,
    installationId,
    revisionId,
    version,
    source: 'directory' as const,
    pluginId: 'calendar',
    packageDigest: digest,
  };
  const request = {
    installationId,
    expectedVersion: version,
    expectedRevisionId: revisionId,
  };
  const revision = {
    ...record,
    id: revisionId,
    installationId,
    userId,
    source: 'directory',
    state: 'live',
    gcAfter: null,
    createdAt: new Date(),
    objectVersion: 'v1',
  };
  const row = {
    id: installationId,
    revisionId,
    userId,
    version,
    name: '日历',
    url: null,
    icon: null,
    enabled: true,
    removing: false,
    pluginId: 'calendar',
    source: 'directory',
    revision,
  };
  const login = new AbortController();
  const caller = new AbortController();
  const session = {
    userId,
    sessionId: randomUUID(),
    domains: [],
    signal: login.signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn().mockResolvedValue(undefined),
  };
  const findUnique = vi.fn(async () => structuredClone(row));
  const query = vi.fn().mockResolvedValue([{ id: installationId }]);
  const tx = {
    personalPlugin: { findUnique },
    $queryRaw: query,
    $executeRaw: vi.fn(),
  } as unknown as Tx;
  const run = vi.fn(async (work: (client: Tx) => Promise<unknown>) => work(tx));
  const db = {
    personalPlugin: { findUnique },
    $transaction: run,
  } as unknown as PrismaService;
  const read = vi.fn().mockResolvedValue(bytes);
  const storage = { read } as unknown as PluginPackageStorage;
  const declaration = vi.fn<ReadToolDeclaration>().mockReturnValue(support);
  const port = pluginReadRevision(db, storage, session, declaration);
  const inspect = () => port.inspect(session, request, caller.signal);
  return {
    inspect,
    port,
    read,
    bytes,
    declaration,
    run,
    query,
    findUnique,
    tx,
    session,
    at,
    request,
    row,
    login,
    caller,
  };
}

// There is no supported static tool package yet. Only tests using this seam
// stand in for a future verified package. Real read-back is tested separately.
function future() {
  return vi
    .spyOn(packages, 'readVerified')
    .mockResolvedValue([root({ tools, mcp })]);
}

it('keeps actual unsupported tool uploads closed even with a positive reader', async () => {
  const f = await fixture(true);
  expect(f.row.revision.summary.unsupported).toEqual(
    expect.arrayContaining(['tools', 'mcp']),
  );
  await expect(f.inspect()).rejects.toThrow();
  expect(f.declaration).not.toHaveBeenCalled();
  expect(f.read).not.toHaveBeenCalled();
});

it('requires an explicit installed projection before storage access', async () => {
  const f = await fixture();
  f.declaration.mockReturnValue(null);
  await expect(f.inspect()).rejects.toThrow();
  expect(f.read).not.toHaveBeenCalled();
  await expect(f.port.assertCurrent(f.tx, f.at)).rejects.toThrow();
});

it('cannot add tools absent from actual verified bytes', async () => {
  const f = await fixture();
  await expect(f.inspect()).rejects.toThrow('denied');
  expect(f.read).toHaveBeenCalledWith(
    {
      userId: f.at.userId,
      installationId: f.at.installationId,
      revisionId: f.at.revisionId,
    },
    {
      bytes: f.bytes.length,
      sha256: f.row.revision.sha256,
      objectVersion: 'v1',
    },
    expect.any(AbortSignal),
  );
  expect(f.run).not.toHaveBeenCalled();
});

it('rejects object corruption using real readVerified', async () => {
  const f = await fixture();
  f.read.mockResolvedValue(Buffer.alloc(f.bytes.length));
  await expect(f.inspect()).rejects.toMatchObject({ status: 503 });
  expect(f.run).not.toHaveBeenCalled();
});

it('keeps object IO outside transactions and rechecks login and both rows on the same tx', async () => {
  const f = await fixture();
  const read = future();
  expect(await f.inspect()).toEqual({
    at: f.at,
    declared: { tools, mcp, entrypoints },
  });
  expect(read).toHaveBeenCalledBefore(f.run);
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.findUnique).toHaveBeenCalledTimes(2);
  expect(f.declaration).toHaveBeenCalledTimes(2);
  expect(
    f.query.mock.calls.map(([sql]) => String(sql).match(/FROM (\w+)/)?.[1]),
  ).toEqual([
    'plugin_catalogs',
    'auth_sessions',
    'personal_plugins',
    'plugin_package_revisions',
    'auth_sessions',
  ]);
  expect(
    f.query.mock.calls.every(([sql]) => String(sql).includes('FOR SHARE')),
  ).toBe(true);
});

it('projects only tool entrypoints, without skills, panels or permissions', async () => {
  const f = await fixture();
  future().mockResolvedValue([
    root({
      tools,
      mcp,
      skills: [{ id: 'brief', path: 'skills/brief', requiresTools: ['today'] }],
      permissions: [],
      entrypoints: {
        ...entrypoints,
        chat: { tools: ['today'], panels: ['main'] },
      },
    }),
  ]);
  expect((await f.inspect()).declared).toStrictEqual({
    tools,
    mcp,
    entrypoints: { ...entrypoints, chat: { tools: ['today'] } },
  });
});

it.each(['tools', 'mcp'] as const)(
  'rejects a %s projection different from the verified manifest',
  async (field) => {
    const f = await fixture();
    future();
    f.declaration.mockReturnValue({
      ...support,
      [field]:
        field === 'tools'
          ? [{ ...tools[0], name: 'other' }]
          : [{ ...mcp[0], id: 'other' }],
    });
    await expect(f.inspect()).rejects.toThrow('denied');
    expect(f.run).not.toHaveBeenCalled();
  },
);

it('does not accept another login, including a replacement for the same user', async () => {
  const f = await fixture();
  for (const userId of [7, 8])
    await expect(
      f.port.inspect(
        { ...f.session, userId, sessionId: randomUUID() },
        f.request,
        f.caller.signal,
      ),
    ).rejects.toThrow();
  expect(f.findUnique).not.toHaveBeenCalled();
});

it.each([
  'disabled',
  'removing',
  'version',
  'revision',
  'owner',
  'retired',
  'digest',
  'object',
  'summary',
  'session',
  'declaration',
  'request',
])('discards a late verified read after a change to %s', async (change) => {
  const f = await fixture();
  future().mockImplementation(async () => {
    const { row, request } = f;
    switch (change) {
      case 'disabled':
        row.enabled = false;
        break;
      case 'removing':
        row.removing = true;
        break;
      case 'version':
        row.version++;
        break;
      case 'revision':
        row.revisionId = row.revision.id = randomUUID();
        break;
      case 'owner':
        row.userId = row.revision.userId = 8;
        break;
      case 'retired':
        row.revision.state = 'garbage';
        break;
      case 'digest':
        row.revision.packageDigest = 'a'.repeat(64);
        break;
      case 'object':
        row.revision.objectVersion = 'v2';
        break;
      case 'summary':
        row.revision.summary.unsupported.push('tools');
        break;
      case 'session':
        f.session.sessionId = randomUUID();
        break;
      case 'declaration':
        f.declaration.mockReturnValue(null);
        break;
      case 'request':
        request.expectedVersion++;
        break;
    }
    return [root({ tools, mcp })];
  });
  await expect(f.inspect()).rejects.toThrow();
});

it.each([
  'userId',
  'installationId',
  'pluginId',
  'version',
  'revisionId',
  'packageDigest',
  'source',
])(
  'checks the pinned %s on the supplied tx without a nested transaction',
  async (field) => {
    const f = await fixture();
    await expect(
      f.port.assertCurrent(f.tx, {
        ...f.at,
        [field]: field === 'userId' ? 8 : 'other',
      }),
    ).rejects.toThrow();
    expect(f.run).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
  },
);

it.each([1, 2, 3, 4, 5])(
  'rejects a missing lock target at query %i',
  async (n) => {
    const f = await fixture();
    future();
    for (let i = 1; i < n; i++)
      f.query.mockResolvedValueOnce([{ id: f.at.installationId }]);
    f.query.mockResolvedValueOnce([]);
    await expect(f.inspect()).rejects.toThrow();
    expect(f.query).toHaveBeenCalledTimes(n);
  },
);

it.each(['caller', 'login'] as const)(
  'propagates %s abort to the storage adapter and rejects a late response',
  async (source) => {
    const f = await fixture();
    const reason = new Error('cancelled');
    let aborted = false;
    f.read.mockImplementation(
      async (_scope, _evidence, signal: AbortSignal) => {
        f[source].abort(reason);
        aborted = signal.aborted;
        return f.bytes;
      },
    );
    await expect(f.inspect()).rejects.toBe(reason);
    expect(aborted).toBe(true);
    expect(f.run).not.toHaveBeenCalled();
  },
);

it('discards a late transaction result even after the last statement', async () => {
  const f = await fixture();
  const error = new Error('logout');
  f.run.mockImplementation(async (work) => {
    const result = await work(f.tx);
    f.login.abort(error);
    return result;
  });
  await expect(
    f.port.transaction(f.caller.signal, async () => 42),
  ).rejects.toBe(error);
});

it('propagates callback failure without fallback or replay', async () => {
  const f = await fixture();
  const error = new Error('denied');
  const read = vi.fn().mockRejectedValue(error);
  await expect(f.port.transaction(f.caller.signal, read)).rejects.toBe(error);
  expect(read).toHaveBeenCalledExactlyOnceWith(f.tx);
});

import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  readPluginToolDeclaration,
  validatePluginPackage,
  type InstallPluginPackage,
} from '@best/contracts';
import { ServiceUnavailableException } from '@nestjs/common';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import {
  prepareUpload,
  readVerified,
  packageItem,
} from '../../../../../src/modules/agent/plugin/plugin-package.js';
import { PluginService } from '../../../../../src/modules/agent/plugin/plugin.service.js';
import { operationDigest } from '../../../../../src/modules/agent/plugin/plugin-repository.js';
import type { PluginPackageStorage } from '../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

const id = randomUUID(),
  installationId = randomUUID(),
  userId = 11;
const calendar = {
  entrypoints: { sidebar: { view: 'main' }, chat: { tools: ['listEvents'] } },
  tools: [{ id: 'listEvents', binding: 'calendar', name: 'listEvents' }],
  mcp: [{ id: 'calendar', label: '日历', transport: 'remote' }],
};
async function upload(extra: Record<string, unknown> = {}) {
  const manifest = {
    schemaVersion: 1,
    id: 'reader',
    name: '阅读',
    packageVersion: '1.0.0',
    views: [
      {
        id: 'main',
        surface: 'workspace',
        kind: 'page',
        source: { type: 'bundle', path: 'ui/main.html' },
      },
    ],
    ...extra,
  };
  const input = [
    {
      path: 'ui/main.html',
      bytes: Buffer.from('<main>阅读</main>'),
      kind: 'file' as const,
    },
    {
      path: 'plugin.json',
      bytes: Buffer.from(JSON.stringify(manifest)),
      kind: 'file' as const,
    },
  ];
  const { digest } = await validatePluginPackage(input);
  return {
    source: 'directory',
    operationId: randomUUID(),
    expectedCatalogVersion: 1,
    packageDigest: digest,
    files: input.map(({ path, bytes }) => ({
      path,
      base64: bytes.toString('base64'),
    })),
  } satisfies InstallPluginPackage;
}

async function fixture(extra: Record<string, unknown> = {}) {
  const body = await upload(extra);
  const { record, bytes } = await prepareUpload(null, body);
  const revision = {
    ...record,
    id,
    installationId,
    userId,
    source: 'directory',
    objectVersion: 'private-version',
    state: 'live',
    createdAt: new Date(),
    gcAfter: null,
  };
  const item = {
    id: installationId,
    userId,
    source: 'directory',
    pluginId: 'reader',
    name: '阅读',
    version: 2,
    url: null,
    icon: null,
    createdAt: new Date(),
    enabled: true,
    revisionId: id,
    removing: false,
    taskBusyUntil: new Date(),
    revision,
  };
  const session = {
    userId,
    sessionId: randomUUID(),
    signal: new AbortController().signal,
    domains: [],
    assertLive: vi.fn(),
    assertCurrent: vi.fn().mockResolvedValue(undefined),
  };
  const read = vi.fn().mockResolvedValue(bytes);
  const storage = { read } as unknown as PluginPackageStorage;
  const findUnique = vi.fn().mockResolvedValue(item);
  const service = new PluginService(
    { personalPlugin: { findUnique } } as unknown as PrismaService,
    storage,
  );
  return {
    body,
    bytes,
    revision,
    item,
    session,
    read,
    storage,
    findUnique,
    service,
  };
}

it('keeps identical bytes but separates legacy and confirmed summaries and receipts', async () => {
  const { body, bytes, revision, item, storage, session } =
    await fixture(calendar);
  const input = { ...body, readSupport: 'remote-read-v1' as const };
  const next = await prepareUpload(null, input);
  expect(next.bytes).toEqual(bytes);
  expect(next.record.sha256).toBe(revision.sha256);
  expect(next.record.packageDigest).toBe(revision.packageDigest);
  expect(operationDigest('installPluginPackage', null, body)).not.toBe(
    operationDigest('installPluginPackage', null, next.body),
  );
  expect(readPluginToolDeclaration(revision)).toBeNull();
  expect(packageItem(item).unsupported).toEqual(['chat', 'tools', 'mcp']);
  expect(packageItem(item)).not.toHaveProperty('taskBusyUntil');
  const current = { ...revision, ...next.record };
  expect(packageItem({ ...item, revision: current }).readDeclaration).toEqual({
    kind: 'remote-read',
    version: 1,
    mcp: calendar.mcp,
    tools: calendar.tools,
    chatTools: ['listEvents'],
  });
  expect(readPluginToolDeclaration(current)).toEqual({
    kind: 'remote-read',
    mcp: calendar.mcp,
    tools: calendar.tools,
  });
  expect(await readVerified(storage, session, current)).toEqual(
    await readVerified(storage, session, revision),
  );
});

it.each(['lost marker', 'changed name', 'future version', 'extra authority'])(
  'rejects read-back with a %s even when the object digest matches',
  async (change) => {
    const f = await fixture(calendar);
    const { record } = await prepareUpload(null, {
      ...f.body,
      readSupport: 'remote-read-v1',
    });
    const summary = record.summary;
    if (change === 'lost marker') delete summary.readDeclaration;
    if (change === 'changed name')
      summary.readDeclaration!.tools[0].name = 'different';
    if (change === 'future version')
      Object.assign(summary.readDeclaration!, { version: 2 });
    if (change === 'extra authority')
      Object.assign(summary.readDeclaration!, { enabled: true });
    await expect(
      readVerified(f.storage, f.session, { ...f.revision, summary }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  },
);

it('requires the matching write protocol before consulting any receipt or storage', async () => {
  const { body, service, session, read } = await fixture(calendar);
  const v2 = { ...body, readSupport: 'remote-read-v1' as const };
  await expect(service.installPluginPackage(session, v2)).rejects.toMatchObject(
    { code: ErrorCode.INVALID_PARAMS },
  );
  await expect(
    service.installPluginPackageV2(session, body as typeof v2),
  ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
  expect(session.assertCurrent).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('refuses client projections, incomplete remote declarations and bundled skill data', async () => {
  const body = await upload(calendar);
  const input = { ...body, readSupport: 'remote-read-v1' as const };
  const forged = { ...input, readDeclaration: calendar };
  const noTools = {
    ...(await upload()),
    readSupport: 'remote-read-v1' as const,
  };
  const skill = {
    ...(await upload({
      ...calendar,
      skills: [{ id: 'agenda', path: 'skills/agenda' }],
    })),
    readSupport: 'remote-read-v1' as const,
  };
  for (const candidate of [
    forged,
    noTools,
    skill,
    ...[
      'skills/agenda/SKILL.md',
      'skills/agenda/config.json',
      'skills/agenda/references/x.md',
    ].map((path) => ({
      ...input,
      files: [...input.files, { path, base64: 'eA==' }],
    })),
  ])
    await expect(prepareUpload(null, candidate)).rejects.toMatchObject({
      code: ErrorCode.INVALID_PARAMS,
    });
});

it('takes a detached snapshot, retains the raw manifest and gives legacy views no pin', async () => {
  const body = await upload();
  const original = structuredClone(body.files).reverse();
  const pending = prepareUpload(null, body);
  body.files[0].base64 = 'QQ==';
  const { bytes, record } = await pending;
  expect(JSON.parse(bytes.toString())).toEqual({
    schemaVersion: 1,
    files: original,
  });
  expect(record.summary).toEqual({
    name: '阅读',
    kind: 'legacy',
    sidebarView: null,
    openViews: ['main'],
    requestedPermissions: [],
    unsupported: [],
  });
  expect(record.packageDigest).toBe(body.packageDigest);
});

it('rejects an unapproved file set, duplicate JSON keys, invalid references and unsupported-only packages', async () => {
  const input = await upload();
  const invalid = { code: ErrorCode.INVALID_PARAMS };
  const manifest = Buffer.from(input.files[1].base64, 'base64').toString();
  const changed = (text: string) => ({
    ...input,
    files: [
      input.files[0],
      { path: 'plugin.json', base64: Buffer.from(text).toString('base64') },
    ],
  });
  for (const body of [
    { ...input, packageDigest: 'f'.repeat(64) },
    {
      ...input,
      files: [...input.files, { path: 'services/run', base64: 'AQ==' }],
    },
    changed(manifest.replace('{', '{"schemaVersion":1,')),
    changed(manifest.replace('ui/main.html', '../x.html')),
    await upload({ minHostVersion: '99.0.0' }),
  ])
    await expect(prepareUpload(null, body)).rejects.toMatchObject(invalid);
});

it('verifies storage evidence, package digest and persisted metadata independently', async () => {
  const { bytes, storage, read, session, revision } = await fixture();
  for (const bad of [
    { ...revision, sha256: '0'.repeat(64) },
    { ...revision, packageDigest: '0'.repeat(64) },
    { ...revision, pluginId: 'another' },
    { ...revision, summary: { ...revision.summary, sidebarView: 'main' } },
    { ...revision, bytes: bytes.length - 1 },
  ])
    await expect(readVerified(storage, session, bad)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  await expect(
    readVerified(storage, session, revision, Buffer.from('different')),
  ).rejects.toBeInstanceOf(ServiceUnavailableException);
  read.mockRejectedValueOnce(new Error('sensitive storage detail'));
  await expect(readVerified(storage, session, revision)).rejects.toMatchObject({
    status: 503,
    message: 'Service Unavailable',
  });
});

const request = { expectedVersion: 2, revisionId: id, viewId: 'main' };
it('returns only the approved files and identity and never includes object handles', async () => {
  const { session, service, read, body, revision } = await fixture();
  const data = await service.readPluginResources(
    session,
    installationId,
    request,
  );
  expect(data).toEqual({
    userId,
    installationId,
    revisionId: id,
    version: 2,
    viewId: 'main',
    files: [...body.files].reverse(),
    packageDigest: body.packageDigest,
  });
  expect(read).toHaveBeenCalledWith(
    { userId, installationId, revisionId: id },
    {
      bytes: revision.bytes,
      sha256: revision.sha256,
      objectVersion: revision.objectVersion,
    },
    expect.any(AbortSignal),
  );
  expect(session.assertCurrent).toHaveBeenCalledTimes(2);
});

it('requires the exact owner, revision and enabled view before reading from storage', async () => {
  const { session, service, item, read, findUnique } = await fixture();
  for (const [row, body, code] of [
    [null, request, ErrorCode.NOT_FOUND],
    [{ ...item, enabled: false }, request, ErrorCode.FORBIDDEN],
    [{ ...item, removing: true }, request, ErrorCode.FORBIDDEN],
    [item, { ...request, revisionId: randomUUID() }, ErrorCode.CONFLICT],
    [item, { ...request, viewId: 'other' }, ErrorCode.FORBIDDEN],
  ] as const) {
    findUnique.mockResolvedValueOnce(row);
    await expect(
      service.readPluginResources(session, installationId, body),
    ).rejects.toMatchObject({ code });
  }
  expect(findUnique).toHaveBeenCalledWith({
    where: { userId_id: { userId, id: installationId } },
    include: { revision: true },
  });
  expect(read).not.toHaveBeenCalled();
  expect(() => packageItem({ ...item, userId: userId + 1 })).toThrow(
    ServiceUnavailableException,
  );
});

it('rejects revocation, removal, and revision changes during an authorized read', async () => {
  for (const delta of [
    { version: 3 },
    { enabled: false },
    { removing: true },
    null,
  ]) {
    const { session, service, item, read, findUnique } = await fixture();
    findUnique
      .mockResolvedValueOnce(item)
      .mockResolvedValueOnce(delta && { ...item, ...delta });
    await expect(
      service.readPluginResources(session, installationId, request),
    ).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
  }
  const { session, service } = await fixture();
  session.assertCurrent
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('expired'));
  await expect(
    service.readPluginResources(session, installationId, request),
  ).rejects.toThrow('expired');
});

function hosted(chatOnly: boolean) {
  const page = (view: string) => ({
    id: view,
    surface: 'workspace',
    kind: 'page',
    source: { type: 'bundle', path: 'ui/main.html' },
  });
  const target = 'math.squares';
  return {
    sdkMajor: 1,
    hostedOperations: [{ target, progressView: 'progress' }],
    entrypoints: {
      ...(chatOnly ? {} : { sidebar: { view: 'main' } }),
      chat: { panels: ['panel'], cards: ['progress'] },
    },
    views: [
      ...(chatOnly ? [] : [page('main')]),
      page('panel'),
      {
        id: 'progress',
        surface: 'message',
        kind: 'declarative',
        component: 'taskCard',
        openView: 'panel',
      },
    ],
    permissions: [
      { view: 'panel', action: 'services.call', target },
      { view: 'panel', action: 'tasks.observe', target },
      { view: 'progress', action: 'views.open', target: 'panel' },
    ],
  };
}

it('keeps the exact historic summary for an SDK declaration without a hosted operation', async () => {
  const { item, revision, session, storage } = await fixture({
    sdkMajor: 1,
    entrypoints: { sidebar: { view: 'main' } },
  });
  const historic =
    '{"name":"阅读","kind":"app","sidebarView":"main","openViews":["main"],"requestedPermissions":[],"unsupported":["sdk"]}';
  expect(JSON.stringify(revision.summary)).toBe(historic);
  expect(packageItem(item)).not.toHaveProperty('sdk');
  await expect(
    readVerified(storage, session, {
      ...revision,
      summary: JSON.parse(historic),
    }),
  ).resolves.toHaveLength(2);
});

it.each(['chat', 'hybrid'])(
  'separates %s panels from main pages and never reads a task card',
  async (kind) => {
    const chatOnly = kind === 'chat';
    const manifest = hosted(chatOnly);
    const { item, read, service, session } = await fixture(manifest);
    expect(packageItem(item)).toMatchObject({
      kind,
      sidebarView: chatOnly ? null : 'main',
      openViews: chatOnly ? [] : ['main'],
      requestedPermissions: manifest.permissions,
      sdk: {
        sdkMajor: 1,
        views: ['panel'],
        chatPanels: ['panel'],
        taskCards: [
          { target: 'math.squares', view: 'progress', openView: 'panel' },
        ],
      },
    });
    const get = (viewId: string) =>
      service.readPluginResources(session, installationId, {
        ...request,
        viewId,
      });
    await expect(get('progress')).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    if (chatOnly)
      await expect(get('main')).rejects.toMatchObject({
        code: ErrorCode.FORBIDDEN,
      });
    expect(read).not.toHaveBeenCalled();
    await expect(get('panel')).resolves.toMatchObject({
      viewId: 'panel',
      revisionId: id,
    });
    if (!chatOnly)
      await expect(get('main')).resolves.toMatchObject({
        viewId: 'main',
        revisionId: id,
      });
  },
);

it('rejects self-reported grants and a valid but divergent stored permission list', async () => {
  const { body, item, session, storage, revision } = await fixture(
    hosted(true),
  );
  const forged = { ...body, approved: true };
  await expect(prepareUpload(null, forged)).rejects.toMatchObject({
    code: ErrorCode.INVALID_PARAMS,
  });
  const summary = {
    ...revision.summary,
    requestedPermissions: [
      ...revision.summary.requestedPermissions,
      { view: 'panel', action: 'tasks.cancel', target: 'math.squares' },
    ],
  };
  expect(() =>
    packageItem({
      ...item,
      revision: { ...revision, summary: { ...summary, approved: true } },
    }),
  ).toThrow(ServiceUnavailableException);
  expect(() =>
    packageItem({ ...item, revision: { ...revision, summary } }),
  ).not.toThrow();
  await expect(
    readVerified(storage, session, { ...revision, summary }),
  ).rejects.toBeInstanceOf(ServiceUnavailableException);
});

it('discards an in-flight panel after an upgrade drops its SDK entry', async () => {
  const { item, findUnique, session, service, read } = await fixture(
    hosted(true),
  );
  const next = await fixture({ entrypoints: { sidebar: { view: 'main' } } });
  const revisionId = randomUUID();
  findUnique.mockResolvedValueOnce(item).mockResolvedValueOnce({
    ...next.item,
    version: 3,
    revisionId,
    revision: { ...next.revision, id: revisionId },
  });
  await expect(
    service.readPluginResources(session, installationId, {
      ...request,
      viewId: 'panel',
    }),
  ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
  expect(read).toHaveBeenCalledOnce();
});

it('denies a new sidebar pin for an enabled chat-only installation', async () => {
  const { item, session, storage } = await fixture(hosted(true));
  const tx = {
    $executeRaw: vi.fn(),
    $queryRaw: vi
      .fn()
      .mockResolvedValue([{ userId, catalogVersion: 3, pinsVersion: 1 }]),
    pluginOperation: { findUnique: vi.fn().mockResolvedValue(null) },
    personalPlugin: { findMany: vi.fn().mockResolvedValue([item]) },
    pluginPin: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
  };
  const service = new PluginService(
    {
      $transaction: async (run: (db: typeof tx) => Promise<unknown>) => run(tx),
    } as unknown as PrismaService,
    storage,
  );
  await expect(
    service.replacePluginCatalogPins(session, {
      operationId: randomUUID(),
      expectedPinsVersion: 1,
      pins: [{ installationId, expectedVersion: item.version }],
    }),
  ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
  expect(tx.pluginPin.deleteMany).not.toHaveBeenCalled();
});

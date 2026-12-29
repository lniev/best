import { randomBytes, randomUUID } from 'node:crypto';
import {
  ErrorCode,
  parsePluginBinding,
  PLUGIN_UPLOAD_JSON_BYTES,
} from '@best/contracts';
import { ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/configure-http.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { PluginService } from '../src/modules/agent/plugin/plugin.service.js';

const root = '/api/agent/plugins';
const userId = 101;
const sid = randomUUID();
const installationId = randomUUID();
const operationId = randomUUID();
const input = {
  name: '日历',
  url: 'https://calendar.example.org/month',
  operationId,
};
const receipt = { userId, operationId, installationId, catalogVersion: 2 };
const list = {
  userId,
  catalogVersion: 1,
  pinsVersion: 1,
  list: [],
  pinnedIds: [],
};
const target = {
  userId,
  installationId,
  binding: parsePluginBinding(input.url),
  version: 2,
};
const revisionId = randomUUID();
const read = { expectedVersion: 2, revisionId, viewId: 'main' };
const transfer = {
  packageDigest: 'ab'.repeat(32),
  files: [
    { path: 'plugin.json', base64: 'e30=' },
    { path: 'ui/index.html', base64: 'YWJj' },
  ],
};
const upload = { ...transfer, operationId, source: 'directory' };
const install = { ...upload, expectedCatalogVersion: 1 };
const installV2 = { ...install, readSupport: 'remote-read-v1' };
const upgrade = {
  ...upload,
  expectedVersion: 2,
  expectedRevisionId: revisionId,
};
const upgradeV2 = { ...upgrade, readSupport: 'none-v1' };
const renew = { expectedVersion: 2, revisionId };
const lease = {
  userId,
  installationId,
  version: 2,
  revisionId,
  leaseMs: 15000,
};
const leasePath = '/' + installationId + '/task-lease';
const upgradePathV2 = '/v2/' + installationId + '/upgrade';
const listV2 = { ...list, protocolVersion: 2 };
const resources = {
  ...transfer,
  userId,
  installationId,
  version: 2,
  revisionId,
  viewId: 'main',
};
const packages = {
  listPluginCatalogV2: vi.fn().mockResolvedValue(listV2),
  installPluginPackageV2: vi.fn().mockResolvedValue(receipt),
  upgradePluginPackageV2: vi.fn().mockResolvedValue(receipt),
  renewPluginTaskLease: vi.fn().mockResolvedValue(lease),
  listPluginCatalog: vi.fn().mockResolvedValue(list),
  replacePluginCatalogPins: vi
    .fn()
    .mockResolvedValue({ ...receipt, installationId: null }),
  installPluginPackage: vi.fn().mockResolvedValue(receipt),
  upgradePluginPackage: vi.fn().mockResolvedValue(receipt),
  readPluginResources: vi.fn().mockResolvedValue(resources),
};
const legacy = {
  list: vi.fn().mockResolvedValue(list),
  create: vi.fn().mockResolvedValue(receipt),
  replace: vi.fn().mockResolvedValue(receipt),
  replacePins: vi.fn().mockResolvedValue({ ...receipt, installationId: null }),
  setEnabled: vi.fn().mockResolvedValue(receipt),
  remove: vi.fn().mockResolvedValue(receipt),
  resolve: vi.fn().mockResolvedValue(target),
  receipt: vi.fn().mockResolvedValue(receipt),
};
const service = { ...legacy, ...packages };
const findFirst = vi
  .fn()
  .mockResolvedValue({ expiresAt: new Date(Date.now() + 60000) });
let app: NestExpressApplication;
let jwt: JwtService;
let access: string;
let origin: string;

beforeAll(async () => {
  vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue({ authSession: { findFirst } })
    .overrideProvider(PluginService)
    .useValue(service)
    .compile();
  app = module.createNestApplication<NestExpressApplication>({ logger: false });
  configureHttp(app);
  await app.listen(0, '127.0.0.1');
  origin = await app.getUrl();
  jwt = app.get(JwtService);
  access = jwt.sign({ sub: String(userId), sid });
});
beforeEach(() => {
  vi.clearAllMocks();
});
afterAll(async () => {
  await app?.close();
  vi.unstubAllEnvs();
});

async function send(
  method: string,
  path = '',
  body?: unknown,
  status = 200,
  token = access,
  headers: Record<string, string> = {},
) {
  const response = await fetch(origin + root + path, {
    method,
    headers: {
      origin,
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toMatch(/^application\/json/);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const raw = await response.text();
  expect(raw).not.toContain(access);
  const json = JSON.parse(raw);
  expect(json.requestId).toEqual(expect.any(String));
  expect(json.requestId).toBe(response.headers.get('x-request-id'));
  if (status !== 200) {
    expect(json.data).toBeNull();
    expect(raw).not.toContain(input.url);
    expect(raw).not.toContain(transfer.packageDigest);
    return json.code;
  }
  expect(json.code).toBe(0);
  return json.data;
}

it('registers all eight routes and binds the verified owner and session', async () => {
  const path = '/' + installationId;
  const at = { expectedVersion: 2 };
  const versioned = { ...at, operationId };
  expect(
    await send('GET', '', undefined, 200, access, { 'if-none-match': '*' }),
  ).toEqual(list);
  expect(await send('POST', '', input)).toEqual(receipt);
  expect(
    await send('PUT', '/pins', {
      operationId,
      expectedPinsVersion: 1,
      pins: [],
    }),
  ).toEqual({ ...receipt, installationId: null });
  expect(service.replacePins).toHaveBeenCalledOnce();
  expect(service.replace).not.toHaveBeenCalled();
  expect(await send('PUT', path, { ...input, ...at })).toEqual(receipt);
  expect(
    await send('PATCH', path + '/enabled', { ...versioned, enabled: true }),
  ).toEqual(receipt);
  expect(await send('POST', path + '/resolve', at)).toEqual(target);
  expect(await send('POST', path + '/remove', versioned)).toEqual(receipt);
  expect(await send('GET', '/operations/' + operationId)).toEqual(receipt);
  for (const handler of Object.values(legacy)) {
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0]).toMatchObject({ userId, sessionId: sid });
  }
  for (const handler of Object.values(packages))
    expect(handler).not.toHaveBeenCalled();
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: sid,
        userId,
        revokedAt: null,
        user: { isActive: true },
      }),
    }),
  );
});

it('rejects missing, invalid, expired, legacy and revoked sessions', async () => {
  expect(await send('GET', '', undefined, 401, '')).toBe(
    ErrorCode.UNAUTHORIZED,
  );
  expect(await send('GET', '', undefined, 401, 'invalid')).toBe(
    ErrorCode.TOKEN_INVALID,
  );
  expect(
    await send(
      'GET',
      '',
      undefined,
      401,
      jwt.sign({ sub: '101', sid }, { expiresIn: -1 }),
    ),
  ).toBe(ErrorCode.TOKEN_EXPIRED);
  expect(await send('GET', '', undefined, 401, jwt.sign({ sub: '101' }))).toBe(
    ErrorCode.TOKEN_INVALID,
  );
  findFirst.mockResolvedValueOnce(null);
  expect(await send('GET', '', undefined, 401)).toBe(ErrorCode.TOKEN_INVALID);
  expect(service.list).not.toHaveBeenCalled();
});

it('rejects query, GET body, wrong media type, extra owner, malformed inputs and cross-origin writes before dispatch', async () => {
  await send('GET', '?userId=202', undefined, 400);
  await request(origin)
    .get(root)
    .set('Authorization', 'Bearer ' + access)
    .send({})
    .expect(400)
    .expect('Cache-Control', 'no-store');
  await send('POST', '', input, 400, access, { 'content-type': 'text/plain' });
  await send('POST', '', { ...input, userId: 202 }, 400);
  await send('POST', '', '{', 400);
  await send('POST', '', input, 403, access, {
    origin: 'https://other.example.org',
  });
  await send(
    'POST',
    '/' + installationId + '/resolve',
    { expectedVersion: 2, url: input.url },
    400,
  );
  await send('PUT', '/not-a-uuid', { ...input, expectedVersion: 1 }, 400);
  for (const handler of Object.values(service))
    expect(handler).not.toHaveBeenCalled();
});

it('does not expose database errors or serialize malformed successful data', async () => {
  service.list
    .mockRejectedValueOnce(new Error(input.url))
    .mockResolvedValueOnce({ ...list, extra: input.url });
  expect(await send('GET', '', undefined, 500)).toBe(ErrorCode.INTERNAL_ERROR);
  expect(await send('GET', '', undefined, 500)).toBe(ErrorCode.INTERNAL_ERROR);
});

it('binds all five package routes to the verified session and exact DTOs', async () => {
  const pins = { operationId, expectedPinsVersion: 1, pins: [] };
  const owner = expect.objectContaining({ userId, sessionId: sid });
  expect(
    await send('GET', '/catalog', undefined, 200, access, {
      'if-none-match': '*',
      'if-modified-since': new Date().toUTCString(),
    }),
  ).toEqual(list);
  expect(await send('PUT', '/catalog/pins', pins)).toEqual({
    ...receipt,
    installationId: null,
  });
  expect(await send('POST', '/packages', install)).toEqual(receipt);
  expect(
    await send('POST', '/' + installationId + '/upgrade', upgrade),
  ).toEqual(receipt);
  expect(await send('POST', '/' + installationId + '/resources', read)).toEqual(
    resources,
  );
  expect(service.listPluginCatalog).toHaveBeenCalledWith(owner);
  expect(service.replacePluginCatalogPins).toHaveBeenCalledWith(owner, pins);
  expect(service.installPluginPackage).toHaveBeenCalledWith(owner, install);
  expect(service.upgradePluginPackage).toHaveBeenCalledWith(
    owner,
    installationId,
    upgrade,
  );
  expect(service.readPluginResources).toHaveBeenCalledWith(
    owner,
    installationId,
    read,
  );
  for (const handler of Object.values(legacy))
    expect(handler).not.toHaveBeenCalled();
});

it('limits only canonical package writes to 1.5 MiB and keeps other JSON at 100 KiB', async () => {
  for (const [path, body] of [
    ['/packages', install],
    ['/' + installationId + '/upgrade', upgrade],
    ['/v2/packages', installV2],
    [upgradePathV2, upgradeV2],
  ] as const) {
    const exact = JSON.stringify(body).padEnd(PLUGIN_UPLOAD_JSON_BYTES);
    expect(
      await send('POST', path, exact, 200, access, {
        'content-type': 'application/json; charset=UTF-8',
      }),
    ).toEqual(receipt);
    expect(await send('POST', path, exact + ' ', 413)).toBe(
      ErrorCode.INVALID_PARAMS,
    );
  }
  expect(service.installPluginPackage).toHaveBeenCalledOnce();
  expect(service.upgradePluginPackage).toHaveBeenCalledOnce();
  expect(service.installPluginPackageV2).toHaveBeenCalledOnce();
  expect(service.upgradePluginPackageV2).toHaveBeenCalledOnce();
  const large = '{}'.padEnd(102401);
  await send('POST', '', large, 413);
  await send('PUT', '/packages', large, 413);
  await send('POST', '/' + installationId + '/resources', large, 413);
  await send('PUT', '/catalog/pins', large, 413);
  await send('POST', '/%70ackages', large, 413);
  await send('POST', '/v2/%70ackages', large, 413);
  await send('PUT', '/v2/packages', large, 413);
  await send('POST', '/v2/' + installationId + '/resources', large, 413);
  await send('POST', leasePath, large, 413);
  expect(service.renewPluginTaskLease).not.toHaveBeenCalled();
  expect(service.readPluginResources).not.toHaveBeenCalled();
});

it('rejects upload aliases, encoded IDs, query strings, compression and non-UTF-8 before dispatch', async () => {
  const encoded =
    '%' + installationId.charCodeAt(0).toString(16) + installationId.slice(1);
  for (const path of ['/packages/', '/Packages', '/packages?x=1'])
    await send('POST', path, install, 400);
  for (const path of [
    '/' + encoded + '/upgrade',
    '/' + installationId + '/UPGRADE',
    '/bad/upgrade',
  ])
    await send('POST', path, upgrade, 400);
  for (const [header, value] of [
    ['content-type', 'application/json; charset=utf-16le'],
    ['content-type', 'application/json; charset=utf-8; charset=utf-16'],
    ['content-type', 'text/plain'],
    ['content-encoding', 'gzip'],
    ['content-transfer-encoding', 'base64'],
  ]) {
    expect(
      await send('POST', '/packages', install, 400, access, {
        [header]: value,
      }),
    ).toBe(ErrorCode.INVALID_PARAMS);
  }
  expect(service.installPluginPackage).not.toHaveBeenCalled();
  expect(service.upgradePluginPackage).not.toHaveBeenCalled();
});

it('guards package routes and rejects caller-supplied authority or storage fields', async () => {
  const path = '/' + installationId + '/resources';
  await send('GET', '/catalog', undefined, 401, '');
  await send('GET', '/catalog?owner=1', undefined, 400);
  await send('POST', '/packages', install, 403, access, {
    origin: 'https://other.example.org',
  });
  findFirst.mockResolvedValueOnce(null);
  await send('POST', path, read, 401);
  await send('POST', path, { ...read, key: input.url }, 400);
  await send('POST', '/packages', { ...install, userId }, 400);
  await send('POST', '/packages', { ...install, files: [] }, 400);
  await send(
    'POST',
    '/' + installationId + '/upgrade',
    { ...upgrade, expectedRevisionId: 'invalid' },
    400,
  );
  await send('PUT', '/catalog/pins', { operationId, pins: [] }, 400);
  for (const handler of Object.values(service))
    expect(handler).not.toHaveBeenCalled();
});

it('redacts storage errors and rejects resource responses with private fields', async () => {
  service.readPluginResources
    .mockRejectedValueOnce(new ServiceUnavailableException(input.url))
    .mockResolvedValueOnce({ ...resources, objectKey: input.url });
  const path = '/' + installationId + '/resources';
  for (const status of [503, 500])
    expect(await send('POST', path, read, status)).toBe(
      ErrorCode.INTERNAL_ERROR,
    );
});

it('dispatches only the versioned operations with the verified owner and exact schemas', async () => {
  const owner = expect.objectContaining({ userId, sessionId: sid });
  expect(
    await send('GET', '/v2/catalog', undefined, 200, access, {
      'if-none-match': '*',
    }),
  ).toEqual(listV2);
  expect(await send('POST', '/v2/packages', installV2)).toEqual(receipt);
  expect(await send('POST', upgradePathV2, upgradeV2)).toEqual(receipt);
  expect(service.listPluginCatalogV2).toHaveBeenCalledExactlyOnceWith(owner);
  expect(service.installPluginPackageV2).toHaveBeenCalledExactlyOnceWith(
    owner,
    installV2,
  );
  expect(service.upgradePluginPackageV2).toHaveBeenCalledExactlyOnceWith(
    owner,
    installationId,
    upgradeV2,
  );
  expect(service.listPluginCatalog).not.toHaveBeenCalled();
  expect(service.installPluginPackage).not.toHaveBeenCalled();
  expect(service.upgradePluginPackage).not.toHaveBeenCalled();
});

it('rejects cross-version writes and forged installation decisions before dispatch', async () => {
  for (const [path, body] of [
    ['/packages', installV2],
    ['/' + installationId + '/upgrade', upgradeV2],
    ['/v2/packages', install],
    ['/v2/packages', { ...installV2, readSupport: 'none-v1' }],
    ['/v2/packages', { ...installV2, readDeclaration: {} }],
    [upgradePathV2, upgrade],
    [upgradePathV2, { ...upgradeV2, readSupport: 'unknown' }],
    [upgradePathV2, { ...upgradeV2, enabled: true }],
  ] as const)
    await send('POST', path, body, 400);
  for (const handler of Object.values(service))
    expect(handler).not.toHaveBeenCalled();
});

it('preserves separate strict catalog and lease responses', async () => {
  service.listPluginCatalog.mockResolvedValueOnce(listV2);
  service.listPluginCatalogV2.mockResolvedValueOnce(list);
  service.renewPluginTaskLease.mockResolvedValueOnce({
    ...lease,
    taskId: operationId,
  });
  await send('GET', '/catalog', undefined, 500);
  await send('GET', '/v2/catalog', undefined, 500);
  await send('POST', leasePath, renew, 500);
});

it('renews only the authenticated installation without any task or identity fields', async () => {
  expect(await send('POST', leasePath, renew)).toStrictEqual(lease);
  expect(service.renewPluginTaskLease).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ userId, sessionId: sid }),
    installationId,
    renew,
  );
  for (const extra of [
    'taskId',
    'deviceId',
    'userId',
    'installationId',
    'operationId',
    'progress',
    'fileName',
    'content',
    'arguments',
    'result',
    'conversationId',
    'leaseMs',
    'expiresAt',
  ])
    await send('POST', leasePath, { ...renew, [extra]: operationId }, 400);
  for (const invalid of [
    {},
    { ...renew, expectedVersion: 0 },
    { ...renew, revisionId: 'invalid' },
  ])
    await send('POST', leasePath, invalid, 400);
  expect(service.renewPluginTaskLease).toHaveBeenCalledOnce();
});

it('requires login, CSRF checks and canonical JSON on the new routes', async () => {
  await send('GET', '/v2/catalog', undefined, 401, '');
  await send('GET', '/v2/catalog?x=1', undefined, 400);
  for (const [path, body] of [
    ['/v2/packages', installV2],
    [upgradePathV2, upgradeV2],
    [leasePath, renew],
  ] as const) {
    await send('POST', path, body, 401, '');
    await send('POST', path, body, 403, access, {
      origin: 'https://other.example.org',
    });
    await send('POST', path, body, 403, access, {
      'sec-fetch-site': 'cross-site',
    });
    for (const alias of [path + '/', path.toUpperCase(), path + '?x=1'])
      await send('POST', alias, body, 400);
    await send('POST', path, body, 400, access, {
      'content-type': 'application/json; charset=utf-16le',
    });
    await send('POST', path, body, 400, access, { 'content-encoding': 'gzip' });
  }
  const encoded =
    '%' + installationId.charCodeAt(0).toString(16) + installationId.slice(1);
  await send('POST', '/' + encoded + '/task-lease', renew, 400);
  await send('POST', '/v2/' + encoded + '/upgrade', upgradeV2, 400);
  findFirst.mockResolvedValueOnce(null);
  await send('POST', leasePath, renew, 401);
  for (const handler of Object.values(service))
    expect(handler).not.toHaveBeenCalled();
});

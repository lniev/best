import { randomBytes, randomUUID } from 'node:crypto';
import { ErrorCode, type McpConnection } from '@best/contracts';
import { StandardSchemaSerializerInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter.js';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor.js';
import { RequestValidationPipe } from '../src/common/pipes/request-validation.pipe.js';
import {
  McpCatalogError,
  McpCatalogService,
} from '../src/modules/agent/mcp/catalog/index.js';
import { McpManagementController } from '../src/modules/agent/mcp/management/mcp-management.controller.js';
import { McpManagementService } from '../src/modules/agent/mcp/management/mcp-management.service.js';
import {
  MCP_MANAGEMENT_LIFECYCLE,
  mcpNoStore,
} from '../src/modules/agent/mcp/management/mcp-management-http.js';
import { JwtAuthGuard } from '../src/modules/auth/jwt-auth.guard.js';

const jwt = new JwtService({
  secret: randomBytes(32),
  verifyOptions: { algorithms: ['HS256'] },
});
const access = jwt.sign({ sub: '17' }, { expiresIn: 300 });
const root = '/api/agent/mcp/connections';
const connectionId = randomUUID();
const item: McpConnection = {
  connectionId,
  serviceId: randomUUID(),
  label: 'Clock',
  revision: 2,
  transport: 'streamable-http',
  enabled: true,
  status: 'disconnected',
  hasCredential: true,
};
const input = {
  label: item.label,
  endpoint: 'https://clock.example.org/mcp',
  credential: 'synthetic-private',
};
const path = '/' + connectionId;
const at = { expectedRevision: 2 };
const lifecycle = {
  login: vi.fn().mockResolvedValue({ userId: 17, sessionId: randomUUID() }),
  revokeConnection: vi.fn(),
};
const catalog = {
  list: vi.fn().mockResolvedValue([item]),
  createRemote: vi.fn().mockResolvedValue(item),
  replaceRemote: vi.fn().mockResolvedValue(item),
  replaceCredential: vi.fn().mockResolvedValue(item),
  setEnabled: vi.fn().mockResolvedValue(item),
  remove: vi.fn().mockResolvedValue(undefined),
  tools: vi.fn().mockResolvedValue({ list: [] }),
  setToolEnabled: vi.fn().mockResolvedValue(item),
  beginRefresh: vi.fn().mockRejectedValue(new McpCatalogError('denied')),
};
let app: NestExpressApplication;
let origin: string;

beforeAll(async () => {
  const module = await Test.createTestingModule({
    controllers: [McpManagementController],
    providers: [
      McpManagementService,
      { provide: McpCatalogService, useValue: catalog },
      { provide: JwtService, useValue: jwt },
      { provide: MCP_MANAGEMENT_LIFECYCLE, useValue: lifecycle },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(jwt))
    .compile();
  app = module.createNestApplication<NestExpressApplication>({ logger: false });
  app.setGlobalPrefix('api');
  app.use('/api/agent/mcp', mcpNoStore);
  app.enableCsrfProtection();
  app.useGlobalPipes(new RequestValidationPipe());
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(
    new ResponseInterceptor(new Reflector()),
    new StandardSchemaSerializerInterceptor(new Reflector()),
  );
  await app.listen(0, '127.0.0.1');
  origin = await app.getUrl();
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  vi.clearAllMocks();
});

async function send(
  method: string,
  suffix = '',
  body?: unknown,
  status = 200,
  token = access,
  source = origin,
) {
  const response = await fetch(origin + root + suffix, {
    method,
    headers: {
      origin: source,
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      'content-type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const raw = await response.text();
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  for (const secret of [input.endpoint, input.credential, access])
    expect(raw).not.toContain(secret);
  const payload = JSON.parse(raw);
  expect(payload.requestId).toBeTruthy();
  if (status === 200) expect(payload.code).toBe(0);
  else expect(payload.data).toBeNull();
  return payload;
}

it('documents only the nine personal operations with Bearer security and typed success', () => {
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().addBearerAuth().build(),
  );
  const ids: string[] = [];
  for (const [path, operations] of Object.entries(doc.paths)) {
    expect(path.startsWith(root)).toBe(true);
    for (const [method, operation] of Object.entries(operations)) {
      ids.push(operation.operationId);
      expect(operation.security).toEqual([{ bearer: [] }]);
      expect(
        operation.responses[200].content['application/json'].schema,
      ).toBeDefined();
      expect(Boolean(operation.requestBody)).toBe(
        ['post', 'patch', 'put'].includes(method),
      );
      if (path.includes('{connectionId}'))
        expect(operation.parameters).toContainEqual(
          expect.objectContaining({
            in: 'path',
            name: 'connectionId',
            required: true,
          }),
        );
      if (method === 'delete')
        expect(operation.parameters).toContainEqual(
          expect.objectContaining({
            in: 'query',
            name: 'expectedRevision',
            required: true,
          }),
        );
    }
  }
  expect(ids.sort()).toEqual(
    [
      'listMcpConnections',
      'createMcpConnection',
      'replaceMcpConnection',
      'replaceMcpCredential',
      'setMcpConnectionEnabled',
      'deleteMcpConnection',
      'discoverMcpTools',
      'listMcpTools',
      'setMcpToolEnabled',
    ].sort(),
  );
});

it('requires a valid canonical JWT identity, same origin writes and no-store even on early rejection', async () => {
  for (const token of [
    '',
    'invalid',
    jwt.sign({ sub: '017' }, { expiresIn: 90 }),
    jwt.sign({ sub: '17' }, { expiresIn: -2 }),
  ]) {
    await send('GET', '', undefined, 401, token);
  }
  await send('POST', '', input, 403, access, 'https://other.example.org');
  lifecycle.login
    .mockResolvedValueOnce({ userId: 18, sessionId: randomUUID() })
    .mockRejectedValueOnce(new Error('revoked'));
  await send('GET', '', undefined, 401);
  await send('GET', '', undefined, 401);
  await send('POST', '', input.credential + '{', 400);
  await send('POST', '', { ...input, label: 'a'.repeat(110000) }, 413);
  expect(catalog.list).not.toHaveBeenCalled();
  expect(catalog.createRemote).not.toHaveBeenCalled();
});

it('rejects injected ownership, command, credential, URL and revision fields before network access', async () => {
  for (const extra of [
    { userId: 17 },
    { device: {} },
    { endpoint: 'http://127.0.0.1' },
    { credential: access },
    { credential: jwt.sign({ sub: '18' }, { expiresIn: -10 }) },
  ]) {
    await send('POST', '', { ...input, ...extra }, 400);
  }
  await send('POST', '?userId=17', input, 400);
  await send('POST', path + '/discover', { ...at, method: 'tools/call' }, 400);
  await send(
    'POST',
    path + '/discover',
    { ...at, endpoint: input.endpoint },
    400,
  );
  await send('GET', path + '/tools?device=x', undefined, 400);
  await send(
    'DELETE',
    path + '?expectedRevision=2&expectedRevision=3',
    undefined,
    400,
  );
  await send('DELETE', path + '?expectedRevision=2', at, 400);
  await send(
    'PATCH',
    path + '/tools',
    { ...at, toolId: 'convert', enabled: true },
    400,
  );
  await send('POST', path + '/call', at, 404);
  expect(catalog.createRemote).not.toHaveBeenCalled();
  expect(catalog.beginRefresh).not.toHaveBeenCalled();
  expect(catalog.remove).not.toHaveBeenCalled();
});

it('refuses self-reported declarations, policy and caller identity on both discovery and enablement', async () => {
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
  const tool = {
    wireName: 'convert',
    definitionHash: 'a'.repeat(64),
    declaration: { schemaVersion: 1 },
  };
  for (const input of [
    { tools: [tool] },
    tool,
    { grantHash: 'b'.repeat(64) },
    { userId: 18 },
    { deviceId: randomUUID() },
  ]) {
    await send('POST', path + '/discover', { ...at, ...input }, 400);
    await send(
      'PATCH',
      path + '/tools',
      { ...at, toolId, enabled: true, ...input },
      400,
    );
  }
  expect(catalog.beginRefresh).not.toHaveBeenCalled();
  expect(catalog.setToolEnabled).not.toHaveBeenCalled();
  expect(lifecycle.revokeConnection).not.toHaveBeenCalled();
});

it('passes the signed owner, exact path and version to catalog commands and returns only summaries', async () => {
  const signal = expect.any(AbortSignal);
  const owner = { userId: 17 };
  const revision = { connectionId, ...at };
  expect((await send('GET')).data).toEqual({ list: [item] });
  expect((await send('POST', '', input)).data).toEqual(item);
  expect(catalog.createRemote).toHaveBeenCalledWith(17, input, signal);
  await send('PUT', path, { ...at, ...input });
  expect(catalog.replaceRemote).toHaveBeenCalledWith(
    17,
    revision,
    input,
    signal,
  );
  await send('PUT', path + '/credential', { ...at, credential: null });
  expect(catalog.replaceCredential).toHaveBeenCalledWith(
    17,
    revision,
    null,
    signal,
  );
  await send('PATCH', path + '/enabled', { ...at, enabled: false });
  expect(catalog.setEnabled).toHaveBeenCalledWith(
    owner,
    { ...revision, enabled: false },
    signal,
  );
  expect((await send('GET', path + '/tools')).data).toEqual({ list: [] });
  expect(catalog.tools).toHaveBeenCalledWith(owner, connectionId, signal);
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
  await send('PATCH', path + '/tools', { ...at, toolId, enabled: true });
  expect(catalog.setToolEnabled).toHaveBeenCalledWith(
    owner,
    revision,
    toolId,
    true,
    signal,
  );
  await send('POST', path + '/discover', at, 409);
  expect(catalog.beginRefresh).toHaveBeenCalledWith(owner, revision, signal);
  expect((await send('DELETE', path + '?expectedRevision=2')).data).toBeNull();
  expect(catalog.remove).toHaveBeenCalledWith(owner, revision, signal);
  expect(lifecycle.revokeConnection).toHaveBeenCalledTimes(5);
  expect(lifecycle.revokeConnection).toHaveBeenCalledWith(17, connectionId);
});

it('conceals foreign ids, reports owned conflicts and sanitizes unexpected storage errors', async () => {
  catalog.remove
    .mockRejectedValueOnce(new McpCatalogError('denied'))
    .mockRejectedValueOnce(new McpCatalogError('denied'));
  catalog.list.mockResolvedValueOnce([]);
  const suffix = path + '?expectedRevision=1';
  expect((await send('DELETE', suffix, undefined, 404)).code).toBe(
    ErrorCode.NOT_FOUND,
  );
  expect((await send('DELETE', suffix, undefined, 409)).code).toBe(
    ErrorCode.CONFLICT,
  );
  catalog.list.mockRejectedValueOnce(new Error(JSON.stringify(input)));
  expect((await send('GET', '', undefined, 503)).code).toBe(
    ErrorCode.INTERNAL_ERROR,
  );
  expect(lifecycle.revokeConnection).not.toHaveBeenCalled();
  catalog.list.mockResolvedValueOnce([{ ...item, ...input }]);
  await send('GET', '', undefined, 500);
});

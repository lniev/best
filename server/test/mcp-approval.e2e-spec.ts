import { randomUUID } from 'node:crypto';
import {
  mcpApprovalListSchema,
  type McpApprovalPreview,
} from '@best/contracts';
import {
  StandardSchemaSerializerInterceptor,
  type INestApplication,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter.js';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor.js';
import { RequestValidationPipe } from '../src/common/pipes/request-validation.pipe.js';
import { JwtAuthGuard } from '../src/modules/auth/jwt-auth.guard.js';
import {
  McpApprovalController,
  McpApprovalService,
} from '../src/modules/agent/mcp/approval/index.js';
import { createRemoteMcpClient } from '../src/modules/agent/mcp/remote/remote-client.js';
import { approvalFixture, decision } from './mcp-approval.fixture.js';
import {
  fixture,
  modern,
  service,
} from './unit/modules/agent/mcp/remote/https.fixture.js';

let mcp: Awaited<ReturnType<typeof fixture>>;
let f: ReturnType<typeof approvalFixture>;
let app: INestApplication;
let url: string;
let token: string;

beforeAll(async () => {
  mcp = await fixture();
});
afterAll(async () => {
  await mcp.close();
});
beforeEach(async () => {
  f = approvalFixture();
  token = f.jwt.sign({ sub: String(f.login.userId), sid: f.login.sessionId });
  const module = await Test.createTestingModule({
    controllers: [McpApprovalController],
    providers: [
      { provide: McpApprovalService, useValue: f.approvals },
      { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
      {
        provide: APP_INTERCEPTOR,
        useClass: StandardSchemaSerializerInterceptor,
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(f.jwt))
    .compile();
  app = module.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.enableCsrfProtection();
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(new RequestValidationPipe());
  await app.listen(0, '127.0.0.1');
  url = (await app.getUrl()) + '/api/agent/mcp/approvals';
  mcp.posts.length = 0;
  mcp.settings.handler = service(modern);
  mcp.inject();
});
afterEach(async () => {
  f.controller.abort();
  await app.close();
  vi.restoreAllMocks();
  await vi.waitFor(() => expect(mcp.sockets.size).toBe(0), { interval: 5 });
});

async function http(
  body?: object,
  access = token,
  site = 'same-origin',
  suffix = '',
) {
  const response = await fetch(url + (body ? '/decision' : '') + suffix, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: 'Bearer ' + access,
      'sec-fetch-site': site,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json();
  if (response.status !== 403)
    expect(response.headers.get('cache-control')).toBe('no-store');
  if (response.status === 200) {
    expect(json.code).toBe(0);
  }
  return { status: response.status, data: json.data, code: json.code };
}

async function discover() {
  // Stand-in for the separate, user-initiated management discovery.
  const client = createRemoteMcpClient({
    userId: f.login.userId,
    binding: f.remote,
    signal: f.run.signal,
    isAuthorized: async (op) => op.kind === 'discover',
  });
  try {
    const snapshot = await client.discover(f.run.signal);
    f.catalog.resolve.mockResolvedValue({
      ...f.binding,
      definitionHash: snapshot.tools[0].definitionHash,
    });
  } finally {
    await client.close();
    mcp.posts.length = 0;
  }
}

async function preview(phase: McpApprovalPreview['phase']) {
  await f.pending(phase);
  const response = await http();
  expect(response.status).toBe(200);
  expect(JSON.stringify(response)).not.toMatch(
    /synthetic-remote-only|private-provider|private-key|mcp\/v1|bindingKey|sessionId|definitionHash/,
  );
  return mcpApprovalListSchema.parse(response.data).list[0];
}

it('checks two distinct approvals over loopback Nest HTTP before releasing a real TLS MCP result', async () => {
  await discover();
  const complete = vi.fn();
  const outcome = f.approvals.invoke(f.run).then((result) => {
    complete();
    return result;
  });
  f.run.arguments.metres = 999;
  const first = await preview('invoke');
  expect(first).toMatchObject({
    phase: 'invoke',
    arguments: { metres: 1.25 },
    origin: 'https://clock.example.org',
    name: '单位换算',
    service: '换算服务',
    modelName: '测试模型',
    hasCredential: true,
    revision: 3,
  });
  expect(first).not.toHaveProperty('output');
  expect(mcp.posts).toHaveLength(0);
  const votes = await Promise.all([
    http(decision(first)),
    http(decision(first)),
  ]);
  expect(votes.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 404]);
  const next = await preview('release');
  expect(next).toMatchObject({
    callId: first.callId,
    phase: 'release',
    arguments: first.arguments,
    output: { centimetres: 125 },
  });
  expect(next.approvalId).not.toBe(first.approvalId);
  expect(complete).not.toHaveBeenCalled();
  expect(await http(decision(first))).toMatchObject({
    status: 404,
    data: null,
  });
  const calls = mcp.posts.filter((post) => post.method === 'tools/call');
  expect(calls).toHaveLength(1);
  expect(calls[0].params.arguments).toEqual(first.arguments);
  expect(calls[0].headers.authorization).toBe('Bearer synthetic-remote-only');
  expect(calls[0].raw).not.toContain(first.approvalId);
  const rotated = f.jwt.sign({
    sub: '41',
    sid: f.login.sessionId,
    jti: randomUUID(),
  });
  expect(await http(decision(next), rotated)).toEqual({
    status: 200,
    code: 0,
    data: null,
  });
  expect(await outcome).toEqual({
    callId: first.callId,
    output: { centimetres: 125 },
  });
  expect((await http(decision(next))).status).toBe(404);
  expect((await http()).data).toEqual({ list: [] });
});

it('binds JWT, live sid and owner, hides foreign approvals and rejects replacement payloads, CSRF and stale votes', async () => {
  const outcome = f.approvals.invoke(f.run);
  const first = await preview('invoke');
  for (const userId of [41, 42]) {
    const sid = randomUUID();
    f.sessions.set(sid, userId);
    const access = f.jwt.sign({ sub: String(userId), sid });
    expect((await http(undefined, access)).data).toEqual({ list: [] });
    expect(await http(decision(first), access)).toMatchObject({
      status: 404,
      code: 10003,
    });
  }
  for (const access of [
    'invalid',
    f.jwt.sign({ sub: '41' }),
    f.jwt.sign({ sub: '42', sid: f.login.sessionId }),
  ]) {
    expect((await http(undefined, access)).status).toBe(401);
  }
  for (const extra of [
    { arguments: {} },
    { output: {} },
    { userId: 41 },
    { sessionId: f.login.sessionId },
    { expiresAt: first.expiresAt },
  ]) {
    expect((await http({ ...decision(first), ...extra })).status).toBe(400);
  }
  expect((await http(undefined, token, 'same-origin', '?x=1')).status).toBe(
    400,
  );
  expect((await http(decision(first), token, 'cross-site')).status).toBe(403);
  expect((await http(undefined, token, 'same-site')).status).toBe(403);
  expect((await http({ ...decision(first), phase: 'release' })).status).toBe(
    404,
  );
  expect(
    (await http({ ...decision(first), callId: randomUUID() })).status,
  ).toBe(404);
  expect((await http(decision(first, 'deny'))).status).toBe(200);
  expect(await outcome).toEqual({ callId: first.callId, reason: 'denied' });
  expect(mcp.posts).toHaveLength(0);
  f.sessions.clear();
  expect((await http()).status).toBe(401);
});

it('drops the actual result on release denial and never retries', async () => {
  await discover();
  const outcome = f.approvals.invoke(f.run);
  const first = await preview('invoke');
  await http(decision(first));
  const next = await preview('release');
  expect((await http(decision(next, 'deny'))).status).toBe(200);
  expect((await http(decision(next))).status).toBe(404);
  expect(await outcome).toEqual({ callId: first.callId, reason: 'denied' });
  expect(mcp.posts.filter((p) => p.method === 'tools/call')).toHaveLength(1);
});

it('invalidates only the old revision on definition drift, without calling', async () => {
  const outcome = f.approvals.invoke(f.run);
  await http(decision(await preview('invoke')));
  expect(await outcome).toMatchObject({ reason: 'unavailable' });
  expect(mcp.posts.some((p) => p.method === 'tools/call')).toBe(false);
  expect(f.catalog.invalidate).toHaveBeenCalledWith(
    { userId: 41 },
    { connectionId: f.remote.connectionId, expectedRevision: 3 },
    expect.any(AbortSignal),
  );
});

it('closes an in-flight socket on revocation and cannot resume from the old approval', async () => {
  await discover();
  const normal = service(modern);
  mcp.settings.handler = (post, res) => {
    if (post.method !== 'tools/call') normal(post, res);
  };
  const outcome = f.approvals.invoke(f.run);
  const first = await preview('invoke');
  await http(decision(first));
  await vi.waitFor(
    () =>
      expect(mcp.posts.some((post) => post.method === 'tools/call')).toBe(true),
    { interval: 5 },
  );
  f.approvals.revokeConnection(41, f.remote.connectionId);
  expect(await outcome).toEqual({ callId: first.callId, reason: 'denied' });
  expect((await http(decision(first))).status).toBe(404);
  expect((await http()).data).toEqual({ list: [] });
});

it('exposes only listing and decision in the generated approval API', () => {
  const spec = SwaggerModule.createDocument(app, new DocumentBuilder().build());
  expect(Object.keys(spec.paths).sort()).toEqual([
    '/api/agent/mcp/approvals',
    '/api/agent/mcp/approvals/decision',
  ]);
  expect(
    spec.paths['/api/agent/mcp/approvals/decision'].post?.requestBody,
  ).toBeDefined();
  expect(JSON.stringify(spec.paths)).not.toContain('bindingKey');
  expect(JSON.stringify(spec.paths)).not.toContain('#/$defs/');
});

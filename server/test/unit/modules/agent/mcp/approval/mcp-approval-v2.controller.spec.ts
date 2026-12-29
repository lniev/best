import { randomUUID } from 'node:crypto';
import {
  StandardSchemaSerializerInterceptor,
  type INestApplication,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { HttpExceptionFilter } from '../../../../../../src/common/filters/http-exception.filter.js';
import { ResponseInterceptor } from '../../../../../../src/common/interceptors/response.interceptor.js';
import { RequestValidationPipe } from '../../../../../../src/common/pipes/request-validation.pipe.js';
import { assignRequestId } from '../../../../../../src/common/request-id.js';
import { McpApprovalV2Controller } from '../../../../../../src/modules/agent/mcp/approval/mcp-approval-v2.controller.js';
import { PluginApprovalService } from '../../../../../../src/modules/agent/mcp/approval/plugin-approval.service.js';
import { mcpNoStore } from '../../../../../../src/modules/agent/mcp/management/mcp-management-http.js';
import { PluginGuard } from '../../../../../../src/modules/agent/plugin/plugin-http.js';
import { JwtAuthGuard } from '../../../../../../src/modules/auth/jwt-auth.guard.js';
import type { AuthSessionLifecycle } from '../../../../../../src/modules/auth/auth-session-lifecycle.js';
import { approvalFixture } from '../../../../../mcp-approval.fixture.js';

const path = '/api/agent/mcp/v2/approvals';
const decision = {
  phase: 'invoke',
  callId: randomUUID(),
  approvalId: randomUUID(),
  decision: 'deny',
};
const list = vi.fn(async () => ({ protocolVersion: 2, list: [] }));
const decide = vi.fn(async () => null);
const { jwt, login, approvals } = approvalFixture();
const access = jwt.sign({ sub: String(login.userId), sid: login.sessionId });
let app: INestApplication;

beforeAll(async () => {
  const sessions = {
    current: async () => login,
  } as unknown as AuthSessionLifecycle;
  const mod = await Test.createTestingModule({
    controllers: [McpApprovalV2Controller],
    providers: [
      { provide: PluginApprovalService, useValue: { list, decide } },
      { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
      {
        provide: APP_INTERCEPTOR,
        useClass: StandardSchemaSerializerInterceptor,
      },
    ],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(new JwtAuthGuard(jwt))
    .overrideGuard(PluginGuard)
    .useValue(new PluginGuard(sessions, jwt))
    .compile();
  app = mod.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.use(assignRequestId);
  app.use('/api/agent/mcp', mcpNoStore);
  app.enableCsrfProtection();
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(new RequestValidationPipe());
  await app.listen(0, '127.0.0.1');
});
beforeEach(() => {
  list.mockClear();
  decide.mockClear();
});
afterAll(async () => {
  approvals.onModuleDestroy();
  await app.close();
});

async function request(
  body?: object,
  headers: Record<string, string> = {},
  suffix = '',
) {
  const response = await fetch(
    (await app.getUrl()) + path + (body ? '/decision' : '') + suffix,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + access,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
  const result = (await response.json()) as {
    requestId: string;
    data: unknown;
  };
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toBe(result.requestId);
  expect(JSON.stringify(result)).not.toContain('private-payload');
  return { status: response.status, data: result.data };
}

it('uses the signed identity and passes only a four-field decision', async () => {
  expect(await request()).toEqual({
    status: 200,
    data: { protocolVersion: 2, list: [] },
  });
  expect(await request(decision)).toEqual({ status: 200, data: null });
  expect(list).toHaveBeenCalledWith(expect.objectContaining(login));
  expect(decide).toHaveBeenCalledWith(expect.objectContaining(login), decision);
});

it('rejects aliases, cross-origin callers, unknown proofs, encoding and oversized bodies before consumption', async () => {
  expect(
    (await request(undefined, { authorization: 'Bearer bad' })).status,
  ).toBe(401);
  expect((await request(undefined, {}, '?q=1')).status).toBe(400);
  expect((await request(decision, {}, '/')).status).toBe(400);
  expect(
    (await request(decision, { origin: 'https://other.example.org' })).status,
  ).toBe(403);
  expect(
    (await request(undefined, { 'sec-fetch-site': 'same-site' })).status,
  ).toBe(403);
  expect(
    (await request(decision, { 'content-encoding': 'identity' })).status,
  ).toBe(400);
  for (const field of [
    'sessionId',
    'source',
    'output',
    'arguments',
    'modelId',
    'ticket',
  ]) {
    expect(
      (await request({ ...decision, [field]: 'private-payload' })).status,
    ).toBe(400);
  }
  expect(
    (await request({ ...decision, output: 'x'.repeat(102401) })).status,
  ).toBe(413);
  expect(list).not.toHaveBeenCalled();
  expect(decide).not.toHaveBeenCalled();
});

it('documents exactly the versioned operations without internal authorization fields', () => {
  const spec = SwaggerModule.createDocument(app, new DocumentBuilder().build());
  expect(Object.keys(spec.paths).sort()).toEqual([path, path + '/decision']);
  expect(spec.paths[path].get?.operationId).toBe('listMcpApprovalsV2');
  expect(spec.paths[path + '/decision'].post?.operationId).toBe(
    'decideMcpApprovalV2',
  );
  expect(spec.paths[path + '/decision'].post?.requestBody).toBeDefined();
  expect(JSON.stringify(spec.paths)).not.toContain('bindingKey');
});

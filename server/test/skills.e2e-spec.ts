import { randomBytes } from 'node:crypto';
import { request as sendRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import {
  createSkillSchema,
  ErrorCode,
  errorResponseSchema,
  skillListSchema,
  skillParamsSchema,
  skillQuerySchema,
  skillSchema,
  skillSummarySchema,
  skillToolListSchema,
  sendMessageSchema,
  successResponseSchema,
  updateSkillSchema,
  type Skill,
  type SkillSummary,
} from '@best/contracts';
import {
  Injectable,
  ServiceUnavailableException,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  StandardSchemaSerializerInterceptor,
} from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import { AppModule } from '../src/app.module.js';
import { errorDefinitions } from '../src/common/constants/error-code.js';
import { BusinessException } from '../src/common/exceptions/business.exception.js';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter.js';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor.js';
import { RequestValidationPipe } from '../src/common/pipes/request-validation.pipe.js';
import { assignRequestId } from '../src/common/request-id.js';
import { configureHttp } from '../src/configure-http.js';
import { CloudJobStore } from '../src/modules/agent/chat/cloud-job-store.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { AgentModule } from '../src/modules/agent/agent.module.js';
import { ChatService } from '../src/modules/agent/chat/chat.service.js';
import { ConversationController } from '../src/modules/agent/conversation/conversation.controller.js';
import { ZevService } from '../src/modules/agent/decision/zev.service.js';
import { AGENT_TOOLS } from '../src/modules/agent/runtime/deep-agent.service.js';
import { SkillController } from '../src/modules/agent/skill/skill.controller.js';
import { SkillService } from '../src/modules/agent/skill/skill.service.js';
import { S3SkillStorageProvider } from '../src/modules/agent/skill/storage/s3-skill-storage.provider.js';
import { SkillStorageProvider } from '../src/modules/agent/skill/storage/skill-storage.provider.js';
import { ReadToolRegistry } from '../src/modules/agent/tool/read-gateway.js';
import { AuthModule } from '../src/modules/auth/auth.module.js';

const tools = '/api/agent/skill-tools';
const registry = { list: vi.fn<ReadToolRegistry['list']>() };
const base = '/api/agent/skills';
const sampleId = '11111111-1111-4111-8111-111111111111';
const missingId = '22222222-2222-4222-8222-222222222222';
const uuidPattern =
  /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;

const skill: Skill = {
  id: sampleId,
  name: '示例技能',
  slug: 'sample-skill',
  description: '简短描述',
  enabled: true,
  autoTrigger: false,
  version: 1,
  instructions: '\n  # 标题\n\t正文  \r\n',
};
const summary: SkillSummary = {
  id: skill.id,
  name: skill.name,
  slug: skill.slug,
  description: skill.description,
  enabled: skill.enabled,
  autoTrigger: skill.autoTrigger,
  version: skill.version,
};
const draft = {
  name: '  示例技能  ',
  slug: ' sample-skill ',
  description: '  简短描述  ',
  instructions: '\n  # 标题\n\t正文  \r\n',
  enabled: false,
  autoTrigger: true,
};
const minimalDraft = {
  name: ' 新技能 ',
  slug: ' new-skill ',
  instructions: '  保留前后空白  ',
};

const skillsStub = {
  listSkills: vi.fn<SkillService['listSkills']>(),
  getSkill: vi.fn<SkillService['getSkill']>(),
  createSkill: vi.fn<SkillService['createSkill']>(),
  updateSkill: vi.fn<SkillService['updateSkill']>(),
  deleteSkill: vi.fn<SkillService['deleteSkill']>(),
};

@Module({
  imports: [AuthModule],
  controllers: [SkillController],
  providers: [
    { provide: SkillService, useValue: skillsStub },
    { provide: ReadToolRegistry, useValue: registry },
    { provide: APP_PIPE, useClass: RequestValidationPipe },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: StandardSchemaSerializerInterceptor },
  ],
})
class SkillsHttpModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(assignRequestId).forRoutes('{*path}');
  }
}

type HttpResponse = {
  status: number;
  headers: Record<string, string | undefined>;
  body: any;
  text: string;
};

describe('Personal skills HTTP (HTTP, stubbed SkillService)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('ZLEAP_API_KEY', '');
    const module = await Test.createTestingModule({
      imports: [SkillsHttpModule],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    app = module.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    registry.list.mockResolvedValue({ list: [] });
    skillsStub.listSkills.mockResolvedValue({
      list: [summary],
      nextCursor: null,
    });
    skillsStub.getSkill.mockResolvedValue(skill);
    skillsStub.createSkill.mockResolvedValue(skill);
    skillsStub.updateSkill.mockResolvedValue({ ...skill, version: 2 });
    skillsStub.deleteSkill.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  function http() {
    return request(app.getHttpServer());
  }

  function auth(sub = '42') {
    return { Authorization: 'Bearer ' + app.get(JwtService).sign({ sub }) };
  }

  function assertEnvelope(response: HttpResponse, status = 200) {
    expect(response.status).toBe(status);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['x-request-id']).toMatch(uuidPattern);
    expect(response.body.requestId).toBe(response.headers['x-request-id']);
    if (status === 200) {
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body.code).toBe(0);
      expect(response.body.message).toBe('success');
    } else {
      expect(response.body.data).toBeNull();
    }
  }

  function expectError(
    response: HttpResponse,
    status: number,
    code: ErrorCode,
  ) {
    assertEnvelope(response, status);
    expect(errorResponseSchema.parse(response.body)).toMatchObject({
      code,
      message: errorDefinitions[code].message,
      data: null,
      requestId: response.headers['x-request-id'],
    });
  }

  function expectFieldErrors(response: HttpResponse, field?: string) {
    expect(Array.isArray(response.body.errors)).toBe(true);
    expect(response.body.errors.length).toBeGreaterThan(0);
    for (const error of response.body.errors) {
      expect(error).toEqual({
        field: expect.any(String),
        message: '字段值无效',
      });
    }
    if (field !== undefined) {
      expect(response.body.errors).toContainEqual({
        field,
        message: '字段值无效',
      });
    }
  }

  it('requires a valid JWT and a positive int32 user ID on every operation', async () => {
    const operations = [
      (headers: Record<string, string>) => http().get(tools).set(headers),
      (headers: Record<string, string>) => http().get(base).set(headers),
      (headers: Record<string, string>) =>
        http()
          .get(base + '/' + sampleId)
          .set(headers),
      (headers: Record<string, string>) =>
        http().post(base).set(headers).send(minimalDraft),
      (headers: Record<string, string>) =>
        http()
          .patch(base + '/' + sampleId)
          .set(headers)
          .send({ expectedVersion: 1, enabled: true }),
      (headers: Record<string, string>) =>
        http()
          .delete(base + '/' + sampleId + '?expectedVersion=1')
          .set(headers),
    ];
    for (const call of operations) {
      expectError(await call({}), 401, ErrorCode.UNAUTHORIZED);
      expectError(
        await call({ Authorization: 'Token invalid' }),
        401,
        ErrorCode.TOKEN_INVALID,
      );
      expectError(
        await call({ Authorization: 'Bearer invalid' }),
        401,
        ErrorCode.TOKEN_INVALID,
      );
      const expired =
        'Bearer ' +
        app.get(JwtService).sign({ sub: '42' }, { expiresIn: '-10s' });
      expectError(
        await call({ Authorization: expired }),
        401,
        ErrorCode.TOKEN_EXPIRED,
      );
      for (const sub of ['0', '2147483648', '99999999999']) {
        expectError(await call(auth(sub)), 401, ErrorCode.TOKEN_INVALID);
      }
    }
    expect(registry.list).not.toHaveBeenCalled();
    expect(skillsStub.listSkills).not.toHaveBeenCalled();
    expect(skillsStub.getSkill).not.toHaveBeenCalled();
    expect(skillsStub.createSkill).not.toHaveBeenCalled();
    expect(skillsStub.updateSkill).not.toHaveBeenCalled();
    expect(skillsStub.deleteSkill).not.toHaveBeenCalled();

    for (const call of operations) {
      assertEnvelope(await call(auth('7')));
    }
    expect(registry.list).toHaveBeenCalledExactlyOnceWith(
      7,
      expect.any(AbortSignal),
    );
    expect(skillsStub.listSkills).toHaveBeenCalledExactlyOnceWith(7, {
      limit: 20,
    });
    expect(skillsStub.getSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      expect.any(AbortSignal),
    );
    expect(skillsStub.createSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      {
        name: '新技能',
        slug: 'new-skill',
        description: '',
        instructions: '  保留前后空白  ',
        enabled: true,
        autoTrigger: false,
      },
      expect.any(AbortSignal),
    );
    expect(skillsStub.updateSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      { expectedVersion: 1, enabled: true },
      expect.any(AbortSignal),
    );
    expect(skillsStub.deleteSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      1,
    );
  });

  it('returns only the authenticated read catalog and rejects leaked provider fields', async () => {
    const entry = {
      id: 'example.read@1',
      name: '示例',
      description: '读取示例文本',
      status: 'forbidden',
      effect: 'read',
    } as const;
    registry.list.mockResolvedValueOnce({ list: [entry] });
    const response = await http().get(tools).set(auth('8'));
    assertEnvelope(response);
    expect(response.body.data).toEqual({ list: [entry] });
    expect(registry.list).toHaveBeenCalledExactlyOnceWith(
      8,
      expect.any(AbortSignal),
    );
    expectError(
      await http()
        .get(tools + '?userId=8')
        .set(auth()),
      400,
      ErrorCode.INVALID_PARAMS,
    );
    expect(registry.list).toHaveBeenCalledOnce();
    const internal = { ...entry, grant: 'private-material' };
    registry.list.mockResolvedValueOnce({ list: [internal] });
    const failure = await http().get(tools).set(auth());
    expectError(failure, 500, ErrorCode.INTERNAL_ERROR);
    expect(failure.text).not.toContain('private-material');
    await http().post(tools).set(auth()).send({}).expect(404);
  });

  it('passes cancellation to a pending operation after the JSON body has been read', async () => {
    const client = sendRequest((await app.getUrl()) + base, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      agent: false,
    });
    let notify!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      notify = resolve;
    });
    skillsStub.createSkill.mockImplementationOnce(
      async (_id, _input, signal) => {
        if (!signal || signal.aborted)
          throw new Error('Expected a live signal');
        signal.addEventListener('abort', notify, { once: true });
        client.destroy();
        await disconnected;
        throw new ServiceUnavailableException();
      },
    );
    const closed = new Promise<void>((resolve, reject) => {
      client.once('error', (error: NodeJS.ErrnoException) =>
        error.code === 'ECONNRESET' ? resolve() : reject(error),
      );
      client.once('response', () =>
        reject(new Error('Client did not disconnect')),
      );
    });
    client.end(JSON.stringify(minimalDraft));
    await Promise.all([closed, disconnected]);
    expect(skillsStub.createSkill.mock.calls[0]?.[2]?.aborted).toBe(true);
  });

  it('accepts full Chinese and escaped packages and preserves optional fields on partial writes', async () => {
    const ids = Array.from(
      { length: 16 },
      (_, i) => 'a.' + ('b' + i).padEnd(92, 'b') + '@1',
    );
    const input = {
      name: '名'.repeat(80),
      slug: 's'.repeat(64),
      description: '文'.repeat(500),
      instructions: '中'.repeat(50_000),
      enabled: true,
      autoTrigger: false,
      requires: ids.slice(0, 8),
      optional: ids.slice(8),
      sourceVersion: 'v'.repeat(64),
      references: Array.from({ length: 8 }, (_, i) => ({
        path: 'references/' + String(i).padEnd(81, 'a') + '.txt',
        content: 'x'.repeat(3000),
      })),
    };
    skillsStub.createSkill.mockResolvedValueOnce({ ...summary, ...input });
    const created = await http().post(base).set(auth()).send(input);
    assertEnvelope(created);
    expect(created.body.data).toEqual({ ...summary, ...input });
    expect(skillsStub.createSkill).toHaveBeenCalledWith(
      42,
      input,
      expect.any(AbortSignal),
    );

    // Encode every key and string value in this fixture as Unicode escapes.
    const patch = { expectedVersion: 1, ...input };
    const escaped = JSON.stringify(patch).replace(
      /"([^"]*)"/g,
      (_, value: string) =>
        '"' +
        value.replace(
          /./g,
          (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
        ) +
        '"',
    );
    expect(Buffer.byteLength(escaped)).toBeGreaterThan(450 * 1024);
    assertEnvelope(
      await http()
        .patch(base + '/' + sampleId)
        .set(auth())
        .type('json')
        .send(escaped),
    );
    expect(skillsStub.updateSkill).toHaveBeenCalledWith(
      42,
      sampleId,
      patch,
      expect.any(AbortSignal),
    );

    const clear = { expectedVersion: 2, references: [] };
    assertEnvelope(
      await http()
        .patch(base + '/' + sampleId)
        .set(auth())
        .send(clear),
    );
    expect(skillsStub.updateSkill).toHaveBeenLastCalledWith(
      42,
      sampleId,
      clear,
      expect.any(AbortSignal),
    );
    expectError(
      await http()
        .post(base)
        .set(auth())
        .send({ ...input, instructions: input.instructions + '中' }),
      400,
      ErrorCode.INVALID_PARAMS,
    );
    expect(skillsStub.createSkill).toHaveBeenCalledOnce();
  });

  it('limits JSON by method and path and preserves CSRF, JWT and field checks', async () => {
    const json = JSON.stringify({
      name: 'x',
      slug: 'x',
      instructions: 'private-text',
    });
    const limit = 480 * 1024;
    const item = base + '/' + sampleId;
    const large = json.padEnd(limit);
    assertEnvelope(
      await http().post(base).set(auth()).type('json').send(large),
    );
    expectError(
      await http().post(base).type('json').send(large),
      401,
      ErrorCode.UNAUTHORIZED,
    );
    expectError(
      await http()
        .patch(item)
        .set(auth())
        .set('Sec-Fetch-Site', 'cross-site')
        .type('json')
        .send(large),
      403,
      ErrorCode.FORBIDDEN,
    );
    for (const call of [http().post(base), http().patch(item)]) {
      const response = await call
        .set(auth())
        .type('json')
        .send(large + ' ');
      expectError(response, 413, ErrorCode.INVALID_PARAMS);
      expect(response.text).not.toContain('private-text');
    }
    const compressed = await fetch((await app.getUrl()) + base, {
      method: 'POST',
      headers: {
        ...auth(),
        'Content-Encoding': 'gzip',
        'Content-Type': 'application/json',
        Connection: 'close',
      },
      body: gzipSync(large + ' '),
    });
    expect(compressed.status).toBe(413);
    expect(await compressed.json()).toMatchObject({
      code: ErrorCode.INVALID_PARAMS,
      data: null,
    });

    const normal = json.padEnd(100 * 1024);
    await http().post(tools).set(auth()).type('json').send(normal).expect(404);
    for (const call of [
      http().post(tools),
      http().post(item),
      http().patch(base),
      http().patch(item + '/extra'),
      http().delete(item),
      http().post('/api/auth/login'),
    ]) {
      expectError(
        await call
          .set(auth())
          .type('json')
          .send(normal + ' '),
        413,
        ErrorCode.INVALID_PARAMS,
      );
    }
    expectError(
      await http()
        .post(base)
        .set(auth())
        .type('form')
        .send('x=' + 'x'.repeat(102400)),
      413,
      ErrorCode.INVALID_PARAMS,
    );
    expect(skillsStub.createSkill).toHaveBeenCalledOnce();
    expect(skillsStub.updateSkill).not.toHaveBeenCalled();
  });

  it('distinguishes sanitized storage failures from conflicts and validation errors', async () => {
    const unavailable = new ServiceUnavailableException('internal-bucket');
    skillsStub.createSkill.mockRejectedValueOnce(unavailable);
    skillsStub.getSkill.mockRejectedValueOnce(unavailable);
    skillsStub.updateSkill.mockRejectedValueOnce(unavailable);
    const item = base + '/' + sampleId;
    for (const call of [
      http().post(base).send(minimalDraft),
      http().get(item),
      http().patch(item).send({ expectedVersion: 1, optional: [] }),
    ]) {
      const failure = await call.set(auth());
      expectError(failure, 503, ErrorCode.INTERNAL_ERROR);
      expect(failure.text).not.toContain('internal-bucket');
    }
    skillsStub.getSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.CONFLICT),
    );
    expectError(await http().get(item).set(auth()), 409, ErrorCode.CONFLICT);
  });

  it('lists with normalized query, stable envelope and serialized summaries', async () => {
    const next = 'cursor-next';
    skillsStub.listSkills.mockResolvedValueOnce({
      list: [summary],
      nextCursor: next,
    });
    const response = await http()
      .get(
        base +
          '?' +
          new URLSearchParams({
            search: '  Mixed %_ 名称  ',
            enabled: 'true',
            limit: '5',
            cursor: 'cursor-prev',
          }).toString(),
      )
      .set(auth('7'));
    assertEnvelope(response);
    const data = successResponseSchema(skillListSchema).parse(
      response.body,
    ).data;
    expect(data).toEqual({ list: [summary], nextCursor: next });
    expect(response.body).toEqual({
      code: 0,
      message: 'success',
      data: { list: [summary], nextCursor: next },
      requestId: response.headers['x-request-id'],
    });
    expect(Object.hasOwn(data.list[0]!, 'instructions')).toBe(false);
    expect(skillsStub.listSkills).toHaveBeenCalledExactlyOnceWith(7, {
      search: 'Mixed %_ 名称',
      enabled: true,
      cursor: 'cursor-prev',
      limit: 5,
    });

    const defaults = await http().get(base).set(auth());
    assertEnvelope(defaults);
    expect(skillsStub.listSkills).toHaveBeenLastCalledWith(42, { limit: 20 });

    const disabled = await http()
      .get(base + '?search=%20%20&enabled=false')
      .set(auth());
    assertEnvelope(disabled);
    expect(skillsStub.listSkills).toHaveBeenLastCalledWith(42, {
      search: '',
      enabled: false,
      limit: 20,
    });

    skillsStub.listSkills.mockResolvedValueOnce({ list: [], nextCursor: null });
    const empty = await http().get(base).set(auth());
    assertEnvelope(empty);
    expect(empty.body.data).toEqual({ list: [], nextCursor: null });
  });

  it('rejects invalid list queries and text before calling the service', async () => {
    const badQueries = [
      'enabled=yes',
      'enabled=1',
      'enabled=TRUE',
      'limit=0',
      'limit=101',
      'limit=1.5',
      'limit=abc',
      'limit=',
      'cursor=',
      'search=' + 'a'.repeat(201),
      'extra=1',
      'userId=42',
      'search=a%00b',
    ];
    for (const query of badQueries) {
      const response = await http()
        .get(base + '?' + query)
        .set(auth());
      expectError(response, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(response);
    }
    expectFieldErrors(
      await http()
        .get(base + '?search=a%00b')
        .set(auth()),
      'search',
    );
    expectFieldErrors(
      await http()
        .get(base + '?limit=101')
        .set(auth()),
      'limit',
    );
    expectFieldErrors(
      await http()
        .get(base + '?search=' + 'a'.repeat(201))
        .set(auth()),
      'search',
    );
    expect(skillsStub.listSkills).not.toHaveBeenCalled();

    skillsStub.listSkills.mockRejectedValueOnce(
      new BusinessException(ErrorCode.INVALID_PARAMS),
    );
    const badCursor = await http()
      .get(base + '?cursor=tampered-secret-cursor')
      .set(auth());
    expectError(badCursor, 400, ErrorCode.INVALID_PARAMS);
    expect(badCursor.text).not.toContain('tampered-secret-cursor');
  });

  it('creates with normalization, defaults, raw instructions and old-web payloads', async () => {
    const response = await http().post(base).set(auth('7')).send(draft);
    assertEnvelope(response);
    const created = successResponseSchema(skillSchema).parse(
      response.body,
    ).data;
    expect(created).toEqual(skill);
    expect(skillsStub.createSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      {
        name: '示例技能',
        slug: 'sample-skill',
        description: '简短描述',
        instructions: '\n  # 标题\n\t正文  \r\n',
        enabled: false,
        autoTrigger: true,
      },
      expect.any(AbortSignal),
    );

    await http().post(base).set(auth()).send(minimalDraft).expect(200);
    expect(skillsStub.createSkill).toHaveBeenLastCalledWith(
      42,
      {
        name: '新技能',
        slug: 'new-skill',
        description: '',
        instructions: '  保留前后空白  ',
        enabled: true,
        autoTrigger: false,
      },
      expect.any(AbortSignal),
    );

    await http()
      .post(base)
      .set(auth())
      .send({
        name: '旧端技能',
        slug: 'legacy-skill',
        description: '',
        instructions: '旧端正文',
        enabled: true,
      })
      .expect(200);
    expect(skillsStub.createSkill).toHaveBeenLastCalledWith(
      42,
      {
        name: '旧端技能',
        slug: 'legacy-skill',
        description: '',
        instructions: '旧端正文',
        enabled: true,
        autoTrigger: false,
      },
      expect.any(AbortSignal),
    );

    const emojiName = '😀'.repeat(40);
    const emojiInstructions = '\n  😀 Markdown\r\n\t- 保留  \n';
    await http()
      .post(base)
      .set(auth())
      .send({
        name: emojiName,
        slug: 'emoji-skill',
        description: '😀'.repeat(250),
        instructions: emojiInstructions,
      })
      .expect(200);
    expect(skillsStub.createSkill).toHaveBeenLastCalledWith(
      42,
      {
        name: emojiName,
        slug: 'emoji-skill',
        description: '😀'.repeat(250),
        instructions: emojiInstructions,
        enabled: true,
        autoTrigger: false,
      },
      expect.any(AbortSignal),
    );
  });

  it('rejects invalid create payloads, unknown keys, malformed JSON and invalid text', async () => {
    const invalidBodies = [
      { slug: 's', instructions: 'x' },
      { name: 'n', instructions: 'x' },
      { name: 'n', slug: 's' },
      { name: 'n', slug: 's', instructions: '   ' },
      { name: 'a'.repeat(81), slug: 's', instructions: 'x' },
      { name: '😀'.repeat(41), slug: 's', instructions: 'x' },
      { name: 'n', slug: 'Bad', instructions: 'x' },
      { name: 'n', slug: 'a--b', instructions: 'x' },
      { name: 'n', slug: '-a', instructions: 'x' },
      { name: 'n', slug: 'a-', instructions: 'x' },
      { name: 'n', slug: 's', description: 'a'.repeat(501), instructions: 'x' },
      { name: 'n', slug: 's', description: null, instructions: 'x' },
      { name: 'n', slug: 's', instructions: 'a'.repeat(50001) },
      { name: 'n', slug: 's', instructions: 'x', enabled: 'true' },
      { name: 'n', slug: 's', instructions: 'x', autoTrigger: 1 },
      { name: 'n', slug: 's', instructions: 'x', id: sampleId },
      { name: 'n', slug: 's', instructions: 'x', version: 2 },
      { name: 'n', slug: 's', instructions: 'x', userId: 1 },
      { name: 'n', slug: 's', instructions: 'x', clientSkillId: sampleId },
      { name: 'n', slug: 's', instructions: 'x', createdAt: 'now' },
      { name: 'n', slug: 's', instructions: 'x', updatedAt: 'now' },
      { name: 'n', slug: 's', instructions: 'x', apiKey: 'sensitive-value' },
    ];
    for (const body of invalidBodies) {
      const response = await http().post(base).set(auth()).send(body);
      expectError(response, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(response);
      expect(response.text).not.toContain('sensitive-value');
    }
    const malformed = await http()
      .post(base)
      .set(auth())
      .set('Content-Type', 'application/json')
      .send('{"name":');
    expectError(malformed, 400, ErrorCode.INVALID_PARAMS);
    expect(malformed.text).not.toContain('Unexpected');

    const invalidText = [
      ['name', { ...minimalDraft, name: 'a\u0000b' }],
      ['description', { ...minimalDraft, description: 'a\u0000b' }],
      ['instructions', { ...minimalDraft, instructions: 'a\u0000b' }],
      ['name', { ...minimalDraft, name: 'a\ud800b' }],
      ['description', { ...minimalDraft, description: 'a\udfffb' }],
      ['instructions', { ...minimalDraft, instructions: 'a\udc00b' }],
    ] as const;
    for (const [field, body] of invalidText) {
      const response = await http().post(base).set(auth()).send(body);
      expectError(response, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(response, field);
    }
    expect(skillsStub.createSkill).not.toHaveBeenCalled();

    skillsStub.createSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.CONFLICT),
    );
    const conflict = await http().post(base).set(auth()).send(minimalDraft);
    expectError(conflict, 409, ErrorCode.CONFLICT);

    skillsStub.createSkill.mockRejectedValueOnce(
      new Error('insert failed: postgres://secret@host password'),
    );
    const failure = await http().post(base).set(auth()).send(minimalDraft);
    expectError(failure, 500, ErrorCode.INTERNAL_ERROR);
    expect(failure.text).not.toContain('insert failed');
    expect(failure.text).not.toContain('secret');
  });

  it('reads one owned skill and sanitizes lookup and unexpected errors', async () => {
    const response = await http()
      .get(base + '/' + sampleId)
      .set(auth('7'));
    assertEnvelope(response);
    expect(
      successResponseSchema(skillSchema).parse(response.body).data,
    ).toEqual(skill);
    expect(skillsStub.getSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      expect.any(AbortSignal),
    );

    for (const invalid of [
      'not-a-uuid',
      '11111111-1111-1111-1111-111111111111',
    ]) {
      const bad = await http()
        .get(base + '/' + invalid)
        .set(auth());
      expectError(bad, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(bad);
    }
    expect(skillsStub.getSkill).toHaveBeenCalledOnce();

    skillsStub.getSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.NOT_FOUND),
    );
    expectError(
      await http()
        .get(base + '/' + missingId)
        .set(auth()),
      404,
      ErrorCode.NOT_FOUND,
    );

    skillsStub.getSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.INVALID_PARAMS),
    );
    expectError(
      await http()
        .get(base + '/' + missingId)
        .set(auth()),
      400,
      ErrorCode.INVALID_PARAMS,
    );

    skillsStub.getSkill.mockRejectedValueOnce(
      new Error('select "instructions" leaked body'),
    );
    const failure = await http()
      .get(base + '/' + missingId)
      .set(auth());
    expectError(failure, 500, ErrorCode.INTERNAL_ERROR);
    expect(failure.text).not.toContain('leaked body');
    expect(failure.text).not.toContain('instructions');
  });

  it('updates with expectedVersion, independent toggles and sanitized conflicts', async () => {
    const response = await http()
      .patch(base + '/' + sampleId)
      .set(auth('7'))
      .send({ expectedVersion: 1, enabled: true });
    assertEnvelope(response);
    expect(
      successResponseSchema(skillSchema).parse(response.body).data,
    ).toEqual({
      ...skill,
      version: 2,
    });
    expect(skillsStub.updateSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      { expectedVersion: 1, enabled: true },
      expect.any(AbortSignal),
    );

    await http()
      .patch(base + '/' + sampleId)
      .set(auth())
      .send({ expectedVersion: 2, autoTrigger: false, description: '' })
      .expect(200);
    expect(skillsStub.updateSkill).toHaveBeenLastCalledWith(
      42,
      sampleId,
      {
        expectedVersion: 2,
        autoTrigger: false,
        description: '',
      },
      expect.any(AbortSignal),
    );

    await http()
      .patch(base + '/' + sampleId)
      .set(auth())
      .send({
        expectedVersion: 2147483647,
        instructions: '  raw\n\tindent  ',
      })
      .expect(200);
    expect(skillsStub.updateSkill).toHaveBeenLastCalledWith(
      42,
      sampleId,
      {
        expectedVersion: 2147483647,
        instructions: '  raw\n\tindent  ',
      },
      expect.any(AbortSignal),
    );

    const invalidBodies: Array<[Record<string, unknown>, string?]> = [
      [{ expectedVersion: 1 }, undefined],
      [{ name: 'n', slug: 's', instructions: 'x' }, undefined],
      [{ expectedVersion: 0, enabled: true }, undefined],
      [{ expectedVersion: -1, enabled: true }, undefined],
      [{ expectedVersion: 1.5, enabled: true }, undefined],
      [{ expectedVersion: '1', enabled: true }, undefined],
      [{ expectedVersion: 2147483648, enabled: true }, undefined],
      [{ expectedVersion: 1, description: null }, undefined],
      [{ expectedVersion: 1, instructions: '   ' }, 'instructions'],
      [{ expectedVersion: 1, slug: 'Bad' }, 'slug'],
      [{ expectedVersion: 1, enabled: true, userId: 1 }, undefined],
      [{ expectedVersion: 1, enabled: true, version: 9 }, undefined],
      [{ expectedVersion: 1, enabled: true, id: sampleId }, undefined],
      [{ expectedVersion: 1, name: 'a\u0000b' }, 'name'],
      [{ expectedVersion: 1, description: 'a\ud800b' }, 'description'],
      [{ expectedVersion: 1, instructions: 'a\udc00b' }, 'instructions'],
    ];
    skillsStub.updateSkill.mockClear();
    for (const [body, field] of invalidBodies) {
      const bad = await http()
        .patch(base + '/' + sampleId)
        .set(auth())
        .send(body);
      expectError(bad, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(bad, field);
    }
    expect(skillsStub.updateSkill).not.toHaveBeenCalled();

    skillsStub.updateSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.NOT_FOUND),
    );
    expectError(
      await http()
        .patch(base + '/' + missingId)
        .set(auth())
        .send({ expectedVersion: 1, enabled: true }),
      404,
      ErrorCode.NOT_FOUND,
    );
    skillsStub.updateSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.CONFLICT),
    );
    expectError(
      await http()
        .patch(base + '/' + sampleId)
        .set(auth())
        .send({ expectedVersion: 1, enabled: true }),
      409,
      ErrorCode.CONFLICT,
    );
    skillsStub.updateSkill.mockRejectedValueOnce(
      new Error('duplicate key value violates unique constraint secret'),
    );
    const failure = await http()
      .patch(base + '/' + sampleId)
      .set(auth())
      .send({ expectedVersion: 1, enabled: true });
    expectError(failure, 500, ErrorCode.INTERNAL_ERROR);
    expect(failure.text).not.toContain('duplicate key');
  });

  it('deletes with expectedVersion in the query and returns null data', async () => {
    const response = await http()
      .delete(base + '/' + sampleId + '?expectedVersion=3')
      .set(auth('7'));
    assertEnvelope(response);
    expect(response.body).toEqual({
      code: 0,
      message: 'success',
      data: null,
      requestId: response.headers['x-request-id'],
    });
    expect(
      successResponseSchema(z.null()).parse(response.body).data,
    ).toBeNull();
    expect(skillsStub.deleteSkill).toHaveBeenCalledExactlyOnceWith(
      7,
      sampleId,
      3,
    );

    skillsStub.deleteSkill.mockClear();
    for (const bad of [
      '',
      '?expectedVersion=',
      '?expectedVersion=0',
      '?expectedVersion=-1',
      '?expectedVersion=1.5',
      '?expectedVersion=abc',
      '?expectedVersion=2147483648',
      '?expectedVersion=1&extra=1',
      '?expectedVersion=1&expectedVersion=2',
    ]) {
      const response = await http()
        .delete(base + '/' + sampleId + bad)
        .set(auth());
      expectError(response, 400, ErrorCode.INVALID_PARAMS);
      expectFieldErrors(response);
    }
    const bodyOnly = await http()
      .delete(base + '/' + sampleId)
      .set(auth())
      .send({ expectedVersion: 1 });
    expectError(bodyOnly, 400, ErrorCode.INVALID_PARAMS);
    expect(skillsStub.deleteSkill).not.toHaveBeenCalled();

    skillsStub.deleteSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.NOT_FOUND),
    );
    const notFound = await http()
      .delete(base + '/' + missingId + '?expectedVersion=1')
      .set(auth());
    expectError(notFound, 404, ErrorCode.NOT_FOUND);

    skillsStub.deleteSkill.mockRejectedValueOnce(
      new BusinessException(ErrorCode.CONFLICT),
    );
    expectError(
      await http()
        .delete(base + '/' + sampleId + '?expectedVersion=1')
        .set(auth()),
      409,
      ErrorCode.CONFLICT,
    );

    skillsStub.deleteSkill.mockRejectedValueOnce(
      new Error('row lock timeout on personal_skills secret'),
    );
    const failure = await http()
      .delete(base + '/' + sampleId + '?expectedVersion=1')
      .set(auth());
    expectError(failure, 500, ErrorCode.INTERNAL_ERROR);
    expect(failure.text).not.toContain('lock timeout');
    expect(failure.text).not.toContain('personal_skills');
  });

  it('documents all five operations, parameters, bodies and response schemas in Swagger', () => {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    const { paths } = document as {
      paths: Record<string, Record<string, any>>;
    };
    expect(Object.keys(paths[base]!).sort()).toEqual(['get', 'post']);
    expect(Object.keys(paths[base + '/{id}']!).sort()).toEqual([
      'delete',
      'get',
      'patch',
    ]);
    const operations = {
      tools: paths[tools]!.get!,
      list: paths[base]!.get!,
      create: paths[base]!.post!,
      get: paths[base + '/{id}']!.get!,
      update: paths[base + '/{id}']!.patch!,
      remove: paths[base + '/{id}']!.delete!,
    };
    expect(Object.keys(paths[tools]!)).toEqual(['get']);
    expect(operations.tools.operationId).toBe('listSkillTools');
    expect(operations.tools.parameters ?? []).toEqual([]);
    expect(operations.tools.requestBody).toBeUndefined();
    expect(operations.list.operationId).toBe('listSkills');
    expect(operations.create.operationId).toBe('createSkill');
    expect(operations.get.operationId).toBe('getSkill');
    expect(operations.update.operationId).toBe('updateSkill');
    expect(operations.remove.operationId).toBe('deleteSkill');
    for (const operation of Object.values(operations)) {
      expect(operation.security).toEqual([{ bearer: [] }]);
      expect(operation.tags).toContain('agent');
      for (const code of ['200', '400', '401', '500']) {
        expect(operation.responses).toHaveProperty(code);
      }
    }
    for (const operation of [
      operations.get,
      operations.create,
      operations.update,
    ]) {
      expect(operation.responses).toHaveProperty('503');
      expect(operation.responses).toHaveProperty('409');
    }
    for (const operation of [operations.create, operations.update]) {
      expect(operation.responses).toHaveProperty('403');
      expect(operation.responses).toHaveProperty('413');
    }
    expect(operations.list.responses).not.toHaveProperty('404');
    expect(operations.list.responses).not.toHaveProperty('409');
    expect(operations.create.responses).toHaveProperty('409');
    expect(operations.create.responses).not.toHaveProperty('404');
    for (const key of ['get', 'update', 'remove'] as const) {
      expect(operations[key].responses).toHaveProperty('404');
    }
    expect(operations.update.responses).toHaveProperty('409');
    expect(operations.remove.responses).toHaveProperty('409');

    const listParams = Object.fromEntries(
      (operations.list.parameters ?? []).map((parameter: any) => [
        parameter.name,
        parameter,
      ]),
    );
    expect(Object.keys(listParams).sort()).toEqual([
      'cursor',
      'enabled',
      'limit',
      'search',
    ]);
    expect(listParams.enabled).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'boolean' },
    });
    expect(listParams.limit).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'integer', default: 20, minimum: 1, maximum: 100 },
    });
    expect(listParams.search).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'string', maxLength: 200 },
    });
    expect(listParams.cursor).toMatchObject({
      in: 'query',
      required: false,
      schema: { type: 'string', minLength: 1 },
    });

    for (const key of ['get', 'update', 'remove'] as const) {
      const params = operations[key].parameters ?? [];
      const idParam = params.find((parameter: any) => parameter.name === 'id');
      expect(idParam).toMatchObject({
        name: 'id',
        required: true,
        in: 'path',
      });
      expect(idParam.schema).toEqual(
        z.toJSONSchema(skillParamsSchema.shape.id, {
          target: 'openapi-3.0',
        }),
      );
    }
    expect(operations.remove.requestBody).toBeUndefined();
    expect(operations.list.requestBody).toBeUndefined();
    expect(operations.get.requestBody).toBeUndefined();
    const deleteParams = Object.fromEntries(
      (operations.remove.parameters ?? []).map((parameter: any) => [
        parameter.name,
        parameter,
      ]),
    );
    expect(Object.keys(deleteParams).sort()).toEqual(['expectedVersion', 'id']);
    expect(deleteParams.expectedVersion).toMatchObject({
      in: 'query',
      required: true,
      schema: { type: 'integer', minimum: 1, maximum: 2147483647 },
    });

    expect(
      operations.create.requestBody?.content['application/json']?.schema,
    ).toEqual(
      z.toJSONSchema(createSkillSchema, {
        target: 'openapi-3.0',
        io: 'input',
      }),
    );
    expect(
      operations.update.requestBody?.content['application/json']?.schema,
    ).toEqual(
      z.toJSONSchema(updateSkillSchema, {
        target: 'openapi-3.0',
        io: 'input',
      }),
    );
    const responseSchema = (data: z.ZodType) =>
      z.toJSONSchema(successResponseSchema(data), { target: 'openapi-3.0' });
    expect(
      operations.tools.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(skillToolListSchema));
    expect(
      operations.list.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(skillListSchema));
    expect(
      operations.get.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(skillSchema));
    expect(
      operations.create.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(skillSchema));
    expect(
      operations.update.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(skillSchema));
    expect(
      operations.remove.responses['200']?.content['application/json']?.schema,
    ).toEqual(responseSchema(z.null()));
    expect(Object.hasOwn(skillSummarySchema.shape, 'instructions')).toBe(false);
    expect(skillQuerySchema.parse({})).toEqual({ limit: 20 });
  });
});

@Injectable()
class SkillInjectionProbe {
  constructor(
    readonly skills: SkillService,
    readonly zev: ZevService,
  ) {}
}

describe('AgentModule personal skill wiring', () => {
  let module: TestingModule;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('ZLEAP_API_KEY', '');
    vi.stubEnv('SKILL_S3_ENDPOINT', '');
    module = await Test.createTestingModule({
      imports: [AgentModule],
      providers: [SkillInjectionProbe],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await module.close();
  });

  it('registers SkillService, ZevService and SkillController and exports both services', () => {
    expect(module.get(SkillStorageProvider)).toBeInstanceOf(
      S3SkillStorageProvider,
    );
    expect(module.get(ReadToolRegistry)).toBeInstanceOf(ReadToolRegistry);
    expect(module.get(AGENT_TOOLS)).toEqual([]);
    const probe = module.get(SkillInjectionProbe);
    expect(probe.skills).toBeInstanceOf(SkillService);
    expect(probe.zev).toBeInstanceOf(ZevService);
    const skills = module.select(AgentModule).get(SkillService);
    const zev = module.select(AgentModule).get(ZevService);
    expect(skills).toBe(probe.skills);
    expect(zev).toBe(probe.zev);
    expect(module.select(AgentModule).get(SkillController)).toBeInstanceOf(
      SkillController,
    );
    expect(module.select(AgentModule).get(ChatService)).toBeInstanceOf(
      ChatService,
    );
    expect(
      module.select(AgentModule).get(ConversationController),
    ).toBeInstanceOf(ConversationController);
  });

  it('serves an empty catalog and legacy reads without storage and fails new writes safely', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([
        { ...skill, packageMetadata: null, storageManifest: null },
      ])
      .mockResolvedValueOnce([{ taken: false }]);
    const fixture = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({ $queryRaw: query })
      .overrideProvider(CloudJobStore)
      .useValue({ claim: vi.fn(async () => undefined) })
      .compile();
    const app = fixture.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    configureHttp(app);
    try {
      await app.init();
      const http = request(app.getHttpServer());
      const token = 'Bearer ' + app.get(JwtService).sign({ sub: '42' });
      const catalog = await http
        .get(tools)
        .set('Authorization', token)
        .expect(200);
      expect(catalog.body.data).toEqual({ list: [] });
      expect(catalog.headers['cache-control']).toBe('no-store');
      expect(query).not.toHaveBeenCalled();
      const detail = await http
        .get(base + '/' + sampleId)
        .set('Authorization', token)
        .expect(200);
      expect(detail.body.data).toEqual(skill);
      const storage = app.get(SkillStorageProvider);
      const stage = vi.spyOn(storage, 'stage');
      const failure = await http
        .post(base)
        .set('Authorization', token)
        .send(minimalDraft)
        .expect(503);
      expect(stage).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 42, version: 1 }),
        expect.any(Array),
        expect.any(AbortSignal),
      );
      expect(failure.body).toEqual({
        code: ErrorCode.INTERNAL_ERROR,
        message: errorDefinitions[ErrorCode.INTERNAL_ERROR].message,
        data: null,
        requestId: expect.stringMatching(uuidPattern),
      });
      const current = {
        ...summary,
        instructions: null,
        packageMetadata: {},
        storageManifest: { attempt: 'internal-version' },
      };
      const read = vi.spyOn(storage, 'read');
      for (const call of [
        http.get(base + '/' + sampleId),
        http
          .patch(base + '/' + sampleId)
          .send({ expectedVersion: 1, enabled: false }),
      ]) {
        query.mockResolvedValueOnce([current]);
        const unavailable = await call.set('Authorization', token).expect(503);
        expect(unavailable.body.code).toBe(ErrorCode.INTERNAL_ERROR);
        expect(unavailable.text).not.toContain('internal-version');
      }
      expect(read).toHaveBeenCalledWith(
        { userId: 42, skillId: sampleId, version: 1 },
        current.storageManifest,
        'SKILL.md',
        expect.any(AbortSignal),
      );
      expect(stage).toHaveBeenCalledOnce();
      expect(query).toHaveBeenCalledTimes(4);
    } finally {
      await app.close();
    }
  });

  it('builds the offline Swagger document with skill routes and the send schema without a database', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    const app = module.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    configureHttp(app);
    try {
      await app.init();
      const { paths } = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().addBearerAuth().build(),
      ) as { paths: Record<string, Record<string, any>> };
      expect(paths[tools]?.get?.operationId).toBe('listSkillTools');
      expect(paths[base]?.get?.operationId).toBe('listSkills');
      expect(paths[base]?.post?.operationId).toBe('createSkill');
      const item = paths[base + '/{id}']!;
      expect(item.get?.operationId).toBe('getSkill');
      expect(item.patch?.operationId).toBe('updateSkill');
      expect(item.delete?.operationId).toBe('deleteSkill');
      expect(item.delete?.requestBody).toBeUndefined();
      const send = paths['/api/agent/conversations/{id}/messages']!.post!;
      const requestSchema = send.requestBody.content['application/json'].schema;
      expect(requestSchema).toEqual(
        z.toJSONSchema(sendMessageSchema, {
          target: 'openapi-3.0',
          io: 'input',
        }),
      );
      expect(requestSchema.oneOf).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});

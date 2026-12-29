import { ErrorCode, pageDataSchema } from '@best/contracts';
import {
  Body,
  ConflictException,
  Controller,
  type ExecutionContext,
  Get,
  HttpCode,
  HttpException,
  type INestApplication,
  Module,
  Post,
  SerializeOptions,
  Sse,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { concat, mergeMap, of, throwError, timer } from 'rxjs';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { z } from 'zod';
import { API_PREFIX, ApiModule } from '../src/api.module.js';
import { ResponseMessage } from '../src/common/decorators/response-message.decorator.js';
import { BusinessException } from '../src/common/exceptions/business.exception.js';
import { AdminModelModule } from '../src/modules/admin/model/admin-model.module.js';
import { AgentModule } from '../src/modules/agent/agent.module.js';
import { AuthModule } from '../src/modules/auth/auth.module.js';

const pageSchema = pageDataSchema(
  z.object({ code: z.number(), data: z.string() }),
);
const bodySchema = z.object({
  name: z.string().superRefine((value, context) => {
    context.addIssue({ code: 'custom', message: value });
  }),
});
const requestId = expect.stringMatching(
  /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/,
);

@Module({})
class EmptyModule {}

@Controller('responses')
class ResponseFixtureController {
  result(): unknown {
    return undefined;
  }

  @Get()
  value() {
    return this.result();
  }

  @Get('page')
  @ResponseMessage('查询成功')
  @SerializeOptions({ schema: pageSchema })
  page() {
    return {
      list: [{ code: 1, data: 'item', hidden: true }],
      total: 1,
      page: 1,
      pageSize: 10,
    };
  }

  @Get('restricted')
  @UseGuards({
    canActivate(context: ExecutionContext) {
      const response = context.switchToHttp().getResponse<Response>();
      if (!response.hasHeader('X-Request-Id')) throw new Error();
      return false;
    },
  })
  restricted() {
    return true;
  }

  @Post()
  create(@Body({ schema: bodySchema }) body: z.infer<typeof bodySchema>) {
    return body;
  }

  @Get('file')
  file() {
    return new StreamableFile(Buffer.from('sample'));
  }

  @Sse('events')
  events() {
    return of({ data: { tick: 1 } });
  }

  @Sse('event-error')
  eventError() {
    return concat(
      this.events(),
      timer(10).pipe(
        mergeMap(() => throwError(() => new HttpException('private', 500))),
      ),
    );
  }

  @Get('empty')
  @HttpCode(204)
  empty() {
    return { ignored: true };
  }
}

describe('HTTP response handling', () => {
  let app: INestApplication<App>;
  let controller: ResponseFixtureController;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [ApiModule],
      controllers: [ResponseFixtureController],
    })
      .overrideModule(AuthModule)
      .useModule(EmptyModule)
      .overrideModule(AgentModule)
      .useModule(EmptyModule)
      .overrideModule(AdminModelModule)
      .useModule(EmptyModule)
      .compile();
    controller = module.get(ResponseFixtureController);
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    await app.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serializes a page before wrapping it with the route message', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/responses/page')
      .expect(200);
    expect(response.body).toEqual({
      code: 0,
      message: '查询成功',
      data: {
        list: [{ code: 1, data: 'item' }],
        total: 1,
        page: 1,
        pageSize: 10,
      },
      requestId,
    });
  });

  it.each([undefined, null, false, 0, { code: 0, data: [] }])(
    'wraps %j as ordinary data, normalizing only missing values',
    async (value) => {
      vi.spyOn(controller, 'result').mockReturnValue(value);
      const response = await request(app.getHttpServer())
        .get('/api/responses')
        .expect(200);
      expect(response.body).toEqual({
        code: 0,
        message: 'success',
        data: value ?? null,
        requestId,
      });
    },
  );

  it('issues distinct IDs before guards and never trusts the incoming header', async () => {
    const responses = await Promise.all(
      ['', '/restricted'].map((suffix) =>
        request(app.getHttpServer())
          .get('/api/responses' + suffix)
          .set('X-Request-Id', 'untrusted'),
      ),
    );
    expect(responses[0].status).toBe(200);
    expect(responses[1].status).toBe(403);
    expect(responses[1].body).toEqual({
      code: 10002,
      message: '无操作权限',
      data: null,
      requestId,
    });
    for (const response of responses) {
      expect(response.body.requestId).toEqual(requestId);
      expect(response.headers['x-request-id']).toBe(response.body.requestId);
    }
    expect(responses[0].body.requestId).not.toBe(responses[1].body.requestId);
  });

  it('sanitizes validation messages that include the input', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/responses')
      .send({ name: 'private input' })
      .expect(400);
    expect(response.body).toEqual({
      code: 10001,
      message: '请求参数校验失败',
      data: null,
      requestId,
      errors: [{ field: 'name', message: '字段值无效' }],
    });
  });

  it('also sanitizes errors raised before route middleware', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/responses')
      .type('json')
      .send('{"name": invalid}')
      .expect(400);
    expect(response.body).toEqual({
      code: 10001,
      message: '请求参数校验失败',
      data: null,
      requestId,
    });
    expect(response.headers['x-request-id']).toBe(response.body.requestId);
  });

  it.each([
    [new BusinessException(ErrorCode.TOKEN_EXPIRED), 401, 20003, '令牌过期'],
    [
      new ConflictException({ message: 'private', errors: ['private'] }),
      409,
      10005,
      '资源冲突',
    ],
    [new HttpException('private', 422), 422, 90001, '系统内部错误'],
    [new Error('private database details'), 500, 90001, '系统内部错误'],
  ] as const)(
    'sanitizes exception %# and preserves its HTTP status',
    async (error, status, code, message) => {
      vi.spyOn(controller, 'result').mockImplementation(() => {
        throw error;
      });
      const response = await request(app.getHttpServer())
        .get('/api/responses')
        .expect(status);
      expect(response.body).toEqual({ code, message, data: null, requestId });
    },
  );

  it('omits the original URL from a router error', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/missing?value=private')
      .expect(404);
    expect(response.body).toEqual({
      code: 10003,
      message: '资源不存在',
      data: null,
      requestId,
    });
  });

  it('preserves file bytes, SSE frames and no-content responses', async () => {
    await request(app.getHttpServer())
      .get('/api/responses/file')
      .expect('Content-Type', /^application\/octet-stream/)
      .expect(200, Buffer.from('sample'));
    const events = await request(app.getHttpServer())
      .get('/api/responses/events')
      .expect('Content-Type', /^text\/event-stream/)
      .expect(200);
    expect(events.text).toContain('data: {"tick":1}');
    expect(events.text).not.toContain('requestId');
    await request(app.getHttpServer())
      .get('/api/responses/empty')
      .expect('X-Request-Id', /.+/)
      .expect(204, '');
  });

  it('sanitizes errors after SSE headers have been committed', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/responses/event-error')
      .expect(200);
    expect(response.text).toContain('event: error');
    expect(response.text).not.toContain('private');
  });
});

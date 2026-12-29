import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { API_PREFIX, ApiModule } from '../src/api.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { ValidationFixtureController } from './validation.fixture.js';

describe('Zod HTTP validation', () => {
  let app: INestApplication<App>;
  let controller: ValidationFixtureController;

  beforeAll(async () => {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    const module = await Test.createTestingModule({
      imports: [ApiModule],
      controllers: [ValidationFixtureController],
    })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();
    controller = module.get(ValidationFixtureController);
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    await app.init();
  });

  beforeEach(() => {
    controller.calls = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app.close();
  });

  it.each([
    { username: 'Alice' },
    { username: 'Alice', nickname: 'Al' },
    { username: 'Alice', nickname: null },
  ])('accepts %j and wraps the validated data once', async (body) => {
    const response = await request(app.getHttpServer())
      .post('/api/fixture')
      .send(body)
      .expect(201);
    expect(response.body).toEqual({
      code: 0,
      message: 'success',
      data: body,
      requestId: expect.any(String),
    });
    expect(controller.calls).toBe(1);
  });

  it.each([
    {},
    { username: '' },
    { username: 42 },
    { username: 'Alice', nickname: 3 },
  ])('rejects %j before calling the handler', async (body) => {
    await request(app.getHttpServer())
      .post('/api/fixture')
      .send(body)
      .expect(400);
    expect(controller.calls).toBe(0);
  });

  it('passes validated path and converted query values to the handler', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/fixture/7?limit=2')
      .expect(200);
    expect(response.body.data).toEqual({ id: '7', limit: 2 });
    expect(controller.calls).toBe(1);
  });

  it.each(['abc?limit=1', '7', '7?limit=0', '7?limit=abc'])(
    'rejects invalid path or query values in %s before calling the handler',
    async (path) => {
      await request(app.getHttpServer())
        .get('/api/fixture/' + path)
        .expect(400);
      expect(controller.calls).toBe(0);
    },
  );

  it('keeps invalid service output out of successful responses', async () => {
    vi.spyOn(controller, 'save').mockReturnValue({ username: 123 });
    const response = await request(app.getHttpServer())
      .post('/api/fixture')
      .send({ username: 'Alice' })
      .expect(500);
    expect(response.body).toEqual({
      code: 90001,
      message: '系统内部错误',
      data: null,
      requestId: expect.any(String),
    });
    expect(controller.calls).toBe(1);
  });

  it('documents the same required fields, optional fields and constraints', () => {
    const { paths } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const userSchema = {
      type: 'object',
      required: ['username'],
      properties: {
        username: { type: 'string', minLength: 1 },
        nickname: { type: 'string', nullable: true },
      },
    };
    expect(paths['/api/fixture'].post).toMatchObject({
      requestBody: {
        required: true,
        content: { 'application/json': { schema: userSchema } },
      },
      responses: {
        201: {
          content: {
            'application/json': {
              schema: { ...userSchema, additionalProperties: false },
            },
          },
        },
      },
    });
    expect(paths['/api/fixture/{id}'].get?.parameters).toMatchObject([
      {
        in: 'path',
        name: 'id',
        required: true,
        schema: { type: 'string', pattern: '^[0-9]+$' },
      },
      {
        in: 'query',
        name: 'limit',
        required: true,
        schema: { type: 'integer' },
      },
    ]);
  });
});

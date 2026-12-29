import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AiModel,
  aiModelSchema,
  availableModelListSchema,
  ErrorCode,
  errorResponseSchema,
  modelAccessSchema,
  modelProviderListSchema,
  successResponseSchema,
  translationModelSchema,
} from '@best/contracts';
import { type INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { API_PREFIX } from '../src/api.module.js';
import { AppModule } from '../src/app.module.js';
import { BusinessException } from '../src/common/exceptions/business.exception.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { ModelCatalogService } from '../src/modules/admin/model/model-catalog.service.js';
import { ModelService } from '../src/modules/agent/model/model.service.js';
import { PasswordService } from '../src/modules/auth/password.service.js';

const access = '/api/admin/model-access';
const users = '/api/admin/model-users';
const providers = '/api/admin/model-providers';
const models = '/api/admin/models';
const available = '/api/agent/models';
const translation = '/api/agent/translation-model';
const reference = {
  id: randomUUID(),
  providerId: 'deepseek',
  modelKey: 'private-model',
  maxOutputTokens: null,
};
const item = models + '/' + reference.id;
const user = { id: 1, username: 'admin' };
const model: AiModel = {
  ...reference,
  name: 'Demo',
  scope: 'selected',
  users: [user],
  enabled: false,
  isDefault: false,
  lastTestStatus: 'untested',
  lastTestAt: null,
  lastTestLatencyMs: null,
  lastTestError: null,
};
const edit = {
  name: model.name,
  scope: model.scope,
  userIds: [user.id],
  maxOutputTokens: null,
};
const create = {
  ...edit,
  providerId: reference.providerId,
  modelKey: reference.modelKey,
};
const mutations = [
  ['post', models, create],
  ['patch', item, edit],
  ['put', item + '/enabled', { enabled: true }],
  ['put', item + '/default', undefined],
  ['put', item + '/translation', undefined],
  ['post', item + '/test', undefined],
] as const;

describe('Model administration and discovery (HTTP, stubbed Prisma)', () => {
  let app: INestApplication<App>;
  let catalog: ModelCatalogService;
  let modelService: ModelService;
  const db = {
    user: { findUnique: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    aiModel: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  };

  async function start(ids?: string) {
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('MODEL_ADMIN_USER_IDS', ids);
    vi.stubEnv('DEEPSEEK_API_KEY', undefined);
    vi.stubEnv('DEEPSEEK_BASE_URL', 'http://127.0.0.1:1');
    vi.stubEnv(
      'MODEL_PROVIDERS_JSON',
      JSON.stringify([
        {
          id: 'second',
          name: 'Secondary',
          apiKey: 'secret-fixture',
          baseUrl: 'http://127.0.0.1:2',
        },
      ]),
    );
    db.user.findUnique.mockResolvedValue({ isActive: true });
    db.$transaction.mockImplementation((run) => run(db));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(PasswordService)
      .useValue({ hash: async () => 'fixture' })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    app.enableCsrfProtection();
    await app.init();
    catalog = app.get(ModelCatalogService);
    modelService = app.get(ModelService);
  }

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  function token(id = 42) {
    return (
      'Bearer ' +
      app.get(JwtService).sign({
        sub: String(id),
        jti: randomUUID(),
        username: 'admin',
        canManageModels: true,
      })
    );
  }

  function http() {
    return request(app.getHttpServer());
  }

  it.each([
    undefined,
    '',
    '42,',
    '42,0',
    '-1,42',
    '42,042',
    '42,2147483648',
    '42,1e2',
    '42,abc',
  ])('fails closed with administrator configuration %j', async (ids) => {
    await start(ids);
    const response = await http()
      .get(access)
      .set('Authorization', token())
      .expect(200);
    expect(
      successResponseSchema(modelAccessSchema).parse(response.body).data,
    ).toEqual({ canManageModels: false });
    await http().get(models).set('Authorization', token()).expect(403);
  });

  it('requires a valid JWT and checks the active account again on every request', async () => {
    await start('42');
    for (const path of [access, models, available, translation]) {
      await http().get(path).expect(401);
      await http().get(path).set('Authorization', 'Bearer invalid').expect(401);
      await http()
        .get(path)
        .set('Authorization', token(2147483648))
        .expect(401);
    }
    const auth = token();
    const response = await http()
      .get(access)
      .set('Authorization', auth)
      .expect(200);
    expect(response.body.data).toEqual({ canManageModels: true });
    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { id: 42 },
      select: { isActive: true },
    });
    for (const account of [null, { isActive: false }]) {
      db.user.findUnique.mockResolvedValue(account);
      db.$queryRaw.mockResolvedValue([]);
      for (const path of [
        access,
        users,
        models,
        providers,
        available,
        translation,
      ]) {
        await http().get(path).set('Authorization', auth).expect(401);
      }
      await http()
        .post(item + '/test')
        .set('Authorization', auth)
        .expect(401);
    }
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('denies every management action to the first account named admin, even with forged headers or claims', async () => {
    await start('42');
    db.user.findUnique.mockResolvedValue({ ...user, isActive: true });
    const headers = {
      Authorization: token(user.id),
      Host: 'admin.localhost',
      'X-User-Id': '42',
    };
    const response = await http().get(access).set(headers).expect(200);
    expect(response.body.data).toEqual({ canManageModels: false });
    for (const path of [users, models, providers]) {
      const denied = await http().get(path).set(headers).expect(403);
      expect(errorResponseSchema.parse(denied.body).code).toBe(
        ErrorCode.FORBIDDEN,
      );
    }
    for (const [method, path, body] of mutations) {
      await http()[method](path).set(headers).send(body).expect(403);
    }
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('exposes only the current user’s enabled summaries and never substitutes the platform default', async () => {
    await start('42');
    const summary = { id: model.id, name: model.name, isDefault: false };
    db.$queryRaw.mockResolvedValue([{ id: user.id }]);
    db.aiModel.findMany
      .mockResolvedValueOnce([summary])
      .mockResolvedValueOnce([]);
    const response = await http()
      .get(available)
      .set('Authorization', token(user.id))
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(
      successResponseSchema(availableModelListSchema).parse(response.body).data,
    ).toEqual({ list: [summary] });
    expect(db.aiModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          enabled: true,
          OR: [
            { scope: 'all' },
            { scope: 'selected', users: { some: { userId: user.id } } },
          ],
        },
        select: {
          id: true,
          name: true,
          isDefault: true,
          providerId: true,
          modelKey: true,
        },
      }),
    );
    const none = await http()
      .get(available)
      .set('Authorization', token())
      .expect(200);
    expect(none.body.data).toEqual({ list: [] });
    db.aiModel.findMany.mockResolvedValue([
      { ...summary, providerId: 'private-provider', modelKey: 'private-model' },
    ]);
    const unsafe = await http()
      .get(available)
      .set('Authorization', token())
      .expect(200);
    expect(unsafe.body.data).toEqual({ list: [summary] });
    expect(unsafe.text).not.toContain('private-provider');
    expect(unsafe.text).not.toContain('private-model');
  });

  it('returns only the authorized translation model or null without storing the response', async () => {
    await start('42');
    const summary = { id: model.id, name: model.name };
    db.$queryRaw.mockResolvedValue([{ id: user.id }]);
    db.aiModel.findFirst
      .mockResolvedValueOnce(summary)
      .mockResolvedValueOnce(null);
    for (const expected of [summary, null]) {
      const response = await http()
        .get(translation)
        .set('Authorization', token(user.id))
        .expect('Cache-Control', 'no-store')
        .expect(200);
      expect(
        successResponseSchema(translationModelSchema).parse(response.body).data,
      ).toEqual({ model: expected });
    }
    expect(db.aiModel.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ providerId: { in: ['second'] } }),
      }),
    );
    expect(db.aiModel.findMany).not.toHaveBeenCalled();
  });

  it('lets an administrator change the translation model without changing the chat default', async () => {
    await start('42');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const selected = { ...model, enabled: true, isTranslationDefault: true };
    const update = vi
      .spyOn(catalog, 'setTranslationAiModel')
      .mockResolvedValue(selected);
    const response = await http()
      .put(item + '/translation')
      .set('Authorization', token())
      .expect(200);
    expect(
      successResponseSchema(aiModelSchema).parse(response.body).data,
    ).toEqual(selected);
    expect(update).toHaveBeenCalledExactlyOnceWith(model.id);
    expect(log.mock.calls.map(([event]) => event)).toContainEqual({
      actor: 42,
      action: 'setTranslationAiModel',
      target: model.id,
      time: expect.any(String),
      result: 'success',
    });
  });

  it('normalizes user searches and returns only safe connection information', async () => {
    await start(' 42, 73 ');
    const search = vi
      .spyOn(catalog, 'listModelUsers')
      .mockResolvedValue({ list: [user], total: 1, page: 1, pageSize: 20 });
    const found = await http()
      .get(users)
      .query({ search: ' admin ' })
      .set('Authorization', token())
      .expect(200);
    expect(search).toHaveBeenCalledWith({
      search: 'admin',
      page: 1,
      pageSize: 20,
    });
    expect(found.body.data.list).toEqual([user]);
    const connections = await http()
      .get(providers)
      .set('Authorization', token(73))
      .expect(200);
    const { list } = successResponseSchema(modelProviderListSchema).parse(
      connections.body,
    ).data;
    expect(list.map(({ id, configured }) => [id, configured])).toEqual([
      ['deepseek', false],
      ['second', true],
    ]);
    expect(connections.text).not.toContain('secret-fixture');
    expect(connections.text).not.toContain('apiKey');
  });

  it('refuses invalid grants, credentials, URLs, locked fields, extra parameters and unregistered providers', async () => {
    await start('42');
    const auth = token();
    for (const path of [
      access,
      users,
      providers,
      models,
      available,
      translation,
    ]) {
      await http()
        .get(path)
        .query({ userId: 42 })
        .set('Authorization', auth)
        .expect(400);
    }
    await http()
      .get(users + '?pageSize=101')
      .set('Authorization', auth)
      .expect(400);
    for (const invalid of [
      { userIds: [] },
      { userIds: [1, 1] },
      { scope: 'all' },
      { providerId: 'unknown' },
      { enabled: true },
      { isDefault: true },
      { isTranslationDefault: true },
      { lastTestStatus: 'passed' },
      { users: [user] },
    ]) {
      await http()
        .post(models)
        .set('Authorization', auth)
        .send({ ...create, ...invalid })
        .expect(400);
    }
    for (const [method, path, body] of mutations) {
      for (const key of ['apiKey', 'baseUrl', 'canManageModels']) {
        const response = await http()
          [method](path)
          .set('Authorization', auth)
          .send({ ...body, [key]: 'sensitive-value' })
          .expect(400);
        expect(response.text).not.toContain('sensitive-value');
      }
    }
    await http()
      .patch(item)
      .set('Authorization', auth)
      .send(create)
      .expect(400);
    await http()
      .post(models + '/bad-id/test')
      .set('Authorization', auth)
      .expect(400);
    await http()
      .post(item + '/test?url=bad')
      .set('Authorization', auth)
      .expect(400);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('creates and edits with normalized DTOs and only logs safe audit fields', async () => {
    await start('42');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const add = vi.spyOn(catalog, 'createAiModel').mockResolvedValue(model);
    const update = vi.spyOn(catalog, 'updateAiModel').mockResolvedValue(model);
    const auth = token();
    const response = await http()
      .post(models)
      .set('Authorization', auth)
      .send({ ...create, name: ' Demo ' })
      .expect(200);
    expect(
      successResponseSchema(aiModelSchema).parse(response.body).data,
    ).toEqual(model);
    expect(add).toHaveBeenCalledWith(create);
    await http().patch(item).set('Authorization', auth).send(edit).expect(200);
    expect(update).toHaveBeenCalledWith(model.id, edit);
    expect(log.mock.calls.map(([event]) => event)).toEqual(
      ['createAiModel', 'updateAiModel'].map((action) => ({
        actor: 42,
        action,
        target: model.id,
        time: expect.any(String),
        result: 'success',
      })),
    );
  });

  it('propagates catalog conflicts when enabling untested models, selecting disabled ones or disabling the default', async () => {
    await start('42');
    const auth = token();
    db.$queryRaw
      .mockResolvedValueOnce([model])
      .mockResolvedValueOnce([{ ...model, lastTestStatus: 'passed' }])
      .mockResolvedValueOnce([{ ...model, enabled: true, isDefault: true }]);
    await http()
      .put(item + '/enabled')
      .set('Authorization', auth)
      .send({ enabled: true })
      .expect(409);
    await http()
      .put(item + '/default')
      .set('Authorization', auth)
      .expect(409);
    await http()
      .put(item + '/enabled')
      .set('Authorization', auth)
      .send({ enabled: false })
      .expect(409);
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('records an unavailable provider as a failed test and does not expose its attempt ID', async () => {
    await start('42');
    const test = vi.spyOn(modelService, 'testConnection');
    db.aiModel.update
      .mockResolvedValueOnce(reference)
      .mockImplementationOnce(({ data }) => ({
        ...model,
        lastTestAt: data.lastTestAt,
        lastTestStatus: data.lastTestStatus,
        lastTestLatencyMs: data.lastTestLatencyMs,
        lastTestError: data.lastTestError,
        users: [{ user }],
      }));
    const response = await http()
      .post(item + '/test')
      .set('Authorization', token())
      .expect(200);
    expect(response.body.data).toMatchObject({
      lastTestStatus: 'failed',
      lastTestError: '服务商连接未配置或不可用',
    });
    expect(test).toHaveBeenCalledExactlyOnceWith(
      reference,
      expect.any(AbortSignal),
    );
    expect(db.aiModel.update).toHaveBeenCalledTimes(2);
    expect(response.text).not.toContain('pendingTestId');
  });

  it('persists the exact attempt and timeout once, leaving a superseded result as a conflict', async () => {
    await start('42');
    const attempt = { testId: randomUUID(), model: reference };
    const result = {
      status: 'failed',
      reason: 'timeout',
      latencyMs: 123,
    } as const;
    const begin = vi.spyOn(catalog, 'beginTest').mockResolvedValue(attempt);
    const test = vi
      .spyOn(modelService, 'testConnection')
      .mockResolvedValue(result);
    const finish = vi
      .spyOn(catalog, 'finishTest')
      .mockRejectedValue(new BusinessException(ErrorCode.CONFLICT));
    await http()
      .post(item + '/test')
      .set('Authorization', token())
      .expect(409);
    expect(begin).toHaveBeenCalledExactlyOnceWith(model.id);
    expect(test).toHaveBeenCalledExactlyOnceWith(
      reference,
      expect.any(AbortSignal),
    );
    expect(finish).toHaveBeenCalledExactlyOnceWith(attempt, result);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('limits tests per actor across models and renewed tokens before starting an attempt', async () => {
    await start('42,73');
    const begin = vi
      .spyOn(catalog, 'beginTest')
      .mockResolvedValue({ testId: randomUUID(), model: reference });
    const test = vi
      .spyOn(modelService, 'testConnection')
      .mockResolvedValue({ status: 'passed', latencyMs: 10 });
    vi.spyOn(catalog, 'finishTest').mockResolvedValue({
      ...model,
      lastTestStatus: 'passed',
    });
    for (let n = 0; n < 10; n++) {
      await http()
        .post(item + '/test')
        .set('Authorization', token())
        .expect(200);
    }
    await http()
      .post(models + '/' + randomUUID() + '/test')
      .set('Authorization', token())
      .expect(429);
    await http()
      .post(item + '/test')
      .set('Authorization', token(73))
      .expect(200);
    expect(begin).toHaveBeenCalledTimes(11);
    expect(test).toHaveBeenCalledTimes(11);
  });

  it('documents Bearer authentication and bodyless model actions', async () => {
    await start();
    const { paths } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addBearerAuth().build(),
    );
    const operations = Object.entries(paths)
      .filter(([path]) => path.includes('/model') || path === translation)
      .flatMap(([, entry]) => Object.values(entry));
    expect(operations).toHaveLength(12);
    for (const operation of operations) {
      expect(operation.security).toEqual([{ bearer: [] }]);
      expect(operation.responses).toHaveProperty('200');
      expect(operation.responses).toHaveProperty('401');
    }
    expect(paths[models + '/{id}/test'].post!.requestBody).toBeUndefined();
    expect(paths[models + '/{id}/test'].post!.responses).toHaveProperty('429');
    expect(paths[models + '/{id}/default'].put!.requestBody).toBeUndefined();
    expect(
      paths[models + '/{id}/translation'].put!.requestBody,
    ).toBeUndefined();
  });
});

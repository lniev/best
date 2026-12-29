import { randomUUID } from 'node:crypto';
import { ErrorCode, type UpdateAiModelDto } from '@best/contracts';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../../src/database/prisma.service.js';
import { Prisma } from '../../../../../src/generated/prisma/client.js';
import { ModelCatalogService } from '../../../../../src/modules/admin/model/model-catalog.service.js';
import { supportedEfforts } from '../../../../../src/modules/agent/model/reasoning.js';

const model = {
  id: randomUUID(),
  providerId: 'fixture',
  modelKey: 'demo',
  maxOutputTokens: null,
};
const selected: UpdateAiModelDto = {
  name: 'Demo',
  scope: 'selected',
  userIds: [7],
  maxOutputTokens: null,
};
const user = { id: 7, username: 'tester' };
const row = {
  ...model,
  name: selected.name,
  scope: selected.scope,
  users: [{ user }],
  enabled: false,
  isDefault: false,
  lastTestStatus: 'untested',
  lastTestAt: null,
  lastTestLatencyMs: null,
  lastTestError: null,
};
const conflict = { code: ErrorCode.CONFLICT };
const forbidden = { code: ErrorCode.FORBIDDEN };

describe('ModelCatalogService', () => {
  const db = {
    aiModel: {
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findMany: vi.fn(),
    },
    aiModelUser: { findUnique: vi.fn(), deleteMany: vi.fn() },
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
  let service: ModelCatalogService;
  let tx: Prisma.TransactionClient;

  beforeEach(async () => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((run) => run(db));
    db.aiModel.update.mockResolvedValue(row);
    const module = await Test.createTestingModule({
      providers: [
        ModelCatalogService,
        { provide: PrismaService, useValue: db },
      ],
    }).compile();
    service = module.get(ModelCatalogService);
    tx = module.get(PrismaService);
  });

  it('returns only the authorized provider reference from the caller transaction', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([{ ...model, scope: 'selected' }])
      .mockResolvedValueOnce([user]);
    db.aiModelUser.findUnique.mockResolvedValue({ userId: user.id });
    await expect(service.resolveModel(tx, user.id, model.id)).resolves.toEqual(
      model,
    );
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.aiModelUser.findUnique).toHaveBeenCalledWith({
      where: { modelId_userId: { modelId: model.id, userId: user.id } },
      select: { userId: true },
    });
  });

  it('does not fall back for a disabled or unknown explicit model', async () => {
    db.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([user]);
    await expect(
      service.resolveModel(tx, user.id, model.id),
    ).rejects.toMatchObject(forbidden);
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('requires a current grant even for the platform default', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([{ ...model, scope: 'selected' }])
      .mockResolvedValueOnce([user]);
    db.aiModelUser.findUnique.mockResolvedValue(null);
    await expect(service.resolveModel(tx, user.id)).rejects.toMatchObject(
      forbidden,
    );
    expect(db.$queryRaw).toHaveBeenCalledBefore(db.aiModelUser.findUnique);
  });

  it('rejects an inactive account even for all-user access and listing', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([{ ...model, scope: 'all' }])
      .mockResolvedValue([]);
    const inactive = { code: ErrorCode.TOKEN_INVALID };
    await expect(
      service.resolveModel(tx, user.id, model.id),
    ).rejects.toMatchObject(inactive);
    await expect(service.listAvailableModels(user.id)).rejects.toMatchObject(
      inactive,
    );
    expect(db.aiModel.findMany).not.toHaveBeenCalled();
  });

  it('selects only available summaries with a user-scoped filter', async () => {
    db.$queryRaw.mockResolvedValue([user]);
    db.aiModel.findMany.mockResolvedValue([]);
    await expect(service.listAvailableModels(user.id)).resolves.toEqual({
      list: [],
    });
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
  });

  it('marks only the exact prediction model without exposing routing fields', async () => {
    const known = {
      id: randomUUID(),
      name: 'Renamed',
      isDefault: false,
      providerId: 'deepseek',
      modelKey: 'deepseek-flash',
    };
    const unknown = {
      id: randomUUID(),
      name: 'DeepSeek Flash',
      isDefault: true,
      providerId: 'other',
      modelKey: 'deepseek-flash',
    };
    db.$queryRaw.mockResolvedValue([user]);
    db.aiModel.findMany.mockResolvedValue([known, unknown]);
    const result = await service.listAvailableModels(user.id);
    expect(result).toEqual({
      list: [
        {
          id: known.id,
          name: known.name,
          isDefault: false,
          isPredictionDefault: true,
          reasoningEfforts: ['none', 'low', 'high', 'max'],
        },
        { id: unknown.id, name: unknown.name, isDefault: true },
      ],
    });
    for (const item of result.list) {
      expect(item).not.toHaveProperty('providerId');
      expect(item).not.toHaveProperty('modelKey');
    }
    expect(result.list[1]).not.toHaveProperty('reasoningEfforts');
  });

  it.each([
    ['deepseek', 'deepseek-flash', ['none', 'low', 'high', 'max']],
    ['deepseek', 'deepseek-v4-pro', ['none', 'low', 'high', 'max']],
  ] as const)(
    'supports efforts for %s/%s',
    (providerId, modelKey, expected) => {
      expect(supportedEfforts({ providerId, modelKey })).toEqual(expected);
    },
  );

  it.each([
    ['other', 'deepseek-flash'],
    ['deepseek', 'unknown'],
  ])('has no efforts for unsupported %s/%s', (providerId, modelKey) => {
    expect(supportedEfforts({ providerId, modelKey })).toBeUndefined();
  });

  it('rejects empty or unavailable grants before replacing existing access', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([]);
    for (const userIds of [[], [8]]) {
      await expect(
        service.updateAiModel(model.id, { ...selected, userIds }),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    }
    expect(db.aiModelUser.deleteMany).not.toHaveBeenCalled();
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('replaces grants without invalidating a test on a name or scope edit', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ id: 8 }]);
    await service.updateAiModel(model.id, {
      ...selected,
      name: 'Renamed',
      userIds: [8],
    });
    expect(db.aiModelUser.deleteMany).toHaveBeenCalledWith({
      where: { modelId: model.id },
    });
    expect(db.aiModel.update.mock.calls[0][0].data).toEqual({
      name: 'Renamed',
      scope: 'selected',
      maxOutputTokens: null,
      users: { createMany: { data: [{ userId: 8 }] } },
    });
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it('invalidates both pending and completed tests on parameter change', async () => {
    db.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce([user]);
    await service.updateAiModel(model.id, {
      ...selected,
      maxOutputTokens: 100,
    });
    expect(db.aiModel.update.mock.calls[0][0].data).toMatchObject({
      maxOutputTokens: 100,
      pendingTestId: null,
      lastTestStatus: 'untested',
      lastTestAt: null,
      lastTestLatencyMs: null,
      lastTestError: null,
    });
  });

  it.each(['failed', 'untested'])(
    'rejects enabling or promoting a %s model',
    async (lastTestStatus) => {
      db.$queryRaw
        .mockResolvedValueOnce([{ ...row, lastTestStatus }])
        .mockResolvedValueOnce([{ ...row, lastTestStatus, enabled: true }]);
      await expect(
        service.setAiModelEnabled(model.id, true),
      ).rejects.toMatchObject(conflict);
      await expect(service.setDefaultAiModel(model.id)).rejects.toMatchObject(
        conflict,
      );
      expect(db.aiModel.update).not.toHaveBeenCalled();
      expect(db.aiModel.updateMany).not.toHaveBeenCalled();
    },
  );

  it('keeps the default enabled and rejects promotion of a disabled target', async () => {
    db.$queryRaw
      .mockResolvedValueOnce([{ ...row, enabled: true, isDefault: true }])
      .mockResolvedValueOnce([{ ...row, lastTestStatus: 'passed' }]);
    await expect(
      service.setAiModelEnabled(model.id, false),
    ).rejects.toMatchObject(conflict);
    await expect(service.setDefaultAiModel(model.id)).rejects.toMatchObject(
      conflict,
    );
    expect(db.aiModel.update).not.toHaveBeenCalled();
    expect(db.aiModel.updateMany).not.toHaveBeenCalled();
  });

  it('does not treat the enabled legacy default as a passed test', async () => {
    db.$queryRaw.mockResolvedValue([
      { ...row, enabled: true, isDefault: true },
    ]);
    await expect(
      service.setAiModelEnabled(model.id, true),
    ).rejects.toMatchObject(conflict);
    await expect(service.setDefaultAiModel(model.id)).rejects.toMatchObject(
      conflict,
    );
    expect(db.aiModel.update).not.toHaveBeenCalled();
  });

  it('changes only the default flag inside the switch transaction', async () => {
    db.$queryRaw.mockResolvedValue([
      { ...row, enabled: true, lastTestStatus: 'passed' },
    ]);
    await service.setDefaultAiModel(model.id);
    expect(db.aiModel.updateMany).toHaveBeenCalledWith({
      where: { isDefault: true },
      data: { isDefault: false },
    });
    expect(db.aiModel.updateMany).toHaveBeenCalledBefore(db.aiModel.update);
    expect(db.aiModel.update.mock.calls[0][0].data).toEqual({
      isDefault: true,
    });
    expect(db.$transaction).toHaveBeenCalledOnce();
  });

  it('stores only a fixed failure message and consumes the pending attempt', async () => {
    db.aiModel.update.mockResolvedValueOnce(model);
    const test = await service.beginTest(model.id);
    expect(test.testId).toBeTruthy();
    expect(db.aiModel.update.mock.calls[0][0].data).toEqual({
      pendingTestId: test.testId,
    });
    await service.finishTest(test, {
      status: 'failed',
      latencyMs: 40,
      reason: 'timeout',
    });
    const { where, data } = db.aiModel.update.mock.calls[1][0];
    expect(where).toEqual({ id: model.id, pendingTestId: test.testId });
    expect(data).toEqual({
      pendingTestId: null,
      lastTestStatus: 'failed',
      lastTestAt: expect.any(Date),
      lastTestLatencyMs: 40,
      lastTestError: '服务商响应超时',
    });
  });

  it('rejects a superseded test without retrying the write', async () => {
    db.aiModel.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('stale', {
        code: 'P2025',
        clientVersion: 'test',
      }),
    );
    await expect(
      service.finishTest(
        { model, testId: randomUUID() },
        { status: 'passed', latencyMs: 1 },
      ),
    ).rejects.toMatchObject(conflict);
    expect(db.aiModel.update).toHaveBeenCalledOnce();
  });
});

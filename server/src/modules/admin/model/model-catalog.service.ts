import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  type AiModel,
  type AiModelList,
  type AvailableModelList,
  type CreateAiModelDto,
  type ModelUserPage,
  type ModelUserQueryDto,
  type UpdateAiModelDto,
} from '@best/contracts';
import { Injectable } from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { ModelReference } from '../../agent/model/model.service.js';
import { supportedEfforts } from '../../agent/model/reasoning.js';

export type { ModelReference };
export type ModelTest = { model: ModelReference; testId: string };
export type ModelTestResult =
  | { status: 'passed'; latencyMs: number }
  | { status: 'failed'; latencyMs: number; reason: keyof typeof testErrors };

const testErrors = {
  unavailable: '服务商连接未配置或不可用',
  aborted: '测试已取消',
  timeout: '服务商响应超时',
  upstream: '服务商请求失败或响应异常',
};
const userFields = { id: true, username: true } as const;
const referenceFields = {
  id: true,
  providerId: true,
  modelKey: true,
  maxOutputTokens: true,
} as const;
const adminFields = {
  ...referenceFields,
  name: true,
  scope: true,
  enabled: true,
  isDefault: true,
  lastTestStatus: true,
  lastTestAt: true,
  lastTestLatencyMs: true,
  lastTestError: true,
  users: {
    orderBy: { userId: 'asc' },
    select: { user: { select: userFields } },
  },
} as const;

function adminModel({
  users,
  lastTestAt,
  ...model
}: Prisma.AiModelGetPayload<{ select: typeof adminFields }>): AiModel {
  return {
    ...model,
    users: users.map(({ user }) => user),
    lastTestAt: lastTestAt?.toISOString() ?? null,
  };
}

type Tx = Prisma.TransactionClient;

async function lockModel(tx: Tx, id: string) {
  const [row] = await tx.$queryRaw<
    Pick<
      AiModel,
      'enabled' | 'isDefault' | 'lastTestStatus' | 'maxOutputTokens'
    >[]
  >`
    SELECT enabled, is_default AS "isDefault", last_test_status AS "lastTestStatus",
           max_output_tokens AS "maxOutputTokens"
    FROM ai_models WHERE id = ${id}::uuid FOR UPDATE
  `;
  if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
  return row;
}

async function lockActiveUser(tx: Tx, userId: number) {
  const [user] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM users WHERE id = ${userId} AND is_active FOR SHARE
  `;
  if (!user) throw new BusinessException(ErrorCode.TOKEN_INVALID);
}

async function grants(tx: Tx, { scope, userIds }: UpdateAiModelDto) {
  if (scope === 'all' && !userIds.length) return [];
  if (scope !== 'selected' || !userIds.length) {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
  const users = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM users WHERE id = ANY(${userIds}::int[]) AND is_active
    ORDER BY id FOR SHARE
  `;
  if (users.length !== userIds.length) {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
  return users.map(({ id }) => ({ userId: id }));
}

@Injectable()
export class ModelCatalogService {
  constructor(private readonly prisma: PrismaService) {}

  async listAiModels(): Promise<AiModelList> {
    // Prisma may load grants separately. Keep both reads on one snapshot.
    const rows = await this.prisma.$transaction(
      (tx) =>
        tx.aiModel.findMany({
          select: adminFields,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      { isolationLevel: 'RepeatableRead' },
    );
    return { list: rows.map(adminModel) };
  }

  async listModelUsers({
    search,
    page,
    pageSize,
  }: ModelUserQueryDto): Promise<ModelUserPage> {
    const term = search?.trim().replace(/[\\%_]/g, '\\$&');
    const where: Prisma.UserWhereInput = {
      isActive: true,
      ...(term && { username: { contains: term, mode: 'insensitive' } }),
    };
    const [list, total] = await this.prisma.$transaction(
      [
        this.prisma.user.findMany({
          where,
          select: userFields,
          orderBy: { id: 'asc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        this.prisma.user.count({ where }),
      ],
      { isolationLevel: 'RepeatableRead' },
    );
    return { list, total, page, pageSize };
  }

  async createAiModel(input: CreateAiModelDto): Promise<AiModel> {
    const { name, providerId, modelKey, maxOutputTokens, scope } = input;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const users = await grants(tx, input);
        return adminModel(
          await tx.aiModel.create({
            data: {
              name,
              providerId,
              modelKey,
              maxOutputTokens,
              scope,
              users: { createMany: { data: users } },
            },
            select: adminFields,
          }),
        );
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      throw error;
    }
  }

  async updateAiModel(id: string, input: UpdateAiModelDto): Promise<AiModel> {
    const { name, scope, maxOutputTokens } = input;
    return this.prisma.$transaction(async (tx) => {
      const current = await lockModel(tx, id);
      const users = await grants(tx, input);
      await tx.aiModelUser.deleteMany({ where: { modelId: id } });
      return adminModel(
        await tx.aiModel.update({
          where: { id },
          data: {
            name,
            scope,
            maxOutputTokens,
            users: { createMany: { data: users } },
            ...(current.maxOutputTokens !== maxOutputTokens && {
              pendingTestId: null,
              lastTestStatus: 'untested',
              lastTestAt: null,
              lastTestLatencyMs: null,
              lastTestError: null,
            }),
          },
          select: adminFields,
        }),
      );
    });
  }

  async setAiModelEnabled(id: string, enabled: boolean): Promise<AiModel> {
    return this.prisma.$transaction(async (tx) => {
      const current = await lockModel(tx, id);
      if (
        (!enabled && current.isDefault) ||
        (enabled && current.lastTestStatus !== 'passed')
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      return adminModel(
        await tx.aiModel.update({
          where: { id },
          data: { enabled },
          select: adminFields,
        }),
      );
    });
  }

  async setDefaultAiModel(id: string): Promise<AiModel> {
    return this.prisma.$transaction(async (tx) => {
      // Serialize switches across instances, including the gap between the two writes.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('best.ai_models.default'))`;
      const current = await lockModel(tx, id);
      if (!current.enabled || current.lastTestStatus !== 'passed') {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      if (!current.isDefault) {
        await tx.aiModel.updateMany({
          where: { isDefault: true },
          data: { isDefault: false },
        });
      }
      return adminModel(
        await tx.aiModel.update({
          where: { id },
          data: { isDefault: true },
          select: adminFields,
        }),
      );
    });
  }

  async beginTest(id: string): Promise<ModelTest> {
    const testId = randomUUID();
    try {
      const model = await this.prisma.aiModel.update({
        where: { id },
        data: { pendingTestId: testId },
        select: referenceFields,
      });
      return { model, testId };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new BusinessException(ErrorCode.NOT_FOUND);
      }
      throw error;
    }
  }

  async finishTest(test: ModelTest, result: ModelTestResult): Promise<AiModel> {
    // Consume the attempt exactly once. A newer test or parameter edit invalidates it.
    try {
      return adminModel(
        await this.prisma.aiModel.update({
          where: { id: test.model.id, pendingTestId: test.testId },
          data: {
            pendingTestId: null,
            lastTestAt: new Date(),
            lastTestStatus: result.status,
            lastTestLatencyMs: result.latencyMs,
            lastTestError:
              result.status === 'failed' ? testErrors[result.reason] : null,
          },
          select: adminFields,
        }),
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      throw error;
    }
  }

  async listAvailableModels(userId: number): Promise<AvailableModelList> {
    return this.prisma.$transaction(async (tx) => {
      await lockActiveUser(tx, userId);
      const list = await tx.aiModel.findMany({
        where: {
          enabled: true,
          OR: [
            { scope: 'all' },
            { scope: 'selected', users: { some: { userId } } },
          ],
        },
        select: {
          id: true,
          name: true,
          isDefault: true,
          providerId: true,
          modelKey: true,
        },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      return {
        list: list.map(({ id, name, isDefault, providerId, modelKey }) => {
          const reasoningEfforts = supportedEfforts({ providerId, modelKey });
          return {
            id,
            name,
            isDefault,
            ...(providerId === 'deepseek' &&
              modelKey === 'deepseek-flash' && { isPredictionDefault: true }),
            ...(reasoningEfforts && { reasoningEfforts }),
          };
        }),
      };
    });
  }

  async resolveModel(
    tx: Tx,
    userId: number,
    modelId?: string,
  ): Promise<ModelReference> {
    if (modelId === undefined) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('best.ai_models.default'))`;
    }
    const target =
      modelId === undefined
        ? Prisma.sql`is_default`
        : Prisma.sql`id = ${modelId}::uuid`;
    const [row] = await tx.$queryRaw<
      (ModelReference & Pick<AiModel, 'scope'>)[]
    >`
      SELECT id, provider_id AS "providerId", model_key AS "modelKey",
             max_output_tokens AS "maxOutputTokens", scope
      FROM ai_models WHERE ${target} AND enabled FOR SHARE
    `;
    await lockActiveUser(tx, userId);
    if (!row) throw new BusinessException(ErrorCode.FORBIDDEN);
    const { scope, ...model } = row;
    // A statement that waited on the model lock may still see the old grants.
    // Read them in a fresh READ COMMITTED statement after the editor commits.
    if (scope === 'selected') {
      const grant = await tx.aiModelUser.findUnique({
        where: { modelId_userId: { modelId: model.id, userId } },
        select: { userId: true },
      });
      if (!grant) throw new BusinessException(ErrorCode.FORBIDDEN);
    }
    return model;
  }
}

import { randomUUID } from 'node:crypto';
import { CloudFileService } from '../../../../../src/modules/agent/files/cloud-file.service.js';
import {
  conversationListSchema,
  ErrorCode,
  messageListSchema,
} from '@best/contracts';
import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import { PrismaService } from '../../../../../src/database/prisma.service.js';
import { ModelCatalogService } from '../../../../../src/modules/admin/model/model-catalog.service.js';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import { AuthSessionLifecycle } from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import { CheckpointService } from '../../../../../src/modules/agent/checkpoint/checkpoint.service.js';
import {
  ConversationService,
  AttachmentsRequiredException,
  SkillUnavailableException,
} from '../../../../../src/modules/agent/conversation/conversation.service.js';
import { DeepAgentService } from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import {
  SkillService,
  withSkillUse,
} from '../../../../../src/modules/agent/skill/skill.service.js';
import { chatFixture } from '../../../../chat.fixture.js';

const id = randomUUID();
const reference = {
  id: randomUUID(),
  providerId: 'fixture',
  modelKey: 'bound',
  maxOutputTokens: 256,
};
const now = new Date('2026-12-21T12:00:00.000Z');
const previous = new Date('2026-12-20T12:00:00.000Z');
const row = {
  id,
  modelId: reference.id,
  title: '新对话',
  createdAt: previous,
  updatedAt: previous,
  pinnedAt: null,
  now,
};
const input = { clientMessageId: randomUUID(), content: '  合成\n 问题  ' };
const question = { id: randomUUID(), content: input.content };
const answer = {
  id: randomUUID(),
  conversationId: id,
  role: 'assistant',
  status: 'generating',
  sequence: 2,
  clientMessageId: input.clientMessageId,
  content: '',
  parentId: question.id,
  retryOf: null,
  createdAt: now,
  updatedAt: now,
};
const failed = { ...answer, status: 'failed', parent: question };
const retry = { clientMessageId: randomUUID(), retryOf: answer.id };
const skill = { id: randomUUID(), version: 3, name: '原名' };
const selected = {
  ...input,
  skillId: skill.id.toUpperCase(),
  skillVersion: skill.version,
};
const skillUse = {
  skillId: skill.id,
  version: skill.version,
  manual: true,
  activated: true,
  snapshot: { name: skill.name },
};

describe('ConversationService', () => {
  const message = {
    create: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  };
  const conversation = {
    createMany: vi.fn(),
    update: vi.fn(),
    findUnique: vi.fn(),
  };
  const files = { save: vi.fn(), load: vi.fn() };
  const executionImage = { deleteMany: vi.fn() };
  const db = {
    messageFile: { createMany: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    executionImage,
    message,
    conversation,
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  const beforeStart = vi.fn();
  const deleteThread = vi.fn<CheckpointService['deleteThread']>();
  const bindSelection = vi.fn<SkillService['bindSelection']>();
  const resolveModel = vi.fn<ModelCatalogService['resolveModel']>();
  let service: ConversationService;

  beforeEach(async () => {
    vi.resetAllMocks();
    resolveModel.mockResolvedValue(reference);
    db.$transaction.mockImplementation((run) => run(db));
    db.$queryRaw.mockResolvedValue([row]);
    conversation.findUnique.mockResolvedValue(row);
    conversation.update.mockImplementation(({ data }) => ({ ...row, ...data }));
    message.findMany.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        ConversationService,
        { provide: CloudFileService, useValue: files },
        { provide: CheckpointService, useValue: { deleteThread } },
        { provide: SkillService, useValue: { bindSelection } },
        { provide: PrismaService, useValue: db },
        { provide: ModelCatalogService, useValue: { resolveModel } },
      ],
    }).compile();
    service = module.get(ConversationService);
  });

  it('resolves execution images with ownership, activity and history proof', async () => {
    const login = { userId: 1, sessionId: randomUUID() };
    const imageId = randomUUID();
    const complete = {
      ...answer,
      toolHistory: null,
      mcpHistoryHash: null,
      status: 'completed',
      executionImages: [{ id: imageId }],
      activities: [
        {
          offset: 0,
          part: {
            type: 'data-activity',
            id: randomUUID(),
            data: {
              kind: 'tool',
              name: '操作电脑',
              status: 'completed',
              executionImageIds: [imageId],
            },
          },
        },
      ],
    };
    message.findFirst.mockResolvedValueOnce(complete);
    expect(await service.resolveExecutionImage(login, answer.id, imageId)).toBe(
      'capture',
    );
    expect(message.findFirst.mock.calls.at(-1)?.[0]).toMatchObject({
      where: {
        id: answer.id,
        role: 'assistant',
        conversation: { userId: login.userId, deletedAt: null },
      },
      select: {
        executionImages: {
          where: { id: imageId, userId: login.userId },
          select: { id: true },
        },
      },
    });
    for (const row of [
      { ...complete, toolHistory: { version: 'unknown' } },
      { ...complete, activities: null },
      { ...complete, executionImages: [] },
    ]) {
      message.findFirst.mockResolvedValueOnce(row);
      expect(
        await service.resolveExecutionImage(login, answer.id, imageId),
      ).toBeUndefined();
    }
    message.findFirst.mockResolvedValueOnce({
      ...complete,
      status: 'generating',
      activities: null,
    });
    expect(await service.resolveExecutionImage(login, answer.id, imageId)).toBe(
      'capture',
    );
  });

  it('loads a conversation file image only through a completed read activity', async () => {
    const login = { userId: 1, sessionId: randomUUID() };
    const imageId = randomUUID();
    const image = {
      kind: 'image' as const,
      name: 'photo.png',
      data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmv8AAAAASUVORK5CYII=',
    };
    const complete = {
      ...answer,
      status: 'generating',
      toolHistory: null,
      mcpHistoryHash: null,
      executionImages: [],
      activities: [
        {
          offset: 0,
          part: {
            type: 'data-activity',
            id: randomUUID(),
            data: {
              kind: 'tool',
              name: '读取会话文件',
              status: 'completed',
              executionImageIds: [imageId],
            },
          },
        },
      ],
    };
    message.findFirst.mockResolvedValueOnce(complete);
    db.messageFile.findFirst.mockResolvedValueOnce({ fileId: imageId });
    files.load.mockResolvedValueOnce([image]);
    expect(await service.resolveExecutionImage(login, answer.id, imageId)).toBe(
      image,
    );
    expect(db.messageFile.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        userId: login.userId,
        conversationId: answer.conversationId,
        fileId: imageId,
        conversation: { deletedAt: null },
        cloudFile: { kind: 'image' },
        message: {
          sequence: { lt: answer.sequence },
          role: 'user',
          status: 'completed',
        },
      },
      select: { fileId: true },
    });
    files.load.mockClear();
    for (const row of [
      { ...complete, toolHistory: { version: 'unknown' } },
      { ...complete, activities: null },
      { ...complete, status: 'completed', activities: null },
    ]) {
      message.findFirst.mockResolvedValueOnce(row);
      expect(
        await service.resolveExecutionImage(login, answer.id, imageId),
      ).toBeUndefined();
    }
    message.findFirst.mockResolvedValueOnce(complete);
    expect(
      await service.resolveExecutionImage(login, answer.id, randomUUID()),
    ).toBeUndefined();
    expect(db.messageFile.findFirst).toHaveBeenCalledTimes(1);
    message.findFirst.mockResolvedValueOnce(complete);
    db.messageFile.findFirst.mockResolvedValueOnce(null);
    expect(
      await service.resolveExecutionImage(login, answer.id, imageId),
    ).toBeUndefined();
    expect(db.messageFile.findFirst).toHaveBeenCalledTimes(2);
    expect(files.load).not.toHaveBeenCalled();

    message.findMany.mockResolvedValueOnce([
      { ...complete, status: 'completed' },
    ]);
    db.messageFile.findMany.mockResolvedValueOnce([{ fileId: imageId }]);
    const before = await service.listMessages(1, id, {}, login);
    expect(before.list[0].activities?.[0].part.data).toMatchObject({
      executionImageIds: [imageId],
    });

    message.findMany.mockResolvedValueOnce([
      { ...complete, status: 'completed' },
    ]);
    db.messageFile.findMany.mockResolvedValueOnce([]);
    const after = await service.listMessages(1, id, {}, login);
    expect(after.list[0].activities).toEqual(
      before.list[0].activities?.map((activity) => ({
        ...activity,
        part: {
          ...activity.part,
          data: expect.not.objectContaining({
            executionImageIds: expect.anything(),
          }),
        },
      })),
    );
    expect(after.list[0].activities).toHaveLength(1);
    expect(after.list[0].activities?.[0].part.data).not.toHaveProperty(
      'executionImageIds',
    );
    expect(files.load).not.toHaveBeenCalled();
  });

  it('checks ownership before recovery, deduplication and preflight', async () => {
    db.$queryRaw.mockResolvedValue([]);
    conversation.findUnique.mockResolvedValue(null);
    await expect(service.getConversation(2, id)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    await expect(
      service.beginGeneration(2, id, input, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(service.listMessages(2, id, {})).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    await expect(
      service.beginGeneration(2, id, retry, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(
      service.updateConversation(2, id, { pinned: true }),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    await expect(service.deleteConversation(2, id)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    const [sql, target, owner] = db.$queryRaw.mock.calls[0];
    expect([target, owner]).toEqual([id, 2]);
    expect(sql.join('?')).toMatch(
      /user_id = \? AND deleted_at IS NULL\s+FOR UPDATE/,
    );
    expect(conversation.update).not.toHaveBeenCalled();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(message.findMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(message.findUnique).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
  });

  it('reads an owned empty conversation without touching recency or loading messages', async () => {
    conversation.findUnique.mockResolvedValue({
      ...row,
      title: '已改名',
      pinnedAt: now,
      deletedAt: null,
    });
    expect(await service.getConversation(1, id)).toEqual({
      id,
      modelId: reference.id,
      title: '已改名',
      pinnedAt: now.toISOString(),
      createdAt: previous.toISOString(),
      updatedAt: previous.toISOString(),
    });
    expect(conversation.findUnique).toHaveBeenCalledWith({
      where: { id, userId: 1, deletedAt: null },
    });
    expect(conversation.createMany).not.toHaveBeenCalled();
    expect(conversation.update).not.toHaveBeenCalled();
    expect(message.findMany).not.toHaveBeenCalled();
  });

  it.each([undefined, reference.id.toUpperCase()])(
    'binds only the resolved UUID for a new conversation %#',
    async (modelId) => {
      const clientConversationId = randomUUID();
      conversation.findUnique.mockResolvedValueOnce(null);
      const created = await service.createConversation(
        1,
        clientConversationId,
        modelId,
      );
      expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, modelId);
      expect(resolveModel).toHaveBeenCalledBefore(conversation.createMany);
      expect(conversation.createMany).toHaveBeenCalledExactlyOnceWith({
        data: [{ userId: 1, clientConversationId, modelId: reference.id }],
        skipDuplicates: true,
      });
      expect(created.modelId).toBe(reference.id);
    },
  );

  it.each([undefined, randomUUID()])(
    'does not fall back or create a conversation when authorization fails %#',
    async (modelId) => {
      conversation.findUnique.mockResolvedValueOnce(null);
      resolveModel.mockRejectedValueOnce(
        new BusinessException(ErrorCode.FORBIDDEN),
      );
      await expect(
        service.createConversation(1, randomUUID(), modelId),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, modelId);
      expect(conversation.createMany).not.toHaveBeenCalled();
    },
  );

  it('replays the original model without resolving a new default and rejects rebinding', async () => {
    const key = randomUUID();
    for (const modelId of [undefined, row.modelId.toUpperCase()]) {
      expect(await service.createConversation(1, key, modelId)).toMatchObject({
        id,
        modelId: row.modelId,
      });
    }
    await expect(
      service.createConversation(1, key, randomUUID()),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(conversation.createMany).not.toHaveBeenCalled();
    expect(conversation.update).not.toHaveBeenCalled();
  });

  it('rejects a concurrent explicit binding conflict without overwriting the winner', async () => {
    conversation.findUnique.mockResolvedValueOnce(null);
    conversation.createMany.mockResolvedValue({ count: 0 });
    conversation.findUnique.mockResolvedValue({
      ...row,
      modelId: randomUUID(),
    });
    await expect(
      service.createConversation(1, randomUUID(), row.modelId),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(conversation.update).not.toHaveBeenCalled();
  });

  it('keeps deleted client identifiers reserved without returning a tombstone', async () => {
    const clientConversationId = randomUUID();
    conversation.findUnique.mockResolvedValue({ ...row, deletedAt: now });
    await expect(
      service.createConversation(1, clientConversationId, randomUUID()),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(conversation.createMany).not.toHaveBeenCalled();
    expect(conversation.findUnique).toHaveBeenCalledWith({
      where: {
        userId_clientConversationId: { userId: 1, clientConversationId },
      },
    });
    expect(conversation.update).not.toHaveBeenCalled();
  });

  it('does not return a deleted winner when a concurrent insert is skipped', async () => {
    conversation.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...row, deletedAt: now });
    conversation.createMany.mockResolvedValue({ count: 0 });
    await expect(
      service.createConversation(1, randomUUID()),
    ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    expect(conversation.update).not.toHaveBeenCalled();
  });

  it('preserves activity time through rename, pin and unpin', async () => {
    const renamed = await service.updateConversation(1, id, { title: '标题' });
    expect(renamed).toEqual({
      id,
      modelId: reference.id,
      title: '标题',
      createdAt: previous.toISOString(),
      updatedAt: previous.toISOString(),
      pinnedAt: null,
    });
    const pinned = await service.updateConversation(1, id, { pinned: true });
    expect(pinned.pinnedAt).toBe(now.toISOString());
    db.$queryRaw.mockResolvedValue([{ ...row, pinnedAt: now }]);
    await service.updateConversation(1, id, { pinned: false });
    expect(conversation.update.mock.calls.map(([{ data }]) => data)).toEqual([
      { title: '标题', updatedAt: previous },
      { pinnedAt: now, updatedAt: previous },
      { pinnedAt: null, updatedAt: previous },
    ]);
  });

  it.each([null, previous])(
    'does not change the original pin on replay %#',
    async (pinnedAt) => {
      db.$queryRaw.mockResolvedValue([{ ...row, pinnedAt }]);
      const result = await service.updateConversation(1, id, {
        pinned: pinnedAt !== null,
      });
      expect(result.pinnedAt).toBe(pinnedAt?.toISOString() ?? null);
      expect(conversation.update).not.toHaveBeenCalled();
    },
  );

  it('recovers stale work before checking for a live generation and soft-deletes only when idle', async () => {
    message.findFirst
      .mockResolvedValueOnce({ id: answer.id })
      .mockResolvedValueOnce(null);
    await expect(service.deleteConversation(1, id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(conversation.update).not.toHaveBeenCalled();
    expect(deleteThread).not.toHaveBeenCalled();
    expect(executionImage.deleteMany).not.toHaveBeenCalled();
    await service.deleteConversation(1, id.toUpperCase());
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith({
      userId: 1,
      conversationId: id,
    });
    expect(db.$executeRaw).toHaveBeenCalledBefore(message.findFirst);
    expect(message.findFirst).toHaveBeenCalledWith({
      where: { conversationId: id, status: 'generating' },
      select: { id: true },
    });
    expect(conversation.update).toHaveBeenCalledExactlyOnceWith({
      where: { id, userId: 1, deletedAt: null },
      data: { deletedAt: now, updatedAt: previous },
    });
    expect(executionImage.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: 1, conversationId: id },
    });
    expect(conversation.update).toHaveBeenCalledBefore(
      executionImage.deleteMany,
    );
  });

  it('starts cleanup only after commit and keeps the tombstone if cleanup fails', async () => {
    const committed = vi.fn();
    db.$transaction
      .mockImplementationOnce(async (run) => {
        await run(db);
        throw new Error('rollback');
      })
      .mockImplementationOnce(async (run) => {
        const result = await run(db);
        committed();
        return result;
      });
    await expect(service.deleteConversation(1, id)).rejects.toThrow('rollback');
    expect(deleteThread).not.toHaveBeenCalled();
    deleteThread.mockRejectedValueOnce(new Error('private database failure'));
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      await expect(service.deleteConversation(1, id)).resolves.toBeUndefined();
      expect(committed).toHaveBeenCalledBefore(deleteThread);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Checkpoint cleanup pending for a deleted conversation',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('retains a manual title even when set before the first question', async () => {
    db.$queryRaw.mockResolvedValue([{ ...row, title: '手动标题' }]);
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    await service.beginGeneration(1, id, input, beforeStart);
    expect(conversation.update.mock.calls[0][0].data).toEqual({
      updatedAt: now,
    });
  });

  it('preserves the first question once and gives the answer the next sequence', async () => {
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const result = await service.beginGeneration(1, id, input, beforeStart);
    expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, row.modelId);
    expect(beforeStart).toHaveBeenCalledExactlyOnceWith(reference);
    expect(beforeStart).toHaveBeenCalledBefore(message.create);
    expect(result).toMatchObject({
      kind: 'started',
      reference,
      question: input.content,
      previousAssistantId: null,
      loadHistory: expect.any(Function),
    });
    expect(message.create.mock.calls.map(([args]) => args.data)).toMatchObject([
      { sequence: 1, ...input, role: 'user', status: 'completed' },
      {
        sequence: 2,
        parentId: question.id,
        role: 'assistant',
        status: 'generating',
        clientMessageId: input.clientMessageId,
      },
    ]);
    expect(conversation.update.mock.calls[0][0].data.title).toBe('合成 问题');
  });

  it('checks reasoning effort on this turn without modifying the shared model binding', async () => {
    const selected = { ...reference, modelKey: 'deepseek-flash' };
    resolveModel.mockResolvedValueOnce(selected);
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const result = await service.beginGeneration(
      1,
      id,
      { ...input, reasoningEffort: 'high' },
      beforeStart,
    );
    const expected = { ...selected, reasoningEffort: 'high' };
    expect(beforeStart).toHaveBeenCalledExactlyOnceWith(expected);
    expect(beforeStart).toHaveBeenCalledBefore(message.create);
    expect(result).toMatchObject({ kind: 'started', reference: expected });
    expect(selected).not.toHaveProperty('reasoningEffort');
  });

  it('changes the next turn under the same conversation lock while preserving the original creation binding', async () => {
    const next = { ...reference, id: randomUUID(), modelKey: 'another' };
    resolveModel.mockResolvedValueOnce(next);
    message.findFirst.mockResolvedValueOnce({ ...answer, status: 'completed' });
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce({ ...answer, modelId: next.id });
    const body = { ...input, modelId: next.id.toUpperCase() };
    const result = await service.beginGeneration(1, id, body, beforeStart);
    expect(result).toMatchObject({
      kind: 'started',
      reference: next,
      previousAssistantId: answer.id,
      message: { modelId: next.id },
    });
    expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, next.id);
    expect(beforeStart).toHaveBeenCalledExactlyOnceWith(next);
    expect(message.create.mock.calls[1][0].data).toMatchObject({
      modelId: next.id,
      conversationId: id,
    });
    expect(conversation.update.mock.calls[0][0].data).toMatchObject({
      modelId: next.id,
      creationModelId: row.modelId,
    });
    const changed = { ...row, modelId: next.id, creationModelId: row.modelId };
    conversation.findUnique.mockResolvedValue(changed);
    const key = randomUUID();
    expect(
      (await service.createConversation(1, key, row.modelId)).modelId,
    ).toEqual(next.id);
    await expect(
      service.createConversation(1, key, next.id),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(conversation.update).toHaveBeenCalledTimes(1);
  });

  it('checks the original model of a duplicate and projects old and switched answers separately', async () => {
    const other = randomUUID();
    db.$queryRaw.mockResolvedValue([
      { ...row, creationModelId: row.modelId, modelId: other },
    ]);
    const legacy = {
      ...answer,
      status: 'completed',
      parent: question,
      modelId: null,
    };
    message.findUnique.mockResolvedValue(legacy);
    await expect(
      service.beginGeneration(1, id, { ...input, modelId: other }, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(
      await service.beginGeneration(
        1,
        id,
        { ...input, modelId: reference.id },
        beforeStart,
      ),
    ).toMatchObject({ kind: 'duplicate', message: { modelId: reference.id } });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
    message.findMany.mockResolvedValue([
      { ...legacy, id: randomUUID(), modelId: other },
      legacy,
    ]);
    const history = await service.listMessages(1, id, {});
    expect(history.list.map((item) => item.modelId)).toEqual([
      reference.id,
      other,
    ]);
    expect(conversation.update).not.toHaveBeenCalled();
  });

  it('refuses attempts to change models while generating or after access is revoked', async () => {
    const body = { ...input, modelId: randomUUID() };
    message.findFirst.mockResolvedValueOnce(answer);
    await expect(
      service.beginGeneration(1, id, body, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(resolveModel).not.toHaveBeenCalled();
    resolveModel.mockRejectedValueOnce(
      new BusinessException(ErrorCode.FORBIDDEN),
    );
    await expect(
      service.beginGeneration(1, id, body, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(message.create).not.toHaveBeenCalled();
    expect(conversation.update).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
  });

  it('retries against the original assistant model and reauthorizes it', async () => {
    const other = randomUUID();
    db.$queryRaw.mockResolvedValue([
      { ...row, creationModelId: row.modelId, modelId: other },
    ]);
    message.findFirst.mockResolvedValueOnce({
      ...failed,
      modelId: reference.id,
    });
    message.create.mockResolvedValueOnce({ ...answer, modelId: reference.id });
    const result = await service.beginGeneration(1, id, retry, beforeStart);
    expect(result).toMatchObject({
      kind: 'started',
      reference,
      message: { modelId: reference.id },
    });
    expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, reference.id);
  });

  it('saves file identities in order without copying the bodies to messages or replaying a duplicate upload', async () => {
    const fileIds = [randomUUID(), randomUUID()];
    files.save.mockResolvedValueOnce(fileIds);
    db.messageFile.createMany.mockResolvedValueOnce({ count: 2 });
    const text = 'private example';
    const image =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmv8AAAAASUVORK5CYII=';
    const report = { kind: 'text' as const, name: 'report.txt', text };
    const attachments = [
      report,
      { kind: 'image' as const, name: 'pixel.png', data: image },
    ];
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const start = await service.beginGeneration(
      1,
      id,
      { ...input, attachments },
      beforeStart,
    );
    assert(start.kind === 'started');
    report.text = 'mutated';
    expect(start.attachments?.[0]).toMatchObject({ text });
    const parent = {
      ...question,
      parentId: null,
      ...message.create.mock.calls[0][0].data,
    };
    expect(parent.attachmentMeta).toEqual({
      version: 2,
      fileIds,
      names: ['report.txt', 'pixel.png'],
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(db.messageFile.createMany).toHaveBeenCalledExactlyOnceWith({
      data: fileIds.map((fileId, position) => ({
        userId: 1,
        messageId: question.id,
        conversationId: id,
        fileId,
        position,
      })),
    });
    expect(JSON.stringify(message.create.mock.calls)).not.toContain(text);
    expect(JSON.stringify(message.create.mock.calls)).not.toContain(image);
    message.findMany.mockResolvedValue([parent]);
    const page = await service.listMessages(1, id, {});
    expect(messageListSchema.parse(page).list[0]).toMatchObject({
      attachmentNames: ['report.txt', 'pixel.png'],
      content: input.content,
    });
    const current = { ...failed, parent };
    message.findUnique.mockResolvedValue(current);
    await expect(
      service.beginGeneration(1, id, { ...input, attachments }, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    await expect(
      service.beginGeneration(1, id, input, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    report.text = text;
    await expect(
      service.beginGeneration(1, id, { ...input, attachments }, beforeStart),
    ).resolves.toMatchObject({ kind: 'duplicate' });
    expect(files.save).toHaveBeenCalledOnce();
    message.findUnique.mockResolvedValue(null);
    message.findFirst.mockResolvedValueOnce(current);
    await expect(
      service.beginGeneration(1, id, retry, beforeStart),
    ).rejects.toBeInstanceOf(AttachmentsRequiredException);
    expect(message.create).toHaveBeenCalledTimes(2);
  });

  it('rejects fake image content before opening a generation', async () => {
    const attachments = [
      {
        kind: 'image' as const,
        name: 'screenshot.png',
        data: 'data:image/png;base64,bm90IGFuIGltYWdl',
      },
    ];
    await expect(
      service.beginGeneration(1, id, { ...input, attachments }, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    expect(message.create).not.toHaveBeenCalled();
  });

  it('reuses the original question on retry and keeps earlier attempts', async () => {
    const previousAssistantId = randomUUID();
    message.findFirst
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ id: previousAssistantId });
    message.create.mockResolvedValue({ ...answer, id: randomUUID() });
    const result = await service.beginGeneration(1, id, retry, beforeStart);
    expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, row.modelId);
    expect(beforeStart).toHaveBeenCalledExactlyOnceWith(reference);
    expect(beforeStart).toHaveBeenCalledBefore(message.create);
    expect(result).toMatchObject({
      kind: 'started',
      question: input.content,
      previousAssistantId,
      selection: { mode: 'none' },
    });
    expect(message.findFirst).toHaveBeenLastCalledWith({
      where: { conversationId: id, role: 'assistant', status: 'completed' },
      orderBy: { sequence: 'desc' },
      select: { id: true },
    });
    expect(message.findMany).not.toHaveBeenCalled();
    expect(message.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        ...retry,
        parentId: question.id,
        sequence: 3,
        role: 'assistant',
      }),
    });
    expect(conversation.update.mock.calls[0][0].data).not.toHaveProperty(
      'title',
    );
  });

  it.each(['failed', 'stopped'])(
    'never uses a %s first attempt as the parent of a fresh send',
    async (status) => {
      message.findFirst
        .mockResolvedValueOnce({ ...failed, status })
        .mockResolvedValueOnce(null);
      message.create
        .mockResolvedValueOnce(question)
        .mockResolvedValueOnce({ ...answer, id: randomUUID() });
      const result = await service.beginGeneration(1, id, input, beforeStart);
      assert(result.kind === 'started');
      expect(db.$executeRaw).toHaveBeenCalledBefore(message.findFirst);
      expect(result.previousAssistantId).toBeNull();
      expect(await result.loadHistory()).toEqual([]);
      expect(message.findMany).not.toHaveBeenCalled();
    },
  );

  it('binds a manual version to the reserved assistant inside admission without declaring usage', async () => {
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    bindSelection.mockResolvedValue({ ...skill, description: 'private' });
    const result = await service.beginGeneration(1, id, selected, beforeStart);
    expect(bindSelection).toHaveBeenCalledExactlyOnceWith(
      db,
      1,
      answer.id,
      { id: skill.id, version: skill.version },
      undefined,
    );
    expect(beforeStart).toHaveBeenCalledBefore(bindSelection);
    expect(bindSelection).toHaveBeenCalledBefore(conversation.update);
    expect(result).toMatchObject({
      kind: 'started',
      selection: {
        mode: 'fixed',
        automatic: false,
        skill: { id: skill.id, version: skill.version },
      },
      question: input.content,
      previousAssistantId: null,
    });
    expect(result.message).not.toHaveProperty('skill');
    expect(JSON.stringify(message.create.mock.calls)).not.toContain(skill.id);
  });

  it.each([true, false])(
    'pins retry to its original version with manual=%s',
    async (manual) => {
      const latest = {
        ...failed,
        skillUse: { ...skillUse, manual, activated: !manual },
      };
      const assistantId = randomUUID();
      message.findFirst.mockResolvedValue(latest);
      message.create.mockResolvedValue({ ...answer, id: assistantId });
      bindSelection.mockResolvedValue({ ...skill, description: '' });
      const result = await service.beginGeneration(1, id, retry, beforeStart);
      expect(message.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining(withSkillUse),
        }),
      );
      expect(bindSelection).toHaveBeenCalledExactlyOnceWith(
        db,
        1,
        assistantId,
        null,
        latest,
      );
      expect(result).toMatchObject({
        kind: 'started',
        selection: {
          mode: 'fixed',
          automatic: !manual,
          skill: { id: skill.id, version: skill.version },
        },
      });
      expect(result.message).not.toHaveProperty('skill');
    },
  );

  it.each([selected, retry])(
    'rejects stale skill admission without continuing the transaction %#',
    async (body) => {
      message.findFirst.mockResolvedValue({ ...failed, skillUse });
      message.create.mockResolvedValue(answer);
      bindSelection.mockRejectedValue(
        new BusinessException(ErrorCode.CONFLICT),
      );
      await expect(
        service.beginGeneration(1, id, body, beforeStart),
      ).rejects.toBeInstanceOf(SkillUnavailableException);
      expect(conversation.update).not.toHaveBeenCalled();
      expect(message.findMany).not.toHaveBeenCalled();
    },
  );

  it('deduplicates the original selection independently of activation and rejects changing it', async () => {
    message.findUnique.mockResolvedValue({ ...failed, skillUse });
    const result = await service.beginGeneration(1, id, selected, beforeStart);
    expect(result).toMatchObject({ kind: 'duplicate', message: { skill } });
    expect(message.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining(withSkillUse),
      }),
    );
    for (const body of [
      input,
      { ...selected, skillVersion: 4 },
      { ...selected, skillId: randomUUID() },
    ]) {
      await expect(
        service.beginGeneration(1, id, body, beforeStart),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    }
    message.findUnique.mockResolvedValue({
      ...failed,
      skillUse: { ...skillUse, activated: false },
    });
    const pending = await service.beginGeneration(1, id, selected, beforeStart);
    expect(pending.message).not.toHaveProperty('skill');
    message.findUnique.mockResolvedValue({
      ...failed,
      skillUse: { ...skillUse, manual: false },
    });
    expect(
      await service.beginGeneration(1, id, input, beforeStart),
    ).toMatchObject({ kind: 'duplicate', message: { skill } });
    await expect(
      service.beginGeneration(1, id, selected, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(bindSelection).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
    expect(message.create).not.toHaveBeenCalled();
  });

  it('projects only the active assistant snapshot in history and never into later model context', async () => {
    message.findMany.mockResolvedValueOnce([
      { ...failed, skillUse },
      { ...answer, skillUse: { ...skillUse, activated: false } },
      { ...answer, role: 'user', skillUse },
    ]);
    const { list } = messageListSchema.parse(
      await service.listMessages(1, id, {}),
    );
    expect(list.map((item) => item.skill)).toEqual([
      undefined,
      undefined,
      skill,
    ]);
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const previousAssistantId = randomUUID();
    message.findFirst.mockResolvedValueOnce({
      id: previousAssistantId,
      role: 'assistant',
      status: 'completed',
      sequence: 2,
    });
    message.findMany.mockResolvedValueOnce([
      {
        id: previousAssistantId,
        content: 'answer',
        parent: { content: 'question' },
        skillUse,
      },
    ]);
    const result = await service.beginGeneration(1, id, input, beforeStart);
    assert(result.kind === 'started');
    expect(message.findFirst).toHaveBeenCalledOnce();
    expect(message.findFirst.mock.calls[0][0].select).toEqual({
      id: true,
      role: true,
      status: true,
      sequence: true,
    });
    expect(message.findMany).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      selection: { mode: 'auto', content: input.content },
      question: input.content,
      previousAssistantId,
    });
    expect(await result.loadHistory()).toEqual([
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'answer' },
    ]);
    expect(JSON.stringify(result)).not.toContain(skill.name);
    expect(message.findMany.mock.calls[1][0].select).not.toHaveProperty(
      'skillUse',
    );
  });

  it('deduplicates retries before checking the latest attempt or model', async () => {
    message.findUnique.mockResolvedValue({
      ...failed,
      ...retry,
      id: randomUUID(),
    });
    const result = await service.beginGeneration(1, id, retry, beforeStart);
    expect(result).toMatchObject({
      kind: 'duplicate',
      message: { status: 'failed' },
    });
    expect(result.message).not.toHaveProperty('retryOf');
    expect(message.findFirst).not.toHaveBeenCalled();
    expect(resolveModel).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
    expect(message.create).not.toHaveBeenCalled();
  });

  it('never resolves a default if the locked row lacks its binding', async () => {
    db.$queryRaw.mockResolvedValue([{ ...row, modelId: undefined }]);
    await expect(
      service.beginGeneration(1, id, input, beforeStart),
    ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
    expect(resolveModel).not.toHaveBeenCalled();
    expect(message.create).not.toHaveBeenCalled();
    expect(beforeStart).not.toHaveBeenCalled();
  });

  it.each([
    [input, ErrorCode.FORBIDDEN],
    [retry, ErrorCode.FORBIDDEN],
    [input, ErrorCode.TOKEN_INVALID],
    [retry, ErrorCode.TOKEN_INVALID],
  ] as const)(
    'rejects unauthorized generation before inserts or preflight %#',
    async (body, code) => {
      message.findFirst.mockResolvedValue(failed);
      resolveModel.mockRejectedValueOnce(new BusinessException(code));
      await expect(
        service.beginGeneration(1, id, body, beforeStart),
      ).rejects.toMatchObject({ code });
      expect(resolveModel).toHaveBeenCalledExactlyOnceWith(db, 1, row.modelId);
      expect(beforeStart).not.toHaveBeenCalled();
      expect(message.create).not.toHaveBeenCalled();
      expect(conversation.update).not.toHaveBeenCalled();
    },
  );

  it('keeps the admitted snapshot through revocation and checks fresh grants on the next call', async () => {
    const { model, skills, zev, shortlist, checkpoints } = chatFixture();
    const agent = new DeepAgentService(model, [], checkpoints);
    const run = vi.spyOn(agent, 'run');
    const admitted = vi.spyOn(service, 'beginGeneration');
    const chat = new ChatService(service, model, agent, skills, zev);
    const committed = vi.fn();
    db.$transaction.mockImplementation(async (run) => {
      const result = await run(db);
      committed();
      return result;
    });
    db.$executeRaw.mockResolvedValue(1);
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const response = await chat.send(1, id, input);
    assert(response instanceof Response);
    resolveModel.mockRejectedValue(new BusinessException(ErrorCode.FORBIDDEN));
    expect(await response.text()).toContain('"type":"finish"');
    expect(model.assertAvailable).toHaveBeenCalledBefore(committed);
    expect(committed).toHaveBeenCalledBefore(run);
    expect(committed).toHaveBeenCalledBefore(skills.listCandidates);
    expect(shortlist).toHaveBeenCalledBefore(run);
    expect(run).toHaveBeenCalledExactlyOnceWith({
      userId: 1,
      persistSummary: true,
      subagents: true,
      conversationId: id,
      assistantId: answer.id,
      question: input.content,
      report: {
        usage: expect.any(Function),
        modelDuration: expect.any(Function),
        subagentUsage: expect.any(Function),
        imagesUnsupported: expect.any(Function),
      },
      previousAssistantId: null,
      loadHistory: expect.any(Function),
      history: {
        recordCall: expect.any(Function),
        restore: expect.any(Function),
        refresh: expect.any(Function),
      },
      reference,
      signal: expect.any(AbortSignal),
    });
    expect(admitted).toHaveBeenCalledOnce();
    const generation = await admitted.mock.results[0].value;
    assert(generation.kind === 'started');
    expect(run.mock.calls[0][0].history).toBe(generation.history);
    expect(run.mock.calls[0][0].loadHistory).toBe(generation.loadHistory);
    expect(run).toHaveBeenCalledBefore(model.streamStep);
    expect(model.assertAvailable.mock.calls[0][0]).toBe(reference);
    expect(run.mock.calls[0][0].reference).toBe(reference);
    expect(model.streamStep.mock.calls[0][0].reference).toEqual(reference);

    message.findUnique.mockResolvedValueOnce({
      ...failed,
      status: 'completed',
    });
    expect(await chat.send(1, id, input)).toMatchObject({
      id: answer.id,
      status: 'completed',
    });
    expect(resolveModel).toHaveBeenCalledOnce();
    const next = { ...input, clientMessageId: randomUUID() };
    await expect(chat.send(1, id, next)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(message.create).toHaveBeenCalledTimes(2);
    expect(model.assertAvailable).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(skills.listCandidates).toHaveBeenCalledOnce();
    expect(shortlist).toHaveBeenCalledOnce();
    expect(model.streamStep).toHaveBeenCalledOnce();

    const restored = { ...reference, maxOutputTokens: 512 };
    resolveModel.mockResolvedValueOnce(restored);
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce({ ...answer, id: randomUUID() });
    const resumed = await chat.send(1, id, next);
    assert(resumed instanceof Response);
    expect(await resumed.text()).toContain('"type":"finish"');
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    expect(model.assertAvailable.mock.calls[1][0]).toBe(restored);
    expect(run.mock.calls[1][0].reference).toBe(restored);
    expect(model.streamStep.mock.calls[1][0].reference).toEqual(restored);
  });

  it('returns the committed answer after a lost acknowledgement without entering the graph again', async () => {
    const { model, skills, zev, checkpoints } = chatFixture();
    const chat = new ChatService(
      service,
      model,
      new DeepAgentService(model, [], checkpoints),
      skills,
      zev,
    );
    message.create
      .mockResolvedValueOnce(question)
      .mockResolvedValueOnce(answer);
    const content = '第一段\n第二段';
    db.$executeRaw.mockImplementation(async (_sql, _text, status) => {
      if (status === 'completed') {
        message.findUnique.mockResolvedValue({
          ...answer,
          parent: question,
          status,
          content,
        });
        throw new Error('lost acknowledgement');
      }
      if (status === 'failed') return 0;
      return 1;
    });
    const stream = await chat.send(1, id, input);
    assert(stream instanceof Response);
    expect(await stream.text()).toContain('"type":"error"');
    const [sql, text, status] = db.$executeRaw.mock.lastCall!;
    expect([text, status]).toEqual([content, 'failed']);
    expect(sql.join('?')).toContain("m.status = 'generating'");
    expect(await chat.send(1, id, input)).toMatchObject({
      id: answer.id,
      content,
      status: 'completed',
    });
    db.$queryRaw.mockResolvedValue([]);
    await expect(chat.send(2, id, input)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
    expect(checkpoints.open).toHaveBeenCalledOnce();
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(message.create).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...input, content: input.content.trim() },
    { ...retry, clientMessageId: input.clientMessageId },
  ])('rejects conflicting replay %#', async (body) => {
    message.findUnique.mockResolvedValue(failed);
    await expect(
      service.beginGeneration(1, id, body, beforeStart),
    ).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(message.create).not.toHaveBeenCalled();
  });

  it.each([
    [answer, input],
    [{ ...failed, status: 'completed' }, retry],
    [{ ...failed, id: randomUUID() }, retry],
  ] as const)(
    'rejects a busy conversation or inadmissible retry %#',
    async (latest, body) => {
      message.findFirst.mockResolvedValue(latest);
      await expect(
        service.beginGeneration(1, id, body, beforeStart),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
      expect(beforeStart).not.toHaveBeenCalled();
      expect(message.create).not.toHaveBeenCalled();
    },
  );

  it('keeps the old list shape and projects parts after authorization, including file-only replies', async () => {
    const toolId = randomUUID();
    const fileId = randomUUID();
    const staleId = randomUUID();
    const stored = {
      ...answer,
      status: 'completed',
      partsVersion: 1,
      revision: 5,
      parts: [{ type: 'image', artifactId: staleId, id: 'stale' }],
      activities: [
        {
          offset: 0,
          part: {
            id: toolId,
            type: 'data-activity',
            data: {
              kind: 'tool',
              name: '操作电脑',
              status: 'completed',
              executionImageIds: [staleId],
            },
          },
        },
      ],
      executionImages: [],
      messageFiles: [
        {
          position: 0,
          cloudFile: {
            id: fileId,
            kind: 'text',
            name: 'answer.md',
            sizeBytes: 7,
          },
        },
      ],
    };
    message.findMany.mockResolvedValue([stored]);
    const legacy = await service.listMessages(1, id, {});
    expect(legacy.list[0]).not.toHaveProperty('parts');
    const rich = await service.listMessages(1, id, { partsVersion: '1' });
    expect(messageListSchema.parse(rich).list[0]).toMatchObject({
      revision: 5,
      partsVersion: 1,
      parts: [
        { type: 'tool', id: toolId, status: 'completed' },
        {
          type: 'file',
          name: 'answer.md',
          artifactId: fileId,
          generated: true,
        },
      ],
    });
    expect(JSON.stringify(rich)).not.toContain(staleId);
    message.findMany.mockResolvedValueOnce([
      { ...stored, toolHistory: { version: 'unknown' } },
    ]);
    const hidden = await service.listMessages(1, id, { partsVersion: '1' });
    expect(hidden.list[0].redacted).toBe(true);
    expect(hidden.list[0]).not.toHaveProperty('parts');
    expect(JSON.stringify(hidden)).not.toContain(fileId);
  });

  it('only highlights checked text, filenames and public labels, ignoring stored JSON and hidden replies', async () => {
    const toolId = randomUUID();
    const fileId = randomUUID();
    const item = {
      ...answer,
      content: '前言和结果',
      status: 'completed',
      partsVersion: 1,
      parts: [{ type: 'markdown', id: 'fake', text: '勿外发' }],
      activities: [
        {
          offset: 2,
          part: {
            id: toolId,
            type: 'data-activity',
            data: { kind: 'tool', name: '操作电脑', status: 'completed' },
          },
        },
      ],
      messageFiles: [
        {
          position: 0,
          cloudFile: {
            id: fileId,
            name: 'report.md',
            kind: 'text',
            sizeBytes: 5,
          },
        },
      ],
    };
    db.$queryRaw.mockResolvedValue([{ ...row, candidates: [answer.id] }]);
    message.findMany.mockResolvedValue([item]);
    const search = async (term: string) =>
      conversationListSchema.parse(
        await service.listConversations(1, { search: term, partsVersion: '1' }),
      ).list;
    for (const [term, partId] of [
      ['REPORT', answer.id + ':file:' + fileId],
      ['操作电脑', toolId],
      ['结果', answer.id + ':text:2'],
      ['前言和', answer.id + ':text:0'],
    ]) {
      const [hit] = await search(term);
      expect(hit.match).toMatchObject({ messageId: answer.id, partId });
      expect(hit.match?.snippet.toLowerCase()).toContain(term.toLowerCase());
    }
    expect(await search('勿外发')).toEqual([]);
    expect(await search(fileId)).toEqual([]);
    message.findMany.mockResolvedValueOnce([
      { ...item, toolHistory: { version: 'unknown' } },
    ]);
    expect(await search('report')).toEqual([]);
    const uploaded = {
      ...item,
      role: 'user',
      activities: null,
      parentId: null,
      attachmentMeta: {
        version: 2,
        digest: 'a'.repeat(64),
        names: ['report.md'],
        fileIds: [fileId],
      },
    };
    message.findMany.mockResolvedValueOnce([uploaded]);
    expect((await search('report'))[0].match?.partId).toBe(
      answer.id + ':attachment:0',
    );
  });

  it('batches candidates across conversations without looking up each execution image', async () => {
    const messages = Array.from({ length: 70 }, () => ({
      ...answer,
      id: randomUUID(),
      conversationId: randomUUID(),
      status: 'completed',
      activities: [
        {
          offset: 0,
          part: {
            type: 'data-activity',
            id: randomUUID(),
            data: {
              kind: 'tool',
              name: '读取会话文件',
              status: 'completed',
              executionImageIds: [randomUUID()],
            },
          },
        },
      ],
    }));
    db.$queryRaw.mockResolvedValue(
      messages.map((item) => ({
        ...row,
        id: item.conversationId,
        candidates: [item.id, item.id],
      })),
    );
    message.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        messages.filter((item) => where.id.in.includes(item.id)),
    );
    const page = await service.listConversations(1, {
      search: '读取会话文件',
      partsVersion: '1',
      limit: 100,
    });
    expect(page.list).toHaveLength(70);
    expect(
      page.list.every((item) => item.match?.snippet === '读取会话文件'),
    ).toBe(true);
    expect(message.findMany).toHaveBeenCalledTimes(2);
    expect(message.findMany.mock.calls[0][0].omit.parts).toBe(true);
    expect(db.messageFile.findMany).not.toHaveBeenCalled();
    expect(files.load).not.toHaveBeenCalled();
  });

  it('locates only a message of the locked conversation and continues paging backwards', async () => {
    message.findFirst.mockResolvedValueOnce({ sequence: 42 });
    message.findMany.mockResolvedValueOnce([
      { ...answer, sequence: 42, content: 'selected' },
      { ...answer, sequence: 41, content: 'previous' },
    ]);
    const query = {
      partsVersion: '1' as const,
      limit: 1,
      locateMessageId: answer.id,
    };
    const page = await service.listMessages(1, id, query);
    expect(message.findFirst).toHaveBeenCalledWith({
      where: { id: answer.id, conversationId: id },
      select: { sequence: true },
    });
    expect(message.findMany.mock.calls[0][0].where.sequence).toEqual({
      lte: 42,
    });
    expect(page.list[0].parts?.[0]).toMatchObject({
      type: 'markdown',
      text: 'selected',
    });
    expect(page.nextCursor).toBeTruthy();
    await expect(service.listMessages(1, id, query)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });
  });

  it('takes a descending page then returns it in ascending order without the sentinel', async () => {
    message.findMany.mockResolvedValueOnce(
      [4, 3, 2].map((sequence) => ({
        ...answer,
        sequence,
        content: String(sequence),
      })),
    );
    const page = messageListSchema.parse(
      await service.listMessages(1, id, { limit: 2 }),
    );
    expect(page.list.map((item) => item.content)).toEqual(['3', '4']);
    assert(page.nextCursor);
    await service.listMessages(1, id, { limit: 2, cursor: page.nextCursor });
    expect(message.findMany).toHaveBeenLastCalledWith({
      where: { conversationId: id, sequence: { lt: 3 } },
      include: {
        ...withSkillUse,
        messageFiles: {
          orderBy: { position: 'asc' },
          select: {
            position: true,
            cloudFile: {
              select: { id: true, name: true, kind: true, sizeBytes: true },
            },
          },
        },
      },
      take: 3,
      orderBy: { sequence: 'desc' },
    });
    await expect(
      service.listConversations(1, { cursor: page.nextCursor }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    db.$queryRaw.mockResolvedValue([{ ...row, id: randomUUID() }]);
    await expect(
      service.listMessages(1, id, { cursor: page.nextCursor }),
    ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
  });

  it('uses both sort keys for tied conversation timestamps and rejects a foreign cursor', async () => {
    db.$queryRaw.mockResolvedValue([row, { ...row, id: randomUUID() }]);
    const { nextCursor } = await service.listConversations(1, { limit: 1 });
    assert(nextCursor);
    await service.listConversations(1, { cursor: nextCursor, search: '  ' });
    const [, owner, boundary, match, limit] = db.$queryRaw.mock.calls[1];
    expect([owner, boundary.values, match.values, limit]).toEqual([
      1,
      [false, previous, id],
      [],
      21,
    ]);
    for (const cursor of [nextCursor, 'invalid!', nextCursor + '=']) {
      await expect(
        service.listConversations(2, { cursor }),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    }
  });

  it('binds the trimmed literal search and pin time to a bounded page cursor', async () => {
    db.$queryRaw.mockResolvedValue([
      { ...row, pinnedAt: now },
      { ...row, id: randomUUID() },
    ]);
    const term = '中文%_\\Ab';
    const page = conversationListSchema.parse(
      await service.listConversations(1, {
        search: ' ' + term + ' ',
        limit: 1,
      }),
    );
    expect(page.list).toHaveLength(1);
    expect(page.list[0].modelId).toBe(reference.id);
    expect(db.$queryRaw.mock.calls[0][0].join('?')).toContain(
      'model_id AS "modelId"',
    );
    expect(resolveModel).not.toHaveBeenCalled();
    const cursor = page.nextCursor;
    assert(cursor);
    await service.listConversations(1, { search: term, cursor, limit: 1 });
    const [, owner, boundary, match, limit] = db.$queryRaw.mock.calls[1];
    expect([owner, boundary.values, match.values, limit]).toEqual([
      1,
      [true, now, id],
      [term, term],
      2,
    ]);
    for (const search of ['', 'other']) {
      await expect(
        service.listConversations(1, { search, cursor }),
      ).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAMS });
    }
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(message.findMany).not.toHaveBeenCalled();
  });

  describe('resumeGeneration', () => {
    const session = { active: vi.fn() };
    const skillService = {
      getActivatedSkill: vi.fn(),
      canUseSkillTool: vi.fn(),
    };
    const serviceWithSessions = () =>
      new ConversationService(
        db as unknown as PrismaService,
        { resolveModel } as unknown as ModelCatalogService,
        skillService as unknown as SkillService,
        {} as CheckpointService,
        undefined,
        undefined,
        undefined,
        session as unknown as AuthSessionLifecycle,
      );
    const trusted = (overrides: Record<string, unknown> = {}) => ({
      login: { userId: 2, sessionId: randomUUID() },
      signal: new AbortController().signal,
      runOwner: randomUUID(),
      ...overrides,
    });
    const assistant = { ...answer, content: '合成回答', modelId: reference.id };
    const parent = {
      id: question.id,
      content: question.content,
      role: 'user',
      status: 'completed',
      sequence: 1,
      conversationId: id,
      attachmentMeta: null,
      requestedMcp: null,
    };
    const latest = {
      ...assistant,
      modelId: reference.id,
      sequence: 2,
      createdAt: now,
      updatedAt: now,
      toolHistory: null,
      mcpHistoryHash: null,
      activities: null,
      skillUse: null,
      parent,
    };
    const expected = { reference, previousAssistantId: null };
    beforeEach(() => {
      session.active.mockResolvedValue(true);
      message.findFirst.mockResolvedValue(latest);
    });

    it('continues the original answer from its exact persisted prefix and active lease', async () => {
      const ctx = trusted();
      message.findFirst
        .mockResolvedValueOnce({ ...latest, skillUse })
        .mockResolvedValueOnce(null);
      const result = await serviceWithSessions().resumeGeneration(
        2,
        id,
        answer.id,
        expected,
        ctx,
      );
      expect(result.message).toMatchObject({
        id: answer.id,
        content: latest.content,
      });
      expect(result.skillActivated).toBe(true);
      expect(skillService.getActivatedSkill).toHaveBeenCalledWith(
        { userId: 2, conversationId: id, assistantId: answer.id },
        { id: skill.id, version: skill.version },
      );
      expect(message.create).not.toHaveBeenCalled();
      await expect(
        result.verifyResumeCalls([], ctx.signal),
      ).resolves.toBeUndefined();
      expect(await result.checkpoint('lost prefix')).toBe(false);
      expect(await result.finish('failed', '')).toBe(false);
      expect(db.$executeRaw).not.toHaveBeenCalled();
      db.$executeRaw.mockResolvedValue(1);
      expect(await result.checkpoint(latest.content + '继续')).toBe(true);
      const values = db.$executeRaw.mock.calls[0];
      expect(values).toContain(latest.content);
      const fence = values.at(-1);
      expect(fence.text).toContain('cloud_turn_jobs');
      expect(fence.text).toContain('stop_requested');
      expect(fence.values).toContain(ctx.runOwner);
      expect(await result.finish('stopped', latest.content + '继续')).toBe(
        true,
      );
      expect(db.$executeRaw.mock.calls[1].at(-1).text).not.toContain(
        'stop_requested',
      );
    });

    it('rejects revoked logins, stale branches, changed models and unsafe inputs', async () => {
      const service = serviceWithSessions();
      const resume = (ctx = trusted()) =>
        service.resumeGeneration(2, id, answer.id, expected, ctx);
      await expect(
        resume(trusted({ login: { userId: 1, sessionId: randomUUID() } })),
      ).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN });
      session.active.mockResolvedValueOnce(false);
      await expect(resume()).rejects.toThrow();
      resolveModel.mockResolvedValueOnce({ ...reference, modelKey: 'other' });
      await expect(resume()).rejects.toThrow();
      message.findFirst
        .mockResolvedValueOnce(latest)
        .mockResolvedValueOnce({ id: randomUUID() });
      await expect(resume()).rejects.toThrow();
      message.findFirst.mockResolvedValueOnce({
        ...latest,
        parent: { ...parent, attachmentMeta: {} },
      });
      await expect(resume()).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
      });
      message.findFirst.mockResolvedValueOnce({
        ...latest,
        activities: [
          {
            offset: 0,
            part: {
              type: 'data-activity',
              id: randomUUID(),
              data: { kind: 'tool', name: 'Echo', status: 'running' },
            },
          },
        ],
      });
      await expect(resume()).rejects.toThrow();
      expect(message.create).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
    });
  });
});

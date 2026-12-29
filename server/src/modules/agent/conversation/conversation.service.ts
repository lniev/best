import { isDeepStrictEqual } from 'node:util';
import { cloudMessageParts } from '@best/message-core';
import {
  ErrorCode,
  cloudGeneratedFileSchema,
  isChatActivityActive,
  sendMessageSchema,
  type ChatActivityEntry,
  type ChatMessage,
  type CloudAttachment,
  type CloudGeneratedFile,
  type Conversation as ConversationDto,
  type ConversationQueryDto,
  type MessageQueryDto,
  type SendMessageDto,
  type SendPluginMessage,
  type McpSelection,
  type UpdateConversationDto,
} from '@best/contracts';
import { PluginReadBindingService } from '../plugin/plugin-read-binding.service.js';
import { PluginReadRegistry } from '../plugin/plugin-read-registry.js';
import { PluginPackageStorage } from '../plugin/storage/plugin-package.storage.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import { admitPluginTurn } from './plugin-chat-admission.js';
import { attachmentRequestDigest, readAttachmentMeta } from './attachments.js';
import {
  matchesAttachments,
  restoreMessageFiles,
  saveMessageFiles,
} from './message-files.js';
import { CloudFileService } from '../files/cloud-file.service.js';
import {
  partSearchCandidates,
  questionSnapshot,
  searchParts,
  visibleParts,
} from './message-parts.js';
import { createTurnFiles } from '../files/turn-files.js';
import { publishGeneratedFiles } from '../files/publish-files.js';
import {
  isPluginTurn,
  readPluginProof,
  readEnvelope,
} from './plugin-chat-proof.js';
import {
  pluginHistory,
  type HistoryServices,
  type PluginTextAccess,
  type PluginTurnAuthority,
  type ModelTarget,
} from './plugin-history.js';
import {
  needsReview,
  retryDigest,
  retryFields,
  retryStillCurrent,
  reviewRetry,
} from './mcp-retry.js';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  type Conversation,
  type Message,
  Prisma,
} from '../../../generated/prisma/client.js';
import {
  ModelCatalogService,
  type ModelReference,
} from '../../admin/model/model-catalog.service.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import { McpCatalogService } from '../mcp/catalog/index.js';
import {
  admitMcp,
  mcpHistoryAccess,
  requestedMcp,
  turnBinding,
  type TurnContext,
} from './mcp-turn.js';
import { CheckpointService } from '../checkpoint/checkpoint.service.js';
import { displayAnswer } from '../chat/chat-parts.js';
import { parseActivities } from './activity-snapshot.js';
import type { AgentHistory } from '../runtime/deep-agent.service.js';
import {
  activeSkill,
  requestedSkill,
  type SkillAttempt,
  type SkillRef,
  SkillService,
  withSkillUse,
} from '../skill/skill.service.js';
import { ReadToolRegistry } from '../tool/read-gateway.js';
import {
  conversationBoundary,
  encodeCursor,
  messageBoundary,
} from './conversation-cursor.js';
import {
  HISTORY_ACCESS,
  type HistoryAccess,
  historyReader,
  toolHistory,
} from './tool-history.js';
import {
  generationWriter,
  loadHistory,
  recoverStale,
  restoreHistory,
} from './generation.js';
import { originalModel, switchModel } from './turn-model.js';

type ConversationRow = Pick<
  Conversation,
  'id' | 'modelId' | 'title' | 'createdAt' | 'updatedAt' | 'pinnedAt'
>;

function publicConversation({
  id,
  modelId,
  title,
  createdAt,
  updatedAt,
  pinnedAt,
}: ConversationRow): ConversationDto {
  return {
    id,
    modelId,
    title,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    pinnedAt: pinnedAt?.toISOString() ?? null,
  };
}

type MessageFileRow = {
  position: number;
  cloudFile: { id: string; name: string; kind: string; sizeBytes: number };
};

type VisibleMessageRow = Omit<Message, 'parts' | 'requestedMcp'> &
  Partial<SkillAttempt> & {
    messageFiles?: MessageFileRow[];
    executionImages?: { id: string }[];
  };

function generatedFilesOf(
  row: VisibleMessageRow,
): CloudGeneratedFile[] | undefined {
  if (row.role !== 'assistant' || row.status !== 'completed') return undefined;
  const files: CloudGeneratedFile[] = [];
  for (const { cloudFile } of row.messageFiles ?? []) {
    if (cloudFile.kind !== 'text') continue;
    const { id, name, sizeBytes } = cloudFile;
    const file = cloudGeneratedFileSchema.safeParse({
      id,
      name,
      kind: 'text',
      sizeBytes,
    }).data;
    if (file && files.length < 10 && !files.some((item) => item.id === file.id))
      files.push(file);
  }
  return files.length ? files : undefined;
}

function publicMessage(row: VisibleMessageRow): ChatMessage {
  const attachments =
    row.role === 'user' && readAttachmentMeta(row.attachmentMeta);
  const skill =
    row.role === 'assistant' && row.skillUse
      ? activeSkill({ skillUse: row.skillUse })
      : null;
  const generatedFiles = generatedFilesOf(row);
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    ...(row.role === 'assistant' && row.modelId && { modelId: row.modelId }),
    content: row.content,
    status: row.status,
    parentId: row.parentId,
    clientMessageId: row.clientMessageId,
    ...(attachments && { attachmentNames: attachments.names }),
    ...(skill && { skill }),
    ...(generatedFiles && { generatedFiles }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const withGeneratedFiles = {
  messageFiles: {
    orderBy: { position: 'asc' },
    select: {
      position: true,
      cloudFile: {
        select: { id: true, name: true, kind: true, sizeBytes: true },
      },
    },
  },
} as const;

const withVisibleResources = {
  ...withGeneratedFiles,
  executionImages: { select: { id: true } },
} as const;

const withAttemptDetails = {
  parent: {
    select: {
      id: true,
      content: true,
      requestedMcp: true,
      attachmentMeta: true,
    },
  },
  ...withSkillUse,
} as const;

export class SkillUnavailableException extends BusinessException {
  constructor() {
    super(ErrorCode.CONFLICT);
  }
}

export class AttachmentsRequiredException extends BusinessException {
  constructor() {
    super(ErrorCode.CONFLICT);
  }
}

export type SkillSelection =
  | { mode: 'auto'; content: string }
  | { mode: 'fixed'; skill: SkillRef; automatic: boolean }
  | { mode: 'none' };

// Hold the same lock through admission, history recovery or a metadata change.
// A waiter must recheck deleted_at before it can read or write any messages.
async function lockConversation(
  tx: Prisma.TransactionClient,
  userId: number,
  id: string,
) {
  const [row] = await tx.$queryRaw<
    (ConversationRow & { now: Date; creationModelId: string | null })[]
  >`
    SELECT id, model_id AS "modelId", creation_model_id AS "creationModelId",
           title, created_at AS "createdAt", updated_at AS "updatedAt",
           pinned_at AS "pinnedAt", clock_timestamp() AS now
    FROM conversations
    WHERE id = ${id}::uuid AND user_id = ${userId} AND deleted_at IS NULL
    FOR UPDATE
  `;
  if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
  return row;
}

@Injectable()
export class ConversationService {
  private readonly logger = new Logger(ConversationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: ModelCatalogService,
    private readonly skills: SkillService,
    private readonly checkpoints: CheckpointService,
    @Optional()
    @Inject(HISTORY_ACCESS)
    private readonly historyAccess?: HistoryAccess,
    @Optional()
    @Inject(ReadToolRegistry)
    private readonly registry?: ReadToolRegistry,
    @Optional()
    @Inject(McpCatalogService)
    private readonly mcp?: McpCatalogService,
    @Optional()
    @Inject(AuthSessionLifecycle)
    private readonly sessions?: AuthSessionLifecycle,
    @Optional()
    @Inject(PluginReadBindingService)
    private readonly bindings?: PluginReadBindingService,
    @Optional()
    @Inject(PluginPackageStorage)
    private readonly storage?: PluginPackageStorage,
    @Optional()
    @Inject(PluginReadRegistry)
    private readonly pluginRegistry?: PluginReadRegistry,
    @Inject(CloudFileService)
    private readonly files?: CloudFileService,
  ) {}

  async createConversation(
    userId: number,
    clientConversationId: string,
    modelId?: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const where = {
        userId_clientConversationId: { userId, clientConversationId },
      };
      // A replay reads the original binding, even if the default has changed.
      let row = await tx.conversation.findUnique({ where });
      if (!row) {
        const model = await this.catalog.resolveModel(tx, userId, modelId);
        await tx.conversation.createMany({
          data: [{ userId, clientConversationId, modelId: model.id }],
          skipDuplicates: true,
        });
        // A concurrent creator may have won the unique key.
        row = await tx.conversation.findUnique({ where });
      }
      if (!row || row.deletedAt) {
        throw new BusinessException(ErrorCode.NOT_FOUND);
      }
      if (
        modelId !== undefined &&
        originalModel(row) !== modelId.toLowerCase()
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      return publicConversation(row);
    });
  }

  async getConversation(userId: number, id: string): Promise<ConversationDto> {
    const row = await this.prisma.conversation.findUnique({
      where: { id, userId, deletedAt: null },
    });
    if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
    return publicConversation(row);
  }

  async listConversations(
    userId: number,
    {
      cursor,
      limit = 20,
      search = '',
      partsVersion,
    }: Partial<ConversationQueryDto>,
    login?: AuthLogin,
  ) {
    const term = search.trim();
    let boundary =
      cursor === undefined
        ? Prisma.empty
        : conversationBoundary(userId, term, cursor);
    const reader = this.displayReader(userId, login);
    // Include protected candidates regardless of the term, so even the
    // authorization requests cannot reveal which protected texts matched.
    const richSearch = partsVersion === '1' && !!term;
    const match = richSearch
      ? partSearchCandidates(userId, term)
      : term
        ? Prisma.sql`
      CROSS JOIN LATERAL (
        SELECT CASE WHEN bool_or(tool_history IS NULL AND activities IS NULL) THEN NULL
               ELSE jsonb_agg(jsonb_build_object('id', id, 'proof', tool_history, 'marker', mcp_history_hash, 'activities', activities, 'status', status, 'matched', matched, 'content', protected_content))
               END AS proofs
        FROM (
          SELECT m.id, m.tool_history, m.mcp_history_hash, m.activities, m.status,
             CASE WHEN m.tool_history ->> 'version' = '3' THEN m.content END AS protected_content, (strpos(lower(c.title), lower(${term})) > 0
              OR strpos(lower(m.content), lower(${term})) > 0) AS matched
          FROM messages m WHERE m.conversation_id = c.id
        ) candidates
        WHERE matched OR tool_history IS NOT NULL OR activities IS NOT NULL
        HAVING count(*) > 0
      ) hits`
        : Prisma.empty;
    const cursorFor = (row: ConversationRow) =>
      encodeCursor(
        userId,
        term,
        row.pinnedAt !== null,
        (row.pinnedAt ?? row.updatedAt).toISOString(),
        row.id,
      );
    const rows: ConversationRow[] = [];
    const matchedIds = new Map<string, string[]>();
    const snippets = new Map<string, NonNullable<ConversationDto['match']>>();
    while (rows.length <= limit) {
      const page = await this.prisma.$queryRaw<
        (ConversationRow & {
          candidates?: string[];
          proofs?:
            | {
                id: string;
                proof: unknown;
                content?: string;
                marker: string | null;
                activities: unknown;
                status: Message['status'];
                matched: boolean;
              }[]
            | null;
        })[]
      >`
        SELECT * FROM (
          SELECT id, model_id AS "modelId", title, created_at AS "createdAt", updated_at AS "updatedAt",
                 pinned_at AS "pinnedAt"
          FROM conversations c
          WHERE user_id = ${userId} AND deleted_at IS NULL ${boundary}
            AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=c.id)
        ) c ${match}
        ORDER BY ("pinnedAt" IS NOT NULL) DESC, COALESCE("pinnedAt","updatedAt") DESC, id DESC
        LIMIT ${limit + 1}
      `;
      // Fetch only IDs in the prefilter. Snippets must come from the same
      // checked projection as history, never from raw JSON or a search index.
      const visibleIds = new Set<string>();
      if (richSearch) {
        const candidates = [
          ...new Set(page.flatMap((row) => row.candidates ?? [])),
        ];
        for (let start = 0; start < candidates.length; start += 64) {
          const messages = await this.prisma.message.findMany({
            where: {
              id: { in: candidates.slice(start, start + 64) },
              conversation: { userId, deletedAt: null },
            },
            include: withGeneratedFiles,
            omit: { parts: true, requestedMcp: true },
          });
          await Promise.all(
            messages.map(async (message) => {
              const visible = await this.visibleMessage(
                reader,
                message,
                undefined,
                userId,
                undefined,
                'search',
              );
              if (visible.redacted) return;
              visibleIds.add(message.id);
              const result = searchParts(
                message.id,
                cloudMessageParts(visible),
                term,
              );
              if (result) snippets.set(message.id, result);
            }),
          );
        }
      }
      const visible = await Promise.all(
        page.map(async (row) => {
          if (row.candidates) {
            const title = row.title.toLowerCase().includes(term.toLowerCase());
            const hits = row.candidates.filter(
              (id) => snippets.has(id) || (title && visibleIds.has(id)),
            );
            matchedIds.set(row.id, hits);
            return hits.length > 0;
          }
          if (!row.proofs) return true;
          const allowed = await Promise.all(
            row.proofs.map(
              async ({ id, proof, marker, activities, status, content }) => {
                const snapshot = parseActivities(
                  id,
                  activities,
                  undefined,
                  status,
                );
                return (
                  snapshot &&
                  reader.read(row.id, id, proof, snapshot, marker, content)
                );
              },
            ),
          );
          const hits = row.proofs.filter(
            ({ matched }, i) => matched && allowed[i],
          );
          if (hits.length)
            matchedIds.set(
              row.id,
              hits.map((hit) => hit.id),
            );
          return !!hits.length;
        }),
      );
      rows.push(...page.filter((_, i) => visible[i]));
      if (page.length <= limit || rows.length > limit) break;
      boundary = conversationBoundary(userId, term, cursorFor(page[limit]));
    }
    const revoked = await reader.revoked();
    const authorized = rows.filter(
      (row) => matchedIds.get(row.id)?.some((id) => !revoked.has(id)) ?? true,
    );
    return {
      list: authorized.slice(0, limit).map((row) => {
        const first = matchedIds
          .get(row.id)
          ?.find((id) => !revoked.has(id) && snippets.has(id));
        const hit = first && snippets.get(first);
        return { ...publicConversation(row), ...(hit && { match: hit }) };
      }),
      nextCursor:
        authorized.length > limit ? cursorFor(authorized[limit - 1]) : null,
    };
  }

  async updateConversation(
    userId: number,
    id: string,
    input: UpdateConversationDto,
  ): Promise<ConversationDto> {
    return this.prisma.$transaction(async (tx) => {
      const row = await lockConversation(tx, userId, id);
      if ('pinned' in input && input.pinned === (row.pinnedAt !== null)) {
        return publicConversation(row);
      }
      const change =
        'title' in input
          ? { title: input.title }
          : { pinnedAt: input.pinned ? row.now : null };
      const updated = await tx.conversation.update({
        where: { id: row.id, userId, deletedAt: null },
        // Override @updatedAt so only a question or retry advances recency.
        data: { ...change, updatedAt: row.updatedAt },
      });
      return publicConversation(updated);
    });
  }

  async deleteConversation(userId: number, id: string): Promise<void> {
    const conversationId = await this.prisma.$transaction(async (tx) => {
      const row = await lockConversation(tx, userId, id);
      await recoverStale(tx, row.id);
      const active = await tx.message.findFirst({
        where: { conversationId: row.id, status: 'generating' },
        select: { id: true },
      });
      if (active) throw new BusinessException(ErrorCode.CONFLICT);
      await tx.conversation.update({
        where: { id: row.id, userId, deletedAt: null },
        data: { deletedAt: row.now, updatedAt: row.updatedAt },
      });
      await tx.executionImage.deleteMany({
        where: { userId, conversationId: row.id },
      });
      return row.id;
    });
    // The tombstone must be durable even if the framework store is down.
    try {
      await this.checkpoints.deleteThread({ userId, conversationId });
    } catch {
      this.logger.warn('Checkpoint cleanup pending for a deleted conversation');
    }
  }

  async listMessages(
    userId: number,
    id: string,
    {
      cursor,
      limit = 20,
      partsVersion,
      locateMessageId,
    }: Partial<MessageQueryDto>,
    login?: AuthLogin,
  ) {
    const page = await this.prisma.$transaction(async (tx) => {
      const conversation = await lockConversation(tx, userId, id);
      const { id: conversationId } = conversation;
      const target =
        locateMessageId &&
        (await tx.message.findFirst({
          where: { id: locateMessageId, conversationId },
          select: { sequence: true },
        }));
      if (locateMessageId && !target)
        throw new BusinessException(ErrorCode.NOT_FOUND);
      const boundary = target
        ? { sequence: { lte: target.sequence } }
        : cursor !== undefined &&
          messageBoundary(userId, conversationId, cursor);
      await recoverStale(tx, conversationId);
      const rows = await tx.message.findMany({
        where: { conversationId, ...boundary },
        include: {
          ...withSkillUse,
          ...(partsVersion === '1' ? withVisibleResources : withGeneratedFiles),
        },
        orderBy: { sequence: 'desc' },
        take: limit + 1,
      });
      return {
        list: rows
          .slice(0, limit)
          .reverse()
          .map((row) =>
            row.role === 'assistant' && !row.modelId
              ? { ...row, modelId: originalModel(conversation) }
              : row,
          ),
        nextCursor:
          rows.length > limit
            ? encodeCursor(userId, conversationId, rows[limit - 1].sequence)
            : null,
      };
    });
    const reader = this.displayReader(userId, login);
    const list = await Promise.all(
      page.list.map((row) =>
        this.visibleMessage(
          reader,
          row,
          !cursor && !locateMessageId && row === page.list.at(-1)
            ? login
            : undefined,
          userId,
        ),
      ),
    );
    const revoked = await reader.revoked();
    return {
      ...page,
      list: list.map((message, index) => {
        if (!revoked.has(message.id))
          return partsVersion === '1'
            ? visibleParts(message, page.list[index]!)
            : message;
        const hidden = displayAnswer(message, false);
        delete hidden.skill;
        return hidden;
      }),
    };
  }

  private displayReader(
    userId: number,
    login?: AuthLogin,
    signal = new AbortController().signal,
  ) {
    const context = login && { login: Object.freeze({ ...login }), signal };
    return historyReader(
      userId,
      this.skills,
      this.historyAccess,
      this.registry,
      { kind: 'display' },
      signal,
      mcpHistoryAccess(
        this.prisma,
        this.catalog,
        this.mcp,
        this.sessions,
        context,
      ),
      this.pluginReader(userId, login, signal),
    );
  }

  private reviewRetry(
    userId: number,
    conversationId: string,
    assistantId: string,
    login?: AuthLogin,
    signal?: AbortSignal,
  ) {
    if (!login || login.userId !== userId || !this.mcp || !this.sessions)
      return;
    return reviewRetry(
      {
        db: this.prisma,
        models: this.catalog,
        sessions: this.sessions,
        catalog: this.mcp,
        reader: this.displayReader(userId, login, signal),
      },
      login,
      conversationId,
      assistantId,
      signal,
    );
  }

  private async visibleMessage(
    reader: ReturnType<typeof historyReader>,
    row: VisibleMessageRow,
    login: AuthLogin | undefined,
    userId: number,
    signal?: AbortSignal,
    purpose: 'history' | 'search' = 'history',
  ) {
    const message = publicMessage(row);
    if (row.role !== 'assistant') return message;
    const entries = parseActivities(
      row.id,
      row.activities,
      row.content,
      row.status,
    );
    if (
      !entries ||
      !(await reader.read(
        row.conversationId,
        row.id,
        row.toolHistory,
        entries,
        row.mcpHistoryHash,
        row.content,
      ))
    ) {
      const hidden = displayAnswer(message, false);
      if (isPluginTurn(row.toolHistory)) {
        delete hidden.skill;
        return hidden;
      }
      if (
        login &&
        (row.status === 'stopped' || row.status === 'failed') &&
        entries?.some((entry) => entry.part.data.kind === 'mcp') &&
        (
          await this.reviewRetry(
            userId,
            row.conversationId,
            row.id,
            login,
            signal,
          )
        )?.pending
      ) {
        hidden.retryable = true;
      }
      return hidden;
    }
    // Image references are never searched. Strip them after the full
    // provenance check so no image lookup is needed per candidate.
    if (purpose === 'search') {
      for (const {
        part: { data },
      } of entries) {
        if (data.kind === 'tool') delete data.executionImageIds;
      }
      if (entries.length) message.activities = entries;
      return displayAnswer(message, true);
    }
    const readActivities = entries.flatMap((entry) => {
      const data = entry.part.data;
      return data.kind === 'tool' &&
        data.name === '读取会话文件' &&
        data.status === 'completed'
        ? [data]
        : [];
    });
    if (row.executionImages) {
      const owned = new Set(row.executionImages.map((image) => image.id));
      for (const {
        part: { data },
      } of entries) {
        if (
          data.kind !== 'tool' ||
          !data.executionImageIds ||
          readActivities.includes(data)
        )
          continue;
        const ids = data.executionImageIds.filter((id) => owned.has(id));
        if (ids.length) data.executionImageIds = ids;
        else delete data.executionImageIds;
      }
    }
    const candidateIds = [
      ...new Set(
        readActivities.flatMap((data) => data.executionImageIds ?? []),
      ),
    ];
    if (candidateIds.length) {
      const visibleFiles = await this.prisma.messageFile.findMany({
        where: {
          userId,
          conversationId: row.conversationId,
          fileId: { in: candidateIds },
          conversation: { deletedAt: null },
          cloudFile: { kind: 'image' },
          message: {
            role: 'user',
            status: 'completed',
            sequence: { lt: row.sequence },
          },
        },
        select: { fileId: true },
      });
      const visibleIds = new Set(visibleFiles.map((file) => file.fileId));
      for (const data of readActivities) {
        if (!data.executionImageIds) continue;
        const remaining = data.executionImageIds.filter((id) =>
          visibleIds.has(id),
        );
        if (remaining.length) data.executionImageIds = remaining;
        else delete data.executionImageIds;
      }
    }
    if (entries.length) message.activities = entries;
    return displayAnswer(message, true);
  }

  // Resolves an image the viewer may show: either the screenshot attributed to
  // this assistant message, or a cloud image that the message actually read.
  // Image bytes never load for the execution-image branch, and rejections
  // carry no message content.
  async resolveExecutionImage(
    login: AuthLogin,
    messageId: string,
    imageId: string,
  ): Promise<
    'capture' | Extract<CloudAttachment, { kind: 'image' }> | undefined
  > {
    try {
      const row = await this.prisma.message.findFirst({
        where: {
          id: messageId,
          role: 'assistant',
          conversation: { userId: login.userId, deletedAt: null },
        },
        select: {
          id: true,
          conversationId: true,
          content: true,
          status: true,
          toolHistory: true,
          mcpHistoryHash: true,
          activities: true,
          sequence: true,
          executionImages: {
            where: { id: imageId, userId: login.userId },
            select: { id: true },
          },
        },
      });
      if (!row) return undefined;
      const reader = this.displayReader(login.userId, login);
      const entries = parseActivities(
        row.id,
        row.activities,
        row.content,
        row.status,
      );
      if (!entries) return undefined;
      if (
        !(await reader.read(
          row.conversationId,
          row.id,
          row.toolHistory,
          entries,
          row.mcpHistoryHash,
          row.content,
        ))
      )
        return undefined;
      if ((await reader.revoked()).has(row.id)) return undefined;
      // An attached screenshot row proves the image belongs to this message.
      if (row.executionImages.some((image) => image.id === imageId)) {
        if (row.status === 'generating') return 'capture';
        if (
          entries.some(
            ({ part }) =>
              part.data.kind === 'tool' &&
              (part.data.name === '操作电脑' ||
                part.data.name === '操作网页') &&
              part.data.executionImageIds?.includes(imageId) === true,
          )
        )
          return 'capture';
        return undefined;
      }
      // A cloud image is readable only after a completed file-read activity.
      // Tool activities are persisted before they are emitted over SSE.
      const readByCompletedActivity = entries.some(
        ({ part }) =>
          part.data.kind === 'tool' &&
          part.data.name === '读取会话文件' &&
          part.data.status === 'completed' &&
          part.data.executionImageIds?.includes(imageId) === true,
      );
      const files = this.files;
      if (!readByCompletedActivity || !files) return undefined;
      const loaded = await this.prisma.$transaction(async (tx) => {
        const linked = await tx.messageFile.findFirst({
          where: {
            userId: login.userId,
            conversationId: row.conversationId,
            fileId: imageId,
            conversation: { deletedAt: null },
            cloudFile: { kind: 'image' },
            message: {
              sequence: { lt: row.sequence },
              status: 'completed',
              role: 'user',
            },
          },
          select: { fileId: true },
        });
        if (!linked) return undefined;
        return files.load(tx, login.userId, [imageId]);
      });
      const file = loaded?.[0];
      return file?.kind === 'image' ? file : undefined;
    } catch {
      return undefined;
    }
  }

  async beginGeneration(
    userId: number,
    id: string,
    input: SendMessageDto,
    beforeStart: (reference: ModelReference) => void,
    trusted?: TurnContext,
    allowsText?: PluginTextAccess,
  ) {
    // Snapshot before the first await, including for non-HTTP callers.
    const parsed = sendMessageSchema.safeParse(input);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    input = parsed.data;
    const context = trusted && {
      login: Object.freeze({ ...trusted.login }),
      signal: trusted.signal,
      claim: trusted.claim,
      ...(trusted.runOwner && { runOwner: trusted.runOwner }),
    };
    const explicit = 'content' in input ? input.mcpSelection : undefined;
    const incoming = 'content' in input ? input.attachments : undefined;
    const refs = 'content' in input ? input.fileRefs : undefined;
    if ((incoming || refs) && (explicit || context?.claim))
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    // File access is bound to the live login, including reference-only sends.
    if (
      (incoming || refs) &&
      this.sessions &&
      (!context || context.login.userId !== userId || context.signal.aborted)
    )
      throw new BusinessException(ErrorCode.FORBIDDEN);
    const requestDigest = attachmentRequestDigest(incoming, refs);
    const reviewed =
      'retryOf' in input
        ? await this.reviewRetry(
            userId,
            id.toLowerCase(),
            input.retryOf.toLowerCase(),
            context?.login,
            context?.signal,
          )
        : undefined;
    const result = await this.prisma.$transaction(async (tx) => {
      const conversation = await lockConversation(tx, userId, id);
      const { id: conversationId, now } = conversation;
      await recoverStale(tx, conversationId);

      const { clientMessageId } = input;
      const retryOf = 'retryOf' in input ? input.retryOf.toLowerCase() : null;
      const requested =
        'skillId' in input
          ? { id: input.skillId.toLowerCase(), version: input.skillVersion }
          : null;
      const existing = await tx.message.findUnique({
        where: {
          conversationId_clientMessageId_role: {
            conversationId,
            clientMessageId,
            role: 'assistant',
          },
        },
        include: { ...withAttemptDetails, ...withGeneratedFiles },
      });
      if (existing) {
        const modelId = existing.modelId ?? originalModel(conversation);
        const original = requestedSkill(existing);
        if (isPluginTurn(existing.toolHistory)) {
          const envelope = readEnvelope(existing);
          // A legacy turn can inherit protected text, but never a V2 admission.
          if (!envelope || envelope.admission)
            throw new BusinessException(ErrorCode.CONFLICT);
        }
        if (
          existing.retryOf !== retryOf ||
          ('modelId' in input &&
            input.modelId !== undefined &&
            input.modelId.toLowerCase() !== modelId) ||
          ('content' in input &&
            (existing.parent?.content !== input.content ||
              !matchesAttachments(
                existing.parent?.attachmentMeta,
                requestDigest,
              ) ||
              JSON.stringify(requestedMcp(existing.parent?.requestedMcp)) !==
                JSON.stringify(explicit) ||
              original?.id !== requested?.id ||
              original?.version !== requested?.version))
        ) {
          throw new BusinessException(ErrorCode.CONFLICT);
        }
        return {
          kind: 'duplicate' as const,
          existing: { ...existing, modelId },
        };
      }

      const latestQuery = {
        where: { conversationId },
        orderBy: { sequence: 'desc' },
        select: { id: true, sequence: true, role: true, status: true },
      } as const;
      const retry = retryOf
        ? await tx.message.findFirst({
            ...latestQuery,
            select: retryFields,
          })
        : null;
      const latest = retryOf ? retry : await tx.message.findFirst(latestQuery);
      if (latest?.status === 'generating') {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      // An absent raw SQL projection must never select the current default.
      if (!conversation.modelId) {
        throw new BusinessException(ErrorCode.FORBIDDEN);
      }
      const modelId =
        'retryOf' in input
          ? (retry?.modelId ?? originalModel(conversation))
          : (input.modelId?.toLowerCase() ?? conversation.modelId);
      const reference = await this.catalog.resolveModel(tx, userId, modelId);
      // A per-turn generation option must not change the model binding used
      // to validate previously approved tool sources and retries.
      const turnReference: ModelReference =
        'reasoningEffort' in input && input.reasoningEffort
          ? { ...reference, reasoningEffort: input.reasoningEffort }
          : reference;
      if (reference.id !== modelId)
        throw new BusinessException(ErrorCode.FORBIDDEN);
      if (
        retryOf &&
        (!retry?.parent ||
          isPluginTurn(retry.toolHistory) ||
          retry.id !== retryOf ||
          (retry.status !== 'failed' && retry.status !== 'stopped'))
      ) {
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      if (retry?.parent?.attachmentMeta != null)
        throw new AttachmentsRequiredException();
      if (
        retry &&
        needsReview(retry) &&
        (context?.signal.aborted ||
          !(await retryStillCurrent(
            tx,
            retry,
            reference,
            context?.login,
            reviewed,
          )))
      )
        throw new BusinessException(ErrorCode.FORBIDDEN);
      const mcpSelection = retry
        ? requestedMcp(retry.parent?.requestedMcp)
        : explicit;
      if (mcpSelection && (!this.mcp || !this.sessions))
        throw new BusinessException(ErrorCode.FORBIDDEN);
      const local = await admitMcp(tx, userId, mcpSelection, context);
      const binding = turnBinding(userId, context, local);
      let sequence = (latest?.sequence ?? 0) + 1;
      const common = {
        conversationId,
        clientMessageId,
        createdAt: now,
        updatedAt: now,
      };
      let question: { id: string; content: string };
      let attachments: CloudAttachment[] | undefined;
      if ('content' in input) {
        beforeStart(turnReference);
        let saved: Awaited<ReturnType<typeof saveMessageFiles>> | undefined;
        if (incoming?.length || refs?.length) {
          saved = await saveMessageFiles(
            this.files!,
            tx,
            userId,
            incoming,
            refs,
            requestDigest,
          );
          attachments = saved.attachments;
        }
        question = await tx.message.create({
          data: {
            ...common,
            sequence: sequence++,
            role: 'user',
            ...(mcpSelection && { requestedMcp: mcpSelection }),
            ...(saved && { attachmentMeta: saved.meta }),
            ...questionSnapshot(input.content, saved),
            status: 'completed',
          },
          select: { id: true, content: true },
        });
        if (saved) {
          const linked = await tx.messageFile.createMany({
            data: saved.meta.fileIds.map((fileId, position) => ({
              messageId: question.id,
              conversationId,
              userId,
              fileId,
              position,
            })),
          });
          if (linked.count !== saved.meta.fileIds.length)
            throw new BusinessException(ErrorCode.CONFLICT);
        }
      } else {
        if (!retry?.parent) throw new BusinessException(ErrorCode.CONFLICT);
        beforeStart(turnReference);
        question = retry.parent;
      }
      const answer = await tx.message.create({
        data: {
          ...common,
          sequence,
          role: 'assistant',
          modelId,
          parentId: question.id,
          retryOf,
          content: '',
          parts: [],
          partsVersion: 1,
          status: 'generating',
        },
      });
      const selection = await this.bindSkill(
        tx,
        userId,
        answer.id,
        requested,
        retry,
        question.content,
      );
      // A failed or expired attempt can have newer graph writes than the
      // committed answer. Only a completed business row selects the branch.
      let previousAssistantId: string | null = null;
      if (latest?.role === 'assistant' && latest.status === 'completed') {
        previousAssistantId = latest.id;
      } else if (latest) {
        const previous = await tx.message.findFirst({
          where: { conversationId, role: 'assistant', status: 'completed' },
          orderBy: { sequence: 'desc' },
          select: { id: true },
        });
        previousAssistantId = previous?.id ?? null;
      }
      await tx.conversation.update({
        where: { id: conversationId, userId, deletedAt: null },
        data: {
          ...switchModel(conversation, modelId),
          updatedAt: now,
          ...(!latest &&
            conversation.title === '新对话' && {
              title: Array.from(question.content.trim().replace(/\s+/gu, ' '))
                .slice(0, 32)
                .join('')
                .trimEnd(),
            }),
        },
      });
      const { generation } = this.generationHistory(
        userId,
        answer,
        question,
        previousAssistantId,
        reference,
        binding,
        context,
        mcpSelection,
        allowsText,
      );
      return {
        kind: 'started' as const,
        ...(attachments !== undefined && { attachments }),
        ...(mcpSelection && { mcpSelection }),
        ...(context &&
          this.mcp &&
          this.sessions && { bindMcp: binding.bindMcp }),
        selection,
        reference: turnReference,
        message: publicMessage(answer),
        question: question.content,
        previousAssistantId,
        ...generation,
      };
    });
    if (result.kind === 'started') return result;
    const reader = this.displayReader(userId, context?.login, context?.signal);
    return {
      kind: 'duplicate' as const,
      message: await this.visibleMessage(
        reader,
        result.existing,
        context?.login,
        userId,
        context?.signal,
      ),
    };
  }

  async resumeGeneration(
    userId: number,
    conversationId: string,
    assistantId: string,
    expected: {
      reference: ModelReference;
      previousAssistantId: string | null;
    },
    trusted: TurnContext,
  ) {
    if (
      !this.sessions ||
      trusted.login.userId !== userId ||
      trusted.claim ||
      !trusted.runOwner
    )
      throw new BusinessException(ErrorCode.FORBIDDEN);
    // No device proof, attachment bytes or transient plugin tickets survive a restart.
    const bound = { ...expected.reference };
    const previousAssistantId = expected.previousAssistantId;
    const context: TurnContext = {
      login: Object.freeze({ ...trusted.login }),
      signal: trusted.signal,
      runOwner: trusted.runOwner,
    };
    if (!(await this.sessions.active(context.login, context.signal)))
      throw new BusinessException(ErrorCode.FORBIDDEN);
    const verified = await this.prisma.$transaction(async (tx) => {
      const conversation = await lockConversation(tx, userId, conversationId);
      context.signal.throwIfAborted();
      const latest = await tx.message.findFirst({
        where: { conversationId },
        orderBy: { sequence: 'desc' },
        include: {
          ...withSkillUse,
          parent: {
            select: {
              ...withAttemptDetails.parent.select,
              conversationId: true,
              role: true,
              status: true,
              sequence: true,
            },
          },
        },
      });
      if (
        !latest ||
        conversation.id !== conversationId ||
        latest.conversationId !== conversationId ||
        latest.id !== assistantId ||
        latest.role !== 'assistant' ||
        latest.status !== 'generating' ||
        !latest.parent ||
        latest.parent.role !== 'user' ||
        latest.parent.status !== 'completed' ||
        latest.parent.id !== latest.parentId ||
        latest.parent.conversationId !== conversationId ||
        latest.parent.sequence >= latest.sequence ||
        latest.modelId !== bound.id ||
        conversation.modelId !== bound.id
      )
        throw new BusinessException(ErrorCode.CONFLICT);
      if (isPluginTurn(latest.toolHistory))
        throw new BusinessException(ErrorCode.FORBIDDEN);
      const reference = await this.catalog.resolveModel(tx, userId, bound.id);
      if (
        reference.id !== bound.id ||
        reference.providerId !== bound.providerId ||
        reference.modelKey !== bound.modelKey ||
        reference.maxOutputTokens !== bound.maxOutputTokens
      )
        throw new BusinessException(ErrorCode.CONFLICT);
      const attachments = await restoreMessageFiles(
        this.files!,
        tx,
        userId,
        conversationId,
        latest.parent.id,
        latest.parent.attachmentMeta,
      );
      const previous = await tx.message.findFirst({
        where: { conversationId, role: 'assistant', status: 'completed' },
        orderBy: { sequence: 'desc' },
        select: { id: true },
      });
      if ((previous?.id ?? null) !== previousAssistantId)
        throw new BusinessException(ErrorCode.CONFLICT);
      const entries = parseActivities(
        latest.id,
        latest.activities,
        latest.content,
        latest.status,
      );
      if (
        !entries ||
        (latest.activities != null &&
          !isDeepStrictEqual(entries, latest.activities)) ||
        entries.some(
          ({ part }) =>
            isChatActivityActive(part.data) ||
            (part.data.kind === 'mcp' && part.data.connection === 'local'),
        )
      )
        throw new BusinessException(ErrorCode.CONFLICT);
      const question = latest.parent;
      const mcpSelection = requestedMcp(question.requestedMcp);
      if (mcpSelection !== undefined && !this.mcp)
        throw new BusinessException(ErrorCode.FORBIDDEN);
      const local = await admitMcp(tx, userId, mcpSelection, context);
      if (local.length) throw new BusinessException(ErrorCode.FORBIDDEN);
      const binding = turnBinding(userId, context, local);
      const skill = latest.skillUse;
      const selection: SkillSelection = skill
        ? {
            mode: 'fixed',
            skill: { id: skill.skillId, version: skill.version },
            automatic: !skill.manual,
          }
        : latest.retryOf
          ? { mode: 'none' }
          : { mode: 'auto', content: question.content };
      const turnReference: ModelReference = bound.reasoningEffort
        ? { ...reference, reasoningEffort: bound.reasoningEffort }
        : reference;
      return {
        answer: latest,
        question,
        reference,
        turnReference,
        entries,
        mcpSelection,
        binding,
        selection,
        skillActivated: skill?.activated === true,
        ...(attachments !== undefined && { attachments }),
      };
    });
    // Recheck the session after admission so a revoked login cannot resume.
    if (!(await this.sessions.active(context.login, context.signal)))
      throw new BusinessException(ErrorCode.FORBIDDEN);
    if (verified.skillActivated && verified.selection.mode === 'fixed') {
      await this.skills.getActivatedSkill(
        { userId, conversationId, assistantId },
        verified.selection.skill,
      );
    }
    context.signal.throwIfAborted();
    const { generation, verifyResumeCalls } = this.generationHistory(
      userId,
      verified.answer,
      verified.question,
      previousAssistantId,
      verified.reference,
      verified.binding,
      context,
      verified.mcpSelection,
      undefined,
      undefined,
      verified.entries,
    );
    const message = publicMessage(verified.answer);
    if (verified.entries.length) message.activities = verified.entries;
    return {
      kind: 'started' as const,
      ...(verified.mcpSelection && { mcpSelection: verified.mcpSelection }),
      ...(this.mcp && { bindMcp: verified.binding.bindMcp }),
      selection: verified.selection,
      reference: verified.turnReference,
      message,
      question: verified.question.content,
      previousAssistantId,
      skillActivated: verified.skillActivated,
      ...(verified.attachments !== undefined && {
        attachments: verified.attachments,
      }),
      verifyResumeCalls,
      ...generation,
    };
  }

  private pluginServices(): HistoryServices | undefined {
    if (
      !this.bindings ||
      !this.storage ||
      !this.pluginRegistry ||
      !this.sessions
    )
      return;
    return {
      db: this.prisma,
      models: this.catalog,
      bindings: this.bindings,
      storage: this.storage,
      registry: this.pluginRegistry,
      sessions: this.sessions,
    };
  }

  private pluginReader(
    userId: number,
    login: AuthLogin | undefined,
    signal: AbortSignal,
    target?: ModelTarget,
  ) {
    const services = this.pluginServices();
    if (!services || !login || login.userId !== userId) return;
    return pluginHistory(services, login, signal, target);
  }

  private generationHistory(
    userId: number,
    answer: Message,
    question: { id: string; content: string },
    previousAssistantId: string | null,
    reference: ModelReference,
    binding: ReturnType<typeof turnBinding>,
    context?: TurnContext,
    mcpSelection?: McpSelection,
    allowsText?: PluginTextAccess,
    plugin?: NonNullable<Parameters<typeof toolHistory>[4]>['plugin'],
    resume?: ChatActivityEntry[],
  ) {
    const { conversationId } = answer;
    const reader = (parent: AbortSignal) => {
      const bound = binding.current();
      const signal = bound ? AbortSignal.any([parent, bound.signal]) : parent;
      return historyReader(
        userId,
        this.skills,
        this.historyAccess,
        this.registry,
        { kind: 'model', reference },
        signal,
        mcpHistoryAccess(
          this.prisma,
          this.catalog,
          this.mcp,
          this.sessions,
          bound,
        ),
        this.pluginReader(userId, bound?.login, signal, {
          turn: { conversationId, assistantId: answer.id },
          reference,
          allowsText,
        }),
      );
    };
    const history = toolHistory(
      this.prisma,
      { userId, conversationId, assistantId: answer.id },
      reader,
      reference.id,
      {
        question: question.content,
        reference,
        signal: context?.signal ?? new AbortController().signal,
        runOwner: context?.runOwner,
        resume: resume
          ? {
              toolHistory: answer.toolHistory,
              mcpHistoryHash: answer.mcpHistoryHash,
              activities: resume,
            }
          : undefined,
        plugin,
      },
    );
    const callbacks: AgentHistory = {
      recordCall: history.recordCall,
      refresh: history.refresh,
      restore: (turns, signal) =>
        restoreHistory(
          this.prisma,
          userId,
          answer,
          question,
          previousAssistantId,
          { turns, reference, reader: reader(signal), history, signal },
        ),
    };

    const storage =
      !plugin &&
      context?.runOwner &&
      context.login.userId === userId &&
      !context.claim &&
      this.files
        ? this.files
        : undefined;
    let turnSignal: AbortSignal | undefined;
    const generation = {
      ...(storage && {
        openFiles: (signal: AbortSignal) => {
          turnSignal = signal;
          return createTurnFiles(
            this.prisma,
            storage,
            { userId, conversationId, assistantId: answer.id },
            signal,
          );
        },
      }),
      loadHistory: (signal = new AbortController().signal) =>
        loadHistory(
          this.prisma,
          userId,
          answer,
          question,
          previousAssistantId,
          { reference, reader: reader(signal), history, signal },
        ),
      history: callbacks,
      ...generationWriter(
        this.prisma,
        userId,
        answer.id,
        plugin
          ? undefined
          : (activityId, status) => {
              const login = binding.current()?.login;
              return (
                login &&
                retryDigest(
                  {
                    login,
                    conversationId,
                    assistantId: answer.id,
                    question,
                    reference,
                    selection: mcpSelection,
                  },
                  activityId,
                  status,
                )
              );
            },
        history,
        {
          runOwner: context?.runOwner,
          initial: resume
            ? {
                content: answer.content,
                activities: resume,
                revision: answer.revision,
              }
            : undefined,
          publish:
            storage && context
              ? (outputs, commit) => {
                  if (!turnSignal) throw new Error('File workspace not active');
                  return publishGeneratedFiles(
                    this.prisma,
                    storage,
                    {
                      userId,
                      sessionId: context.login.sessionId,
                      conversationId,
                      assistantId: answer.id,
                    },
                    outputs,
                    commit,
                    AbortSignal.any([turnSignal, context.signal]),
                  );
                }
              : undefined,
        },
      ),
    };

    return {
      generation,
      recordPluginCall: history.recordPluginCall,
      verifyResumeCalls: history.verifyResumeCalls,
    };
  }

  async beginPluginGeneration(
    session: PluginSession,
    id: string,
    input: SendPluginMessage,
    beforeStart: (reference: ModelReference) => void,
    trusted: TurnContext,
    authority: PluginTurnAuthority,
  ) {
    const services = this.pluginServices();
    if (
      !services ||
      !this.mcp ||
      !session ||
      !trusted ||
      typeof authority?.take !== 'function'
    )
      throw new BusinessException(ErrorCode.FORBIDDEN);
    trusted = {
      login: Object.freeze({ ...trusted.login }),
      signal: trusted.signal,
      claim: trusted.claim,
    };
    const { userId } = session;
    const result = await admitPluginTurn(
      { ...services, skills: this.skills, lockConversation, beforeStart },
      session,
      id,
      input,
      trusted,
    );
    if (result.kind === 'duplicate') {
      const row = await this.prisma.message.findFirst({
        where: {
          id: result.assistantId,
          role: 'assistant',
          conversationId: id,
          conversation: { userId, deletedAt: null },
        },
        include: {
          ...withSkillUse,
          conversation: { select: { modelId: true, creationModelId: true } },
        },
      });
      if (!row || !readPluginProof(row))
        throw new BusinessException(ErrorCode.CONFLICT);
      const reader = this.displayReader(userId, trusted.login, trusted.signal);
      const message = await this.visibleMessage(
        reader,
        { ...row, modelId: row.modelId ?? originalModel(row.conversation) },
        trusted.login,
        userId,
        trusted.signal,
      );
      await session.assertCurrent();
      if ((await reader.revoked()).has(row.id))
        throw new BusinessException(ErrorCode.FORBIDDEN);
      trusted.signal.throwIfAborted();
      return { kind: 'duplicate' as const, message };
    }
    const {
      answer,
      question,
      previousAssistantId,
      reference,
      selection,
      mcpSelection,
      select,
      bindMcp,
    } = result;
    const initial = readPluginProof(answer);
    if (!initial || initial.history)
      throw new BusinessException(ErrorCode.CONFLICT);
    const { generation, recordPluginCall } = this.generationHistory(
      userId,
      answer,
      question,
      previousAssistantId,
      reference,
      result,
      trusted,
      mcpSelection,
      authority.allowsText?.bind(authority),
      { initial, services, session, authority, select },
    );
    return {
      kind: 'started' as const,
      protocolVersion: 2 as const,
      pluginSelection: structuredClone(initial.admission.selection),
      select,
      recordPluginCall,
      bindMcp,
      selection,
      reference: structuredClone(reference),
      message: publicMessage(answer),
      question: question.content,
      previousAssistantId,
      ...(mcpSelection && { mcpSelection }),
      ...generation,
    };
  }

  private async bindSkill(
    tx: Prisma.TransactionClient,
    userId: number,
    assistantId: string,
    requested: SkillRef | null,
    retry: SkillAttempt | null,
    content: string,
  ): Promise<SkillSelection> {
    // A retry without a prior choice stays ordinary, even if the catalog grew.
    if (!requested && !retry?.skillUse) {
      return retry ? { mode: 'none' } : { mode: 'auto', content };
    }
    try {
      const bound = await this.skills.bindSelection(
        tx,
        userId,
        assistantId,
        requested,
        retry ?? undefined,
      );
      if (!bound) throw new SkillUnavailableException();
      return {
        mode: 'fixed',
        skill: { id: bound.id, version: bound.version },
        automatic: retry?.skillUse?.manual === false,
      };
    } catch (error) {
      if (
        error instanceof BusinessException &&
        error.code === ErrorCode.CONFLICT
      ) {
        throw new SkillUnavailableException();
      }
      throw error;
    }
  }
}

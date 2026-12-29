import { Injectable, Inject } from '@nestjs/common';
import { ErrorCode } from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { ConversationService } from '../conversation/conversation.service.js';
import { prepareImage } from './raster.js';

const USER_LOCK_KEY = 19319;
const MESSAGE_LIMIT = 24;
const MESSAGE_MAX_BYTES = 48 * 1024 * 1024;
const USER_MAX_BYTES = 1024 * 1024 * 1024;
const THUMBNAIL_MIME = 'image/webp';

@Injectable()
export class ExecutionImageService {
  constructor(
    private readonly db: PrismaService,
    @Inject(ConversationService)
    private readonly conversations: ConversationService,
  ) {}

  public async save(
    identity: { userId: number; conversationId: string; assistantId: string },
    image: { mimeType: string; data: string },
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted) return undefined;
    const prepared = await prepareImage(image);
    if (!prepared || signal.aborted) return undefined;
    try {
      return await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT 1::int AS locked FROM pg_advisory_xact_lock(${USER_LOCK_KEY}::int, ${identity.userId}::int)
        `;
        const [active] = await tx.$queryRaw<{ id: number }[]>`
          SELECT 1::int AS id FROM users WHERE id = ${identity.userId} AND is_active FOR SHARE
        `;
        if (!active) return undefined;
        const [scope] = await tx.$queryRaw<
          { conversationId: string; messageId: string }[]
        >`
          SELECT c.id AS "conversationId", m.id AS "messageId"
          FROM conversations c
          JOIN messages m
            ON m.conversation_id = c.id
          WHERE c.id = ${identity.conversationId}::uuid
            AND c.user_id = ${identity.userId}
            AND c.deleted_at IS NULL
            AND m.id = ${identity.assistantId}::uuid
            AND m.conversation_id = c.id
            AND m.role = 'assistant'
            AND m.status = 'generating'
          FOR UPDATE OF c, m
        `;
        if (!scope) return undefined;
        if (signal.aborted) return undefined;
        const [existing] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM execution_images
          WHERE message_id = ${scope.messageId}::uuid
            AND digest = ${prepared.digest}
          LIMIT 1
        `;
        if (existing) return existing.id;
        const [usage] = await tx.$queryRaw<
          { count: number; messageBytes: bigint; userBytes: bigint }[]
        >`
          SELECT
            COUNT(*) FILTER(WHERE message_id = ${scope.messageId}::uuid)::int AS count,
            COALESCE(SUM(size_bytes) FILTER(WHERE message_id = ${scope.messageId}::uuid), 0)::bigint AS "messageBytes",
            COALESCE(SUM(size_bytes), 0)::bigint AS "userBytes"
          FROM execution_images
          WHERE user_id = ${identity.userId}
        `;
        const sizeBytes = BigInt(prepared.sizeBytes);
        const count = usage?.count ?? 0;
        const messageBytes = BigInt(usage?.messageBytes ?? 0n);
        const userBytes = BigInt(usage?.userBytes ?? 0n);
        if (
          count >= MESSAGE_LIMIT ||
          messageBytes + sizeBytes > BigInt(MESSAGE_MAX_BYTES) ||
          userBytes + sizeBytes > BigInt(USER_MAX_BYTES)
        ) {
          return undefined;
        }
        if (signal.aborted) return undefined;
        const created = await tx.executionImage.create({
          data: {
            userId: identity.userId,
            conversationId: scope.conversationId,
            messageId: scope.messageId,
            digest: prepared.digest,
            mime: prepared.mime,
            original: new Uint8Array(prepared.original),
            thumbnail: new Uint8Array(prepared.thumbnail),
            sizeBytes: prepared.sizeBytes,
          },
          select: { id: true },
        });
        signal.throwIfAborted();
        return created.id;
      });
    } catch {
      // A screenshot is optional; a failed write must not abort the tool.
      return undefined;
    }
  }

  public async get(
    login: AuthLogin,
    messageId: string,
    imageId: string,
    variant: 'thumbnail' | 'original',
  ): Promise<{ dataUrl: string }> {
    try {
      const source = await this.conversations.resolveExecutionImage(
        login,
        messageId,
        imageId,
      );
      if (!source) throw new BusinessException(ErrorCode.NOT_FOUND);
      if (source !== 'capture') {
        if (source.kind !== 'image')
          throw new BusinessException(ErrorCode.NOT_FOUND);
        if (variant === 'original') return { dataUrl: source.data };
        const comma = source.data.indexOf(',');
        if (comma < 0) throw new BusinessException(ErrorCode.NOT_FOUND);
        const header = source.data.slice(0, comma);
        const encoded = source.data.slice(comma + 1);
        if (!header.startsWith('data:') || !header.endsWith(';base64'))
          throw new BusinessException(ErrorCode.NOT_FOUND);
        const mimeType = header.slice(5, -7);
        if (!encoded || /[^A-Za-z0-9+/=]/.test(encoded))
          throw new BusinessException(ErrorCode.NOT_FOUND);
        const prepared = await prepareImage({ mimeType, data: encoded });
        if (!prepared) throw new BusinessException(ErrorCode.NOT_FOUND);
        return {
          dataUrl: `data:${THUMBNAIL_MIME};base64,${prepared.thumbnail.toString('base64')}`,
        };
      }
      const where = {
        id: imageId,
        messageId,
        userId: login.userId,
        conversation: { deletedAt: null },
      };
      if (variant === 'thumbnail') {
        const row = await this.db.executionImage.findFirst({
          where,
          select: { thumbnail: true },
        });
        if (!row?.thumbnail) throw new BusinessException(ErrorCode.NOT_FOUND);
        return {
          dataUrl: `data:${THUMBNAIL_MIME};base64,${Buffer.from(row.thumbnail).toString('base64')}`,
        };
      }
      const row = await this.db.executionImage.findFirst({
        where,
        select: { original: true, mime: true },
      });
      if (!row?.original || !row.mime)
        throw new BusinessException(ErrorCode.NOT_FOUND);
      return {
        dataUrl: `data:${row.mime};base64,${Buffer.from(row.original).toString('base64')}`,
      };
    } catch {
      throw new BusinessException(ErrorCode.NOT_FOUND);
    }
  }
}

import {
  cloudAttachmentsSchema,
  ErrorCode,
  type CloudAttachment,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { cloudMessageParts } from '@best/message-core';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { CloudFileService } from './cloud-file.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireValidOwner(owner: {
  userId: number;
  sessionId: string;
  conversationId: string;
  assistantId: string;
}): {
  userId: number;
  sessionId: string;
  conversationId: string;
  assistantId: string;
} {
  if (
    !owner ||
    !Number.isSafeInteger(owner.userId) ||
    owner.userId <= 0 ||
    typeof owner.sessionId !== 'string' ||
    !UUID.test(owner.sessionId) ||
    typeof owner.conversationId !== 'string' ||
    !UUID.test(owner.conversationId) ||
    typeof owner.assistantId !== 'string' ||
    !UUID.test(owner.assistantId)
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return owner;
}

async function requireActiveSession(
  tx: Prisma.TransactionClient,
  userId: number,
  sessionId: string,
): Promise<void> {
  const [session] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM auth_sessions
    WHERE id = ${sessionId}::uuid AND user_id = ${userId}::int
      AND revoked_at IS NULL AND expires_at > clock_timestamp()
    FOR SHARE
  `;
  if (!session) throw new BusinessException(ErrorCode.UNAUTHORIZED);
  const [user] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM users
    WHERE id = ${userId}::int AND is_active
    FOR SHARE
  `;
  if (!user) throw new BusinessException(ErrorCode.UNAUTHORIZED);
}

export async function publishGeneratedFiles(
  db: PrismaService,
  files: CloudFileService,
  owner: {
    userId: number;
    sessionId: string;
    conversationId: string;
    assistantId: string;
  },
  outputs: readonly CloudAttachment[],
  commit: (tx: Prisma.TransactionClient) => Promise<boolean>,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  const bound = requireValidOwner(owner);
  const checked = cloudAttachmentsSchema.safeParse(outputs);
  if (
    !checked.success ||
    checked.data.some((item) => item.kind !== 'text') ||
    new Set(checked.data.map((item) => item.name)).size !== checked.data.length
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  const items = checked.data;
  signal.throwIfAborted();

  const published = await db.$transaction(async (tx) => {
    signal.throwIfAborted();
    await requireActiveSession(tx, bound.userId, bound.sessionId);
    signal.throwIfAborted();
    if ((await commit(tx)) !== true)
      throw new BusinessException(ErrorCode.CONFLICT);
    signal.throwIfAborted();
    const fileIds = await files.save(tx, bound.userId, items, 'generated');
    if (!Array.isArray(fileIds) || fileIds.length !== items.length)
      throw new BusinessException(ErrorCode.CONFLICT);
    const normalized = fileIds.map((id) =>
      typeof id === 'string' ? id.toLowerCase() : '',
    );
    if (
      normalized.some((id) => !UUID.test(id)) ||
      new Set(normalized).size !== normalized.length
    )
      throw new BusinessException(ErrorCode.CONFLICT);
    const linked = await tx.messageFile.createMany({
      data: normalized.map((fileId, position) => ({
        userId: bound.userId,
        conversationId: bound.conversationId,
        messageId: bound.assistantId,
        fileId,
        position,
      })),
    });
    if (linked.count !== normalized.length)
      throw new BusinessException(ErrorCode.CONFLICT);
    // The completion CAS, generated file IDs and their ordered parts become
    // visible together. The preceding CAS already advanced the revision.
    const parts = cloudMessageParts({
      id: bound.assistantId,
      content: '',
      generatedFiles: items.map((item, index) => {
        if (item.kind !== 'text')
          throw new BusinessException(ErrorCode.INVALID_PARAMS);
        return {
          id: normalized[index]!,
          name: item.name,
          sizeBytes: Buffer.byteLength(item.text),
        };
      }),
    });
    const updated = await tx.$executeRaw`
      UPDATE messages
      SET parts = parts || ${JSON.stringify(parts)}::jsonb
      WHERE id = ${bound.assistantId}::uuid AND conversation_id = ${bound.conversationId}::uuid
        AND role = 'assistant' AND status = 'completed' AND parts_version = 1
    `;
    if (updated !== 1) throw new BusinessException(ErrorCode.CONFLICT);
    signal.throwIfAborted();
    return true;
  });
  signal.throwIfAborted();
  return published;
}

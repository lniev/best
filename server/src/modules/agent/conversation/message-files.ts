import {
  cloudAttachmentsSchema,
  ErrorCode,
  type CloudAttachment,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { CloudFileService } from '../files/cloud-file.service.js';
import {
  attachmentMeta,
  attachmentRequestDigest,
  readAttachmentMeta,
} from './attachments.js';

type MessageFileMeta = {
  version: 2;
  digest: string;
  names: string[];
  fileIds: string[];
  requestDigest?: string;
};

export function matchesAttachments(
  raw: unknown,
  digest: string | undefined,
): boolean {
  const meta = readAttachmentMeta(raw);
  if (!meta) return digest === undefined;
  if (meta.version === 1) return meta.digest === digest;
  return (meta.requestDigest ?? meta.digest) === digest;
}

export async function saveMessageFiles(
  store: CloudFileService,
  tx: Prisma.TransactionClient,
  userId: number,
  items: CloudAttachment[] | undefined,
  refs: { fileId: string; index: number }[] | undefined,
  requestDigest: string | undefined,
): Promise<{ attachments: CloudAttachment[]; meta: MessageFileMeta }> {
  const original = [...(items ?? [])];
  let attachments = [...original];
  if (refs) {
    const loaded = await store.load(
      tx,
      userId,
      refs.map((ref) => ref.fileId),
    );
    if (loaded.length !== refs.length)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const ordered = refs
      .map((ref, i) => ({ index: ref.index, item: loaded[i]! }))
      .sort((a, b) => a.index - b.index);
    for (const { index, item } of ordered) {
      if (index < 0 || index > attachments.length)
        throw new BusinessException(ErrorCode.INVALID_PARAMS);
      attachments.splice(index, 0, item);
    }
  }
  const checked = cloudAttachmentsSchema.safeParse(attachments);
  if (!checked.success)
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  attachments = checked.data;
  const { digest, names } = attachmentMeta(attachments);
  const fileIds = await store.save(tx, userId, attachments);
  if (
    !Array.isArray(fileIds) ||
    fileIds.length !== attachments.length ||
    fileIds.some((id) => typeof id !== 'string')
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  if (refs) {
    const lowered = fileIds.map((id) => id.toLowerCase());
    for (const ref of refs) {
      if (ref.index < 0 || ref.index >= lowered.length)
        throw new BusinessException(ErrorCode.INVALID_PARAMS);
      if (lowered[ref.index] !== ref.fileId.toLowerCase())
        throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
  }
  const audited = refs
    ? (requestDigest ?? attachmentRequestDigest(original, refs))
    : undefined;
  return {
    attachments,
    meta: {
      version: 2,
      digest,
      names,
      fileIds,
      ...(audited ? { requestDigest: audited } : {}),
    },
  };
}

export async function restoreMessageFiles(
  store: CloudFileService,
  tx: Prisma.TransactionClient,
  userId: number,
  conversationId: string,
  messageId: string,
  raw: unknown,
): Promise<CloudAttachment[] | undefined> {
  if (raw == null) return undefined;
  const parsed = readAttachmentMeta(raw);
  if (!parsed) return undefined;
  if (parsed.version !== 2) throw new BusinessException(ErrorCode.CONFLICT);
  const meta = parsed;
  // The persistent association must match the historical snapshot exactly.
  const rows = await tx.messageFile.findMany({
    where: { userId, conversationId, messageId },
    orderBy: { position: 'asc' },
    select: { position: true, fileId: true },
  });
  if (
    rows.length !== meta.fileIds.length ||
    rows.some(
      (row, i) =>
        row.position !== i ||
        row.fileId.toLowerCase() !== meta.fileIds[i]!.toLowerCase(),
    )
  )
    throw new BusinessException(ErrorCode.CONFLICT);
  const loaded = await store.load(tx, userId, meta.fileIds);
  if (loaded.length !== meta.fileIds.length)
    throw new BusinessException(ErrorCode.CONFLICT);
  const checked = cloudAttachmentsSchema.safeParse(loaded);
  if (!checked.success)
    throw new BusinessException(ErrorCode.CONFLICT);
  const attachments = checked.data;
  let actual: { digest: string; names: string[] };
  try {
    actual = attachmentMeta(attachments);
  } catch {
    throw new BusinessException(ErrorCode.CONFLICT);
  }
  if (
    actual.digest !== meta.digest ||
    actual.names.length !== meta.names.length ||
    actual.names.some((name, i) => name !== meta.names[i])
  )
    throw new BusinessException(ErrorCode.CONFLICT);
  return attachments;
}

import { createHash } from 'node:crypto';
import {
  ErrorCode,
  localAttachmentNameSchema,
  type CloudAttachment,
} from '@best/contracts';
import { imageSize } from 'image-size';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';

const names = z.array(localAttachmentNameSchema).min(1).max(10);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

// v1: labels and a digest of the raw attachments only. Kept to validate
// raw attachment inputs and historical rows.
const metadata = z.strictObject({
  version: z.literal(1),
  names,
  digest,
});

// v2: the same labels and raw digest, plus the ordered file references of the
// request and an optional audited digest of the referenced input.
const metadataV2 = z
  .strictObject({
    version: z.literal(2),
    names,
    digest,
    fileIds: z.array(z.uuid()).min(1).max(10),
    requestDigest: digest.optional(),
  })
  .refine(({ names: list, fileIds }) => list.length === fileIds.length);

const versions = z.discriminatedUnion('version', [metadata, metadataV2]);

export function readAttachmentMeta(value: unknown) {
  if (value == null) return;
  const result = versions.safeParse(value);
  if (!result.success) throw new BusinessException(ErrorCode.CONFLICT);
  return result.data;
}

// Audited digest of the authorized input, without exposing contents: the v1
// digest when no file references exist, otherwise sha256 of the ordered
// JSON pair [items ?? [], refs].
export function attachmentRequestDigest(
  items: readonly CloudAttachment[] | undefined,
  refs: readonly { index: number; fileId: string }[] | undefined,
): string | undefined {
  if (!refs) return items && attachmentMeta(items).digest;
  return createHash('sha256')
    .update(JSON.stringify([items ?? [], refs]))
    .digest('hex');
}

// The DTO was cloned by sendMessageSchema. Check the actual image format
// before opening a generation, and only bind an ordered digest to the row.
export function attachmentMeta(items: readonly CloudAttachment[]) {
  for (const item of items) {
    if (item.kind !== 'image') continue;
    const comma = item.data.indexOf(',');
    const encoded = item.data.slice(comma + 1);
    const data = Buffer.from(encoded, 'base64');
    try {
      const { width, height, type } = imageSize(data);
      const mime = type === 'jpg' ? 'jpeg' : type;
      if (
        item.data.slice(0, comma) !== 'data:image/' + mime + ';base64' ||
        data.toString('base64') !== encoded ||
        !width ||
        !height ||
        width * height > 24_000_000
      )
        throw new Error();
    } catch {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
  }
  return {
    version: 1,
    names: items.map(({ name }) => name),
    digest: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
  };
}

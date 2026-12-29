import { ErrorCode } from '@best/contracts';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { Prisma } from '../../../generated/prisma/client.js';

export function encodeCursor(...parts: (string | number | boolean)[]) {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

function decodeCursor<T>(cursor: string, schema: z.ZodType<T>) {
  try {
    const raw = Buffer.from(cursor, 'base64url');
    if (raw.toString('base64url') === cursor) {
      return schema.parse(JSON.parse(raw.toString('utf8')));
    }
  } catch {
    // Reject malformed tokens and tokens issued for a different query alike.
  }
  throw new BusinessException(ErrorCode.INVALID_PARAMS);
}

export function conversationBoundary(
  userId: number,
  search: string,
  cursor: string,
) {
  const [, , pinned, time, id] = decodeCursor(
    cursor,
    z.tuple([
      z.literal(userId),
      z.literal(search),
      z.boolean(),
      z.iso.datetime({ precision: 3 }),
      z.uuid(),
    ]),
  );
  // All three keys sort descending. A pinned boundary also admits all recent rows.
  return Prisma.sql`AND (pinned_at IS NOT NULL, COALESCE(pinned_at, updated_at), id)
    < (${pinned}, ${new Date(time)}, ${id}::uuid)`;
}

export function messageBoundary(
  userId: number,
  conversationId: string,
  cursor: string,
) {
  const [, , sequence] = decodeCursor(
    cursor,
    z.tuple([
      z.literal(userId),
      z.literal(conversationId),
      z.int32().positive(),
    ]),
  );
  return { sequence: { lt: sequence } };
}

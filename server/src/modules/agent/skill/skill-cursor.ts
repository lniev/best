import { ErrorCode } from '@best/contracts';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { Prisma } from '../../../generated/prisma/client.js';

export function skillCursor(userId: number, search: string, enabled?: boolean) {
  const filter = [userId, search, enabled ?? null] as const;
  return {
    encode({ createdAt, id }: { createdAt: Date; id: string }) {
      return Buffer.from(JSON.stringify([...filter, createdAt, id])).toString(
        'base64url',
      );
    },
    boundary(cursor?: string) {
      if (cursor === undefined) return Prisma.empty;
      try {
        const bytes = Buffer.from(cursor, 'base64url');
        if (bytes.toString('base64url') === cursor) {
          const [, , , time, id] = z
            .tuple([
              z.literal(filter[0]),
              z.literal(filter[1]),
              z.literal(filter[2]),
              z.iso.datetime({ precision: 3 }),
              z.uuid(),
            ])
            .parse(JSON.parse(bytes.toString()));
          return Prisma.sql`AND (s.created_at, s.id) < (${new Date(time)}, ${id}::uuid)`;
        }
      } catch {
        // Invalid JSON and cursors from other users or filters fail alike.
      }
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    },
  };
}

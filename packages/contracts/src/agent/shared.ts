import { z } from 'zod';

export const uuidSchema = z.uuid();
export const isoDateTimeSchema = z.iso.datetime({ offset: true });
export const cursorSchema = z.string().min(1);

const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 100;

export function createListQuerySchema() {
  const limitSchema = z.preprocess(
    (value) =>
      typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
    z.int().min(1).max(LIMIT_MAX).default(LIMIT_DEFAULT),
  );

  return z.strictObject({
    cursor: cursorSchema
      .optional()
      .describe('分页游标，原样传入上一页响应返回的 nextCursor'),
    limit: limitSchema.describe('每页数量，默认 20，最大 100'),
  });
}

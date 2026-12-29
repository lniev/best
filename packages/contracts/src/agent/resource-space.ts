import { z } from 'zod';
import { cloudAttachmentSchema } from './message.js';

const localIdSchema = z
  .string()
  .regex(
    /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );

const relativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.startsWith('\\') &&
      !/^[a-zA-Z]:/.test(value),
    { message: '相对路径不能为绝对路径' },
  )
  .refine(
    (value) => !value.split(/[\\/]/).some((segment) => segment === '..'),
    { message: '相对路径不能包含上级目录' },
  );

const nonNegativeIntSchema = z.number().int().min(0);

const resourceTypeSchema = z.enum([
  '',
  'page',
  'document',
  'deck',
  'sheet',
  'image',
  'site',
  'meeting',
]);
const resourceSourceSchema = z.enum(['', 'local', 'project', 'cloud']);

export const resourceCatalogSchema = z.strictObject({
  spaces: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      ids: z.array(z.string()),
    }),
  ),
  rules: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      keywords: z.string(),
      type: resourceTypeSchema,
      source: resourceSourceSchema,
    }),
  ),
  stars: z.array(z.string()),
  recent: z.array(z.string()),
  threads: z.record(z.string(), z.string()),
});

export const resourceLocalRowSchema = z.strictObject({
  id: localIdSchema,
  updated: nonNegativeIntSchema,
  page: z.boolean(),
  attachment: cloudAttachmentSchema,
});

export const diskResourceSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  relative: relativePathSchema,
  updated: nonNegativeIntSchema,
  page: z.boolean(),
  size: nonNegativeIntSchema,
  version: z.string(),
});

export const resourceSnapshotSchema = z.strictObject({
  root: z.string(),
  items: z.array(diskResourceSchema),
  catalog: resourceCatalogSchema,
  revision: nonNegativeIntSchema,
  partial: z.boolean(),
  migrated: z.boolean(),
});

export const resourceRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('read'), id: z.string() }),
  z.strictObject({
    op: z.literal('save'),
    attachment: cloudAttachmentSchema,
    page: z.boolean(),
    id: z.string().optional(),
    version: z.string().optional(),
    fromChat: z.boolean().optional(),
    automation: z.strictObject({
      subscriptionId: z.uuid(),
      day: z.iso.date(),
    }).optional(),
  }),
  z.strictObject({
    op: z.literal('remove'),
    id: z.string(),
    version: z.string(),
  }),
  z.strictObject({ op: z.literal('migrate'), row: resourceLocalRowSchema }),
  z.strictObject({ op: z.literal('finish'), catalog: resourceCatalogSchema }),
  z.strictObject({
    op: z.literal('catalog'),
    catalog: resourceCatalogSchema,
    revision: nonNegativeIntSchema,
  }),
  z.strictObject({ op: z.literal('reveal') }),
  z.strictObject({ op: z.literal('location') }),
  z.strictObject({ op: z.literal('chooseFolder') }),
  z.strictObject({ op: z.literal('resetFolder') }),
]);

export const resourceReplySchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), snapshot: resourceSnapshotSchema }),
  z.strictObject({ op: z.literal('read'), attachment: cloudAttachmentSchema }),
  z.strictObject({ op: z.literal('save'), item: diskResourceSchema }),
  z.strictObject({ op: z.literal('catalog'), revision: nonNegativeIntSchema }),
  z.strictObject({ op: z.literal('ok') }),
  z.strictObject({
    op: z.literal('location'),
    root: z.string(),
    defaultRoot: z.string(),
    previous: z.string().optional(),
  }),
]);

export type ResourceCatalog = z.infer<typeof resourceCatalogSchema>;
export type ResourceLocalRow = z.infer<typeof resourceLocalRowSchema>;
export type DiskResource = z.infer<typeof diskResourceSchema>;
export type ResourceSnapshot = z.infer<typeof resourceSnapshotSchema>;
export type ResourceRequest = z.infer<typeof resourceRequestSchema>;
export type ResourceReply = z.infer<typeof resourceReplySchema>;

export type ResourceBridge = {
  request(userId: number, request: ResourceRequest): Promise<ResourceReply>;
  onChange(listener: () => void): () => void;
};

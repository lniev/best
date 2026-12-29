import { z } from 'zod';
import { cloudReasoningEffortSchema } from './available-model.js';
import { localAttachmentNameSchema } from './local-agent.js';
import { cloudAttachmentsSchema } from './message.js';
import { isoDateTimeSchema, uuidSchema } from './shared.js';

const base64UrlSchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/);

export const cloudFileSchema = z.strictObject({
  id: uuidSchema.describe('云文件标识（UUID）'),
  name: localAttachmentNameSchema,
  kind: z.enum(['image', 'text']),
  sizeBytes: z.int().positive(),
  origin: z.enum(['uploaded', 'generated']).optional(),
  createdAt: isoDateTimeSchema.describe('创建时间（ISO 8601 字符串）'),
  lastUsedAt: isoDateTimeSchema.describe('最近使用时间（ISO 8601 字符串）'),
});
export type CloudFile = z.infer<typeof cloudFileSchema>;

export const cloudFileQuerySchema = z.strictObject({
  q: z.string().trim().max(255).optional(),
  cursor: base64UrlSchema.optional(),
  conversationId: uuidSchema.optional(),
  origin: z.enum(['uploaded', 'generated']).optional(),
  group: z.enum(['source', 'artifact']).optional(),
});
export type CloudFileQuery = z.infer<typeof cloudFileQuerySchema>;

export const cloudFileParamsSchema = z.strictObject({
  id: uuidSchema,
});
export type CloudFileParams = z.infer<typeof cloudFileParamsSchema>;

export const cloudFileListSchema = z.strictObject({
  list: z.array(cloudFileSchema),
  nextCursor: z.string().nullable(),
  usedBytes: z.int().nonnegative(),
  quotaBytes: z.int().positive(),
});
export type CloudFileList = z.infer<typeof cloudFileListSchema>;

export const cloudFileDeleteSchema = z.strictObject({
  deleted: z.boolean(),
});
export type CloudFileDelete = z.infer<typeof cloudFileDeleteSchema>;

const TEMPORARY_HISTORY_MAX_ENTRIES = 128;
const TEMPORARY_HISTORY_MAX_CHARS = 128000;

const temporaryHistoryItemSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  content: z
    .string()
    .min(1)
    .regex(/\S/)
    .max(TEMPORARY_HISTORY_MAX_CHARS),
});

const temporaryMessageContentSchema = z
  .string()
  .min(1)
  .regex(/\S/)
  .max(16000)
  .describe('用户消息原文，保留原样；不能全为空白，最多 16000 字符');

export const temporaryMessageSchema = z.strictObject({
  clientMessageId: uuidSchema.describe('本轮用户消息的客户端标识（UUID）'),
  modelId: uuidSchema.describe('本轮选择的平台模型 UUID'),
  purpose: z
    .literal('translation')
    .optional()
    .describe('思考摘要翻译，须使用确认时的翻译模型，仅允许单条文本'),
  reasoningEffort: cloudReasoningEffortSchema
    .optional()
    .describe('本轮推理强度，省略时由服务端决定'),
  content: temporaryMessageContentSchema,
  attachments: cloudAttachmentsSchema.optional(),
  history: z
    .array(temporaryHistoryItemSchema)
    .min(2)
    .max(TEMPORARY_HISTORY_MAX_ENTRIES)
    .refine(
      (items) =>
        items.length % 2 === 0 &&
        items.every(
          (item, index) => item.role === (index % 2 === 0 ? 'user' : 'assistant'),
        ) &&
        items.reduce((sum, item) => sum + item.content.length, 0) <=
          TEMPORARY_HISTORY_MAX_CHARS,
      {
        message:
          '历史消息必须按 user、assistant 严格成对交替出现，且合计不超过 128000 字符',
      },
    )
    .optional(),
}).refine(
  ({ purpose, attachments, history, reasoningEffort }) =>
    !purpose || (!attachments && !history && reasoningEffort === undefined),
  { message: '翻译仅支持单条文本', path: ['purpose'] },
);
export type TemporaryMessage = z.infer<typeof temporaryMessageSchema>;

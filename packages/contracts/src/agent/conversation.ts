import { z } from 'zod';
import {
  cursorSchema,
  createListQuerySchema,
  isoDateTimeSchema,
  uuidSchema,
} from './shared.js';

export const createConversationSchema = z.strictObject({
  clientConversationId: uuidSchema.describe(
    '客户端生成的会话标识（UUID），同一用户重复提交相同标识返回同一会话',
  ),
  modelId: uuidSchema
    .optional()
    .describe(
      '平台内部模型标识（UUID，非 modelKey）；省略时仅使用当前用户有权的默认模型',
    ),
});

export const conversationParamsSchema = z.strictObject({
  id: uuidSchema.describe('会话标识（UUID）'),
});

export const conversationTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe('会话标题，去除首尾空白后 1–100 个字符');

export const conversationSearchSchema = z
  .string()
  .trim()
  .max(200)
  .describe('搜索关键词，去除首尾空白后最多 200 个字符；空串视为无搜索');

export const conversationQuerySchema = createListQuerySchema().extend({
  partsVersion: z.literal('1').optional(),
  search: conversationSearchSchema
    .optional()
    .describe('按标题或消息正文搜索本人未删除的非空会话'),
});

export const updateConversationSchema = z
  .xor([
    z.strictObject({
      title: conversationTitleSchema,
    }),
    z.strictObject({
      pinned: z.boolean().describe('是否置顶'),
    }),
  ])
  .describe('更新会话标题或置顶状态，两种请求体严格二选一');

export const conversationSchema = z.strictObject({
  match: z.strictObject({
    messageId: uuidSchema,
    partId: z.string().min(1).max(256),
    snippet: z.string().max(180),
  }).optional(),
  id: uuidSchema.describe('会话标识（UUID）'),
  modelId: uuidSchema.describe('会话当前使用的平台模型 UUID，可在发送下一轮时更改'),
  title: conversationTitleSchema,
  createdAt: isoDateTimeSchema.describe('创建时间（ISO 8601 字符串）'),
  updatedAt: isoDateTimeSchema.describe('更新时间（ISO 8601 字符串）'),
  pinnedAt: isoDateTimeSchema
    .nullable()
    .describe('置顶时间（ISO 8601 字符串）；未置顶时为 null'),
});

export const conversationListSchema = z.strictObject({
  list: z.array(conversationSchema).describe('会话列表'),
  nextCursor: cursorSchema
    .nullable()
    .describe('下一页游标；没有更多数据时为 null'),
});

export type CreateConversationDto = z.infer<typeof createConversationSchema>;
export type ConversationParamsDto = z.infer<typeof conversationParamsSchema>;
export type ConversationQueryDto = z.infer<typeof conversationQuerySchema>;
export type UpdateConversationDto = z.infer<typeof updateConversationSchema>;
export type Conversation = z.infer<typeof conversationSchema>;
export type ConversationList = z.infer<typeof conversationListSchema>;

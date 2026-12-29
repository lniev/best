import { z } from 'zod';
import { messagePartsSchema, messagePartSchema } from './message-part.js';
import { cloudReasoningEffortSchema } from './available-model.js';
import { localAttachmentNameSchema } from './local-agent.js';
import { mcpSelectionSchema } from './mcp.js';
import {
  CHAT_ACTIVITY_LIMITS,
  chatActivityEntrySchema,
  isChatActivityActive,
  isUnknownChatActivity,
} from './chat-activity.js';
import { skillNameSchema, skillVersionSchema } from './skill.js';
import {
  cursorSchema,
  createListQuerySchema,
  isoDateTimeSchema,
  uuidSchema,
} from './shared.js';

export const messageQuerySchema = createListQuerySchema().extend({
  partsVersion: z.literal('1').optional(),
  locateMessageId: uuidSchema.optional(),
}).refine(({ cursor, locateMessageId }) => !cursor || !locateMessageId);

export const CLOUD_CHAT_MAX_BYTES = 12 * 1024 * 1024;
export const cloudAttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'),
    name: localAttachmentNameSchema,
    text: z
      .string()
      .min(1)
      .max(32768)
      .refine(
        (s) =>
          !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(
            s.replace(/\r\n|[\n\t]/g, ''),
          ),
      ),
  }),
  z.strictObject({
    kind: z.literal('image'),
    name: localAttachmentNameSchema,
    data: z
      .string()
      .min(24)
      .max(5592450)
      .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
  }),
]);
export type CloudAttachment = z.infer<typeof cloudAttachmentSchema>;
export const cloudAttachmentsSchema = z
  .array(cloudAttachmentSchema)
  .min(1)
  .max(10)
  .refine((items) => {
    let chars = 0;
    let bytes = 0;
    for (const item of items) {
      if (item.kind === 'text') chars += item.text.length;
      else {
        const data = item.data.slice(item.data.indexOf(',') + 1);
        const size =
          (data.length * 3) / 4 -
          (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
        if (data.length % 4 || size > 4 * 1024 * 1024) return false;
        bytes += size;
      }
    }
    return chars <= 60000 && bytes <= 8 * 1024 * 1024;
  });

export const cloudFileRefsSchema = z
  .array(
    z.strictObject({
      fileId: uuidSchema,
      index: z.int().min(0).max(9),
    }),
  )
  .min(1)
  .max(10);

const contentSchema = z
  .string()
  .max(16000)
  .regex(/\S/)
  .describe('用户消息原文，保留原样；不能全为空白，最多 16000 字符');

const retryMessageSchema = z.strictObject({
  clientMessageId: uuidSchema.describe('重试请求的新客户端标识（UUID）'),
  retryOf: uuidSchema.describe('被重试的原助手消息标识（UUID）'),
});

const turnModel = uuidSchema.optional().describe('本轮选择的平台模型 UUID，省略时沿用当前会话模型');
const reasoningEffort =
  cloudReasoningEffortSchema.optional().describe('本轮推理强度，省略时由服务端决定');

const contentMessageSchema = z.strictObject({
  modelId: turnModel,
  reasoningEffort,
  attachments: cloudAttachmentsSchema.optional(),
  fileRefs: cloudFileRefsSchema.optional(),
  clientMessageId: uuidSchema.describe('本轮用户消息的客户端标识（UUID）'),
  content: contentSchema,
  mcpSelection: mcpSelectionSchema.optional(),
  computerDeviceId: uuidSchema
    .optional()
    .describe('本轮指定的云端电脑设备标识（UUID）'),
});

const selectedSkillMessageSchema = z.strictObject({
  modelId: turnModel,
  reasoningEffort,
  attachments: cloudAttachmentsSchema.optional(),
  fileRefs: cloudFileRefsSchema.optional(),
  clientMessageId: uuidSchema.describe('本轮用户消息的客户端标识（UUID）'),
  content: contentSchema,
  mcpSelection: mcpSelectionSchema.optional(),
  skillId: uuidSchema.describe(
    '手选的本人技能标识（UUID），必须与 skillVersion 成对',
  ),
  skillVersion: skillVersionSchema.describe(
    '手选的本人技能版本号（正整数），必须与 skillId 成对',
  ),
});

export const sendMessageSchema = z
  .xor([contentMessageSchema, selectedSkillMessageSchema, retryMessageSchema])
  .refine((input) => {
    if (input === undefined || Array.isArray(input)) return true;
    if (
      'computerDeviceId' in input &&
      input.computerDeviceId &&
      'mcpSelection' in input &&
      input.mcpSelection
    )
      return false;
    if (!('attachments' in input) && !('fileRefs' in input)) return true;
    const attachments = input.attachments ?? [];
    const fileRefs = input.fileRefs ?? [];
    if ((attachments.length || fileRefs.length) && input.mcpSelection)
      return false;
    const total = attachments.length + fileRefs.length;
    if (total > 10) return false;
    let last = -1;
    for (const { index } of fileRefs) {
      if (index <= last || index >= total) return false;
      last = index;
    }
    return true;
  })
  .describe(
    '发送新消息。本轮附件（attachments 或 fileRefs 合计最多 10 项）与 mcpSelection 互斥，可成对附带 skillId/skillVersion。fileRefs 的 index 为附件在最终数组中的原始下标，必须严格递增且小于总项数。重试不携带附件。',
  );

export const chatMessageSkillSchema = z
  .strictObject({
    id: uuidSchema.describe('实际使用的技能标识（UUID）'),
    name: skillNameSchema.describe('使用当时的技能名称快照'),
    version: skillVersionSchema.describe('实际使用的技能版本号'),
  })
  .describe('本轮实际使用的技能快照，不包含技能指令正文');
export type ChatMessageSkill = z.infer<typeof chatMessageSkillSchema>;

export const cloudGeneratedFileSchema = z.strictObject({
  id: uuidSchema,
  name: localAttachmentNameSchema,
  kind: z.literal('text'),
  sizeBytes: z.int().positive().max(131072),
});
export type CloudGeneratedFile = z.infer<typeof cloudGeneratedFileSchema>;

const cloudGeneratedFilesSchema = z
  .array(cloudGeneratedFileSchema)
  .min(1)
  .max(10)
  .refine(
    (items) =>
      new Set(items.map((item) => item.id.toLowerCase())).size === items.length,
  );

export const chatMessageSchema = z
  .strictObject({
    id: uuidSchema.describe('消息标识（UUID）'),
    conversationId: uuidSchema.describe('所属会话标识（UUID）'),
    role: z.enum(['user', 'assistant']).describe('消息角色'),
    modelId: uuidSchema.optional().describe('生成该条助手回复的模型 UUID，旧记录可能省略'),
    content: z.string().describe('消息文本'),
    parts: messagePartsSchema.optional(),
    partsVersion: z.literal(1).optional(),
    revision: z.int().nonnegative().optional(),
    attachmentNames: z
      .array(localAttachmentNameSchema)
      .min(1)
      .max(10)
      .optional(),
    activities: z
      .array(chatActivityEntrySchema)
      .min(1)
      .max(CHAT_ACTIVITY_LIMITS.parts)
      .optional()
      .describe('按首次出现顺序保存的助手展示活动，偏移为正文 UTF-16 码元数'),
    redacted: z.literal(true).optional().describe('无权查看助手回答'),
    retryable: z
      .literal(true)
      .optional()
      .describe('仅允许本人显式重试被遮蔽的原问题，执行前须重新授权'),
    status: z
      .enum(['generating', 'completed', 'stopped', 'failed'])
      .describe('消息状态'),
    parentId: uuidSchema
      .nullable()
      .describe(
        '父消息标识（UUID）；助手消息指向本轮用户问题，无父消息时为 null',
      ),
    clientMessageId: uuidSchema.describe(
      '客户端消息标识（UUID），同一轮用户消息与助手消息共用',
    ),
    createdAt: isoDateTimeSchema.describe('创建时间（ISO 8601 字符串）'),
    updatedAt: isoDateTimeSchema.describe('更新时间（ISO 8601 字符串）'),
    skill: chatMessageSkillSchema
      .nullable()
      .optional()
      .describe(
        '本轮实际使用的技能名称与版本快照；未使用技能时省略或为 null，历史不含指令正文',
      ),
    generatedFiles: cloudGeneratedFilesSchema
      .optional()
      .describe('本轮助手生成的云文件引用，仅限已完成的未遮蔽助手消息'),
  })
  .refine((message) => {
    const { role, activities, redacted, content, generatedFiles } = message;
    if (role !== 'assistant')
      return (
        !activities &&
        !redacted &&
        !message.retryable &&
        !message.modelId &&
        !generatedFiles
      );
    if (message.attachmentNames) return false;
    if (generatedFiles && (redacted || message.status !== 'completed'))
      return false;
    if (
      message.retryable &&
      (!redacted ||
        !message.parentId ||
        (message.status !== 'stopped' && message.status !== 'failed'))
    )
      return false;
    if (redacted)
      return !message.parts && !activities && (!content || content === '当前无权查看此回答');
    const seen = new Set([message.id.toLowerCase()]);
    let last = 0;
    for (const { part, offset } of activities ?? []) {
      if (seen.has(part.id) || offset < last || offset > content.length)
        return false;
      if (
        /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(
          content.slice(Math.max(0, offset - 1), offset + 1),
        )
      ) {
        return false;
      }
      if (message.status === 'completed' && isChatActivityActive(part.data))
        return false;
      seen.add(part.id);
      last = offset;
    }
    return true;
  });

export const messageListSchema = z.strictObject({
  list: z.array(chatMessageSchema).describe('消息列表，页内按会话内序号正序'),
  nextCursor: cursorSchema
    .nullable()
    .describe('下一页游标；没有更多数据时为 null'),
});

// The server writes the strict schema. On read discard future display-only
// variants before validation, never adding their payloads to the client cache.
const partTypes = new Set<string>(messagePartSchema.options.map((option) => option.shape.type.value));
export const readChatMessageSchema = z.preprocess((raw) => {
  if (raw && typeof raw === 'object' && 'parts' in raw && Array.isArray(raw.parts) &&
      raw.parts.length <= 8192 && !('redacted' in raw)) {
    raw = { ...raw, parts: raw.parts.filter((p: unknown) =>
      !p || typeof p !== 'object' || !('type' in p) ||
      typeof p.type !== 'string' || partTypes.has(p.type)) };
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('activities' in raw) ||
    !Array.isArray(raw.activities) ||
    raw.activities.length > CHAT_ACTIVITY_LIMITS.parts ||
    !raw.activities.length
  )
    return raw;
  const { activities, ...message } = raw;
  const known = activities.filter((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('part' in entry)) return true;
    const part = entry.part;
    if (!part || typeof part !== 'object' || !('type' in part)) return true;
    if (part.type === 'data-activity')
      return !('data' in part && isUnknownChatActivity(part.data));
    return typeof part.type !== 'string' || !part.type.startsWith('data-');
  });
  return known.length ? { ...message, activities: known } : message;
}, chatMessageSchema);

// As in the existing generated GET validator, keep only public skill keys.
const publicSkill = z.object(chatMessageSkillSchema.shape);
export const readMessageListSchema = messageListSchema.extend({
  list: z.array(
    z.preprocess((raw) => {
      if (!raw || typeof raw !== 'object' || !('skill' in raw)) return raw;
      const skill = publicSkill.safeParse(raw.skill);
      return skill.success ? { ...raw, skill: skill.data } : raw;
    }, readChatMessageSchema),
  ),
});

export type MessageQueryDto = z.infer<typeof messageQuerySchema>;
export type SendMessageDto = z.infer<typeof sendMessageSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type MessageList = z.infer<typeof messageListSchema>;

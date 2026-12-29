import { z } from 'zod';
import {
  SKILL_PACKAGE_LIMITS,
  skillPackageFieldsSchema,
  validDependencies,
} from './skill-files.js';
import { createListQuerySchema, cursorSchema, uuidSchema } from './shared.js';

const PG_INT_MAX = 2_147_483_647;

export const SKILL_LIMITS = {
  name: 80,
  slug: 64,
  description: 500,
  instructions: 50_000,
  search: 200,
} as const;

// Old web validated with JavaScript string.length (UTF-16 code units), while
// Zod string bounds count Unicode code points. Keep both: max() documents the
// bound in JSON Schema and the length refinements match the old web exactly.
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// PostgreSQL text cannot store U+0000, and unpaired UTF-16 surrogates cannot
// round-trip through UTF-8 without loss or replacement. Reject them in user
// text fields instead of stripping or silently rewriting the input.
function hasInvalidSkillText(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const INVALID_SKILL_TEXT_MESSAGE = '不能包含空字符（U+0000）或未成对的代理项';

export const skillNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(SKILL_LIMITS.name)
  .refine((value) => value.length <= SKILL_LIMITS.name, {
    message: `技能名称不能超过 ${SKILL_LIMITS.name} 个字符`,
  })
  .refine((value) => !hasInvalidSkillText(value), {
    message: INVALID_SKILL_TEXT_MESSAGE,
  })
  .describe('技能名称，去除首尾空白后 1–80 个字符');

export const skillSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(SKILL_LIMITS.slug)
  .regex(
    SLUG_PATTERN,
    '技能标识仅支持小写字母、数字和连字符，且不能以连字符开头或结尾',
  )
  .refine((value) => value.length <= SKILL_LIMITS.slug, {
    message: `技能标识不能超过 ${SKILL_LIMITS.slug} 个字符`,
  })
  .describe('技能标识，去除首尾空白后 1–64 个字符，仅小写字母、数字和单连字符');

export const skillDescriptionSchema = z
  .string()
  .trim()
  .max(SKILL_LIMITS.description)
  .refine((value) => value.length <= SKILL_LIMITS.description, {
    message: `描述不能超过 ${SKILL_LIMITS.description} 个字符`,
  })
  .refine((value) => !hasInvalidSkillText(value), {
    message: INVALID_SKILL_TEXT_MESSAGE,
  })
  .describe('技能描述，去除首尾空白后最多 500 个字符，可为空串');

export const skillInstructionsSchema = z
  .string()
  .max(SKILL_LIMITS.instructions)
  .refine((value) => value.length <= SKILL_LIMITS.instructions, {
    message: `技能指令不能超过 ${SKILL_LIMITS.instructions} 个字符`,
  })
  .refine((value) => value.trim().length > 0, {
    message: '请输入技能指令',
  })
  .refine((value) => !hasInvalidSkillText(value), {
    message: INVALID_SKILL_TEXT_MESSAGE,
  })
  .describe(
    '技能指令原文，保留前后空白、缩进与换行；不能全为空白，最多 50000 个字符',
  );

export const skillEnabledSchema = z
  .boolean()
  .describe('是否启用技能；与自动匹配开关相互独立');
export const skillAutoTriggerSchema = z
  .boolean()
  .describe('是否允许自动匹配；与启用状态相互独立');

export const skillVersionSchema = z
  .int()
  .min(1)
  .max(PG_INT_MAX)
  .describe('技能版本号（正整数，最大 2147483647）');

export const skillIdSchema = uuidSchema.describe('技能标识（UUID）');

export const skillSearchSchema = z
  .string()
  .trim()
  .max(SKILL_LIMITS.search)
  .refine((value) => !hasInvalidSkillText(value), {
    message: INVALID_SKILL_TEXT_MESSAGE,
  })
  .describe('搜索关键词，去除首尾空白后最多 200 个字符；空串视为无搜索');

function queryBooleanSchema() {
  return z.preprocess(
    (value) => (value === 'true' ? true : value === 'false' ? false : value),
    z.boolean(),
  );
}

function queryPositiveIntegerSchema() {
  return z.preprocess(
    (value) =>
      typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
    skillVersionSchema,
  );
}

export const skillSummarySchema = z
  .strictObject({
    id: skillIdSchema,
    name: skillNameSchema,
    slug: skillSlugSchema,
    description: skillDescriptionSchema,
    enabled: skillEnabledSchema,
    autoTrigger: skillAutoTriggerSchema,
    version: skillVersionSchema,
  })
  .describe('本人技能摘要，不包含技能指令正文');
export type SkillSummary = z.infer<typeof skillSummarySchema>;

export const skillSchema = skillSummarySchema
  .extend({
    ...skillPackageFieldsSchema.shape,
    instructions: skillInstructionsSchema.describe(
      '技能指令原文，保留前后空白、缩进与换行；仅本人技能详情可读',
    ),
  })
  .refine(validDependencies, '工具依赖不可重复或超限')
  .describe('本人技能详情，包含技能指令正文及可选依赖和引用');
export type Skill = z.infer<typeof skillSchema>;

export const skillParamsSchema = z
  .strictObject({
    id: skillIdSchema,
  })
  .describe('技能路径参数');
export type SkillParamsDto = z.infer<typeof skillParamsSchema>;

export const skillQuerySchema = createListQuerySchema()
  .extend({
    search: skillSearchSchema
      .optional()
      .describe('按名称、标识或描述搜索本人未删除的技能'),
    enabled: queryBooleanSchema()
      .optional()
      .describe('按启用状态过滤本人未删除的技能'),
  })
  .describe('本人技能列表查询参数');
export type SkillQueryDto = z.infer<typeof skillQuerySchema>;

export const skillListSchema = z
  .strictObject({
    list: z.array(skillSummarySchema).describe('本人技能摘要列表，不含正文'),
    nextCursor: cursorSchema
      .nullable()
      .describe('下一页游标；没有更多数据时为 null'),
  })
  .describe('本人技能列表');
export type SkillList = z.infer<typeof skillListSchema>;

export const createSkillSchema = z
  .strictObject({
    ...skillPackageFieldsSchema.shape,
    name: skillNameSchema,
    slug: skillSlugSchema,
    description: skillDescriptionSchema
      .optional()
      .default('')
      .describe('技能描述，去除首尾空白后最多 500 个字符，省略时为空串'),
    instructions: skillInstructionsSchema,
    enabled: skillEnabledSchema
      .optional()
      .default(true)
      .describe('是否启用技能，省略时默认启用'),
    autoTrigger: skillAutoTriggerSchema
      .optional()
      .default(false)
      .describe('是否允许自动匹配，省略时默认关闭'),
  })
  .refine(validDependencies, '工具依赖不可重复或超限')
  .describe('创建本人技能；不接受身份、修订号或时间等字段');
export type CreateSkillDto = z.infer<typeof createSkillSchema>;

export const skillImportPreviewSchema = z
  .strictObject({
    draft: createSkillSchema,
    exceedsTurnLimit: z.boolean(),
  })
  .refine(
    ({ draft, exceedsTurnLimit }) =>
      draft.enabled &&
      !draft.autoTrigger &&
      draft.description.length > 0 &&
      exceedsTurnLimit ===
        draft.instructions.length > SKILL_PACKAGE_LIMITS.turn,
  );
export type SkillImportPreview = z.infer<typeof skillImportPreviewSchema>;

export const updateSkillSchema = z
  .strictObject({
    ...skillPackageFieldsSchema.shape,
    expectedVersion: skillVersionSchema.describe(
      '期望更新的当前技能版本号（正整数）；与当前版本不一致时返回冲突',
    ),
    name: skillNameSchema.optional(),
    slug: skillSlugSchema.optional(),
    description: skillDescriptionSchema.optional(),
    instructions: skillInstructionsSchema.optional(),
    enabled: skillEnabledSchema.optional(),
    autoTrigger: skillAutoTriggerSchema.optional(),
  })
  .refine(validDependencies, '工具依赖不可重复或超限')
  .superRefine(({ expectedVersion: _, ...patch }, context) => {
    if (!Object.values(patch).some((value) => value !== undefined)) {
      context.addIssue({
        code: 'custom',
        message: '至少需要修改一个技能字段',
      });
    }
  })
  .describe('更新本人技能，至少修改一项；数组整组替换，省略时保留原值');
export type UpdateSkillDto = z.infer<typeof updateSkillSchema>;

export const deleteSkillQuerySchema = z
  .strictObject({
    expectedVersion: queryPositiveIntegerSchema().describe(
      '期望删除的当前技能版本号（正整数）；与当前版本不一致时返回冲突',
    ),
  })
  .describe('删除本人技能所需的版本校验参数');
export type DeleteSkillQueryDto = z.infer<typeof deleteSkillQuerySchema>;

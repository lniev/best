import { z } from 'zod';

const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// 展示文本禁用字符：Cc 与 Bidi_Control。属性转义按 Unicode 语义匹配，不写字面控制字符。
const DISALLOWED_DISPLAY_TEXT_PATTERN = /[\p{Cc}\p{Bidi_Control}]/u;

const HEX64_MESSAGE = '必须为 64 位小写十六进制字符串';

function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) {
    count += 1;
  }
  return count;
}

function hasDisallowedDisplayText(value: string): boolean {
  return DISALLOWED_DISPLAY_TEXT_PATTERN.test(value);
}

const hex64Schema = z.string().regex(HEX64_PATTERN, HEX64_MESSAGE);

function boundedDisplayText(min: number, max: number) {
  return z.string().superRefine((value, ctx) => {
    const length = countCodePoints(value);
    if (length < min || length > max) {
      ctx.addIssue({
        code: 'custom',
        message: min === 0 ? `最多 ${max} 个字符` : `长度需为 ${min}~${max} 个字符`,
      });
      return;
    }
    if (hasDisallowedDisplayText(value)) {
      ctx.addIssue({
        code: 'custom',
        message: '不能包含控制字符、双向控制字符或换行',
      });
    }
  });
}

const sourceNameSchema = boundedDisplayText(1, 160);
const warningSchema = boundedDisplayText(1, 256);

const sourcesSchema = z
  .array(sourceNameSchema)
  .min(1, '至少需要一个来源')
  .max(64, '来源最多 64 个')
  .superRefine((sources, ctx) => {
    const seen = new Set<string>();
    sources.forEach((source, index) => {
      if (seen.has(source)) {
        ctx.addIssue({
          code: 'custom',
          message: '来源不能重复',
          path: [index],
        });
      }
      seen.add(source);
    });
  });

export const localSkillSummarySchema = z.strictObject({
  id: hex64Schema,
  revision: hex64Schema,
  name: boundedDisplayText(1, 160),
  slug: z
    .string()
    .regex(SLUG_PATTERN, '仅允许安全 ASCII：小写字母、数字、- 与 _，且以字母或数字开头'),
  description: boundedDisplayText(0, 2048),
  sources: sourcesSchema,
  enabled: z.boolean().optional(),
  autoTrigger: z.boolean().optional(),
});

export const localSkillDetailSchema = localSkillSummarySchema.extend({
  instructions: z.string().min(1, '说明不能为空').max(262144, '说明最多 262144 个字符'),
});

export const localSkillListSchema = z.strictObject({
  skills: z
    .array(localSkillSummarySchema)
    .max(512, '技能最多 512 个')
    .superRefine((skills, ctx) => {
      const seen = new Set<string>();
      skills.forEach((skill, index) => {
        if (seen.has(skill.id)) {
          ctx.addIssue({
            code: 'custom',
            message: '技能标识不能重复',
            path: [index, 'id'],
          });
        }
        seen.add(skill.id);
      });
    }),
  warnings: z.array(warningSchema).max(24, '警告最多 24 条'),
  truncated: z.boolean(),
});

export const localSkillRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('list'),
  }),
  z.strictObject({
    op: z.literal('read'),
    id: hex64Schema,
    revision: hex64Schema,
  }),
  z.strictObject({
    op: z.literal('configure'),
    id: hex64Schema,
    revision: hex64Schema,
    enabled: z.boolean(),
    autoTrigger: z.boolean(),
  }),
]);

export const localSkillChoiceSchema = z.strictObject({
  id: hex64Schema,
  revision: hex64Schema,
});

export const localSkillUseSchema = z.strictObject({
  name: localSkillSummarySchema.shape.name,
  slug: localSkillSummarySchema.shape.slug,
  revision: hex64Schema,
  sources: localSkillSummarySchema.shape.sources,
  mode: z.enum(['manual', 'auto']),
  references: z.array(z.string().min(1).max(240)).max(32),
});

export type LocalSkillSummary = z.infer<typeof localSkillSummarySchema>;
export type LocalSkillList = z.infer<typeof localSkillListSchema>;
export type LocalSkillDetail = z.infer<typeof localSkillDetailSchema>;
export type LocalSkillRequest = z.infer<typeof localSkillRequestSchema>;
export type LocalSkillChoice = z.infer<typeof localSkillChoiceSchema>;
export type LocalSkillUse = z.infer<typeof localSkillUseSchema>;

export interface LocalSkillBridge {
  list(): Promise<LocalSkillList>;
  read(id: string, revision: string): Promise<LocalSkillDetail>;
  configure?(
    id: string,
    revision: string,
    enabled: boolean,
    autoTrigger: boolean,
  ): Promise<LocalSkillList>;
}

export const globalSkillToolShape = {
  op: z.enum(['list', 'read', 'reference']),
  id: hex64Schema.optional(),
  path: z.string().min(1).max(240).optional(),
};

export const globalSkillToolSchema = z.strictObject(globalSkillToolShape).refine((v) =>
  v.op === 'list'
    ? v.id === undefined && v.path === undefined
    : v.op === 'read'
      ? v.id !== undefined && v.path === undefined
      : v.id !== undefined && v.path !== undefined,
);

export type GlobalSkillToolInput = z.infer<typeof globalSkillToolSchema>;

import { z } from 'zod';

export const SKILL_PACKAGE_LIMITS = {
  dependencies: 16,
  references: 8,
  referenceBytes: 6_000,
  referencesBytes: 24_000,
  frontMatterBytes: 8_192,
  manifestBytes: 4_096,
  packageBytes: 192 * 1024,
  turn: 16_000,
} as const;

export const skillToolIdSchema = z
  .string()
  .max(96)
  .regex(/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+@[1-9][0-9]{0,8}$/)
  .describe('带主版本的逻辑工具标识，声明不代表授权');
export type SkillToolId = z.infer<typeof skillToolIdSchema>;

const toolIds = z
  .array(skillToolIdSchema)
  .max(SKILL_PACKAGE_LIMITS.dependencies);

export function validDependencies({
  requires = [],
  optional = [],
}: {
  requires?: string[];
  optional?: string[];
}) {
  const ids = [...requires, ...optional];
  return (
    ids.length <= SKILL_PACKAGE_LIMITS.dependencies &&
    new Set(ids).size === ids.length
  );
}

export const skillDependenciesSchema = z
  .strictObject({
    requires: toolIds,
    optional: toolIds,
  })
  .refine(validDependencies, '工具依赖不可重复或超限');
export type SkillDependencies = z.infer<typeof skillDependenciesSchema>;

export const skillManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    requires: toolIds.default([]),
    optional: toolIds.default([]),
  })
  .refine(validDependencies, '工具依赖不可重复或超限');
export type SkillManifest = z.infer<typeof skillManifestSchema>;

// Exact keys only. No filesystem, URL resolution, percent-decoding or path normalization.
export const skillReferencePathSchema = z
  .string()
  .max(96)
  .regex(/^references\/[a-z0-9][a-z0-9_-]*\.(?:md|txt)$/)
  .refine(
    (path) =>
      !/^references\/(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./.test(path),
  )
  .describe('包内 references/ 下单层小写 ASCII 文本路径');

const encoder = new TextEncoder();
export function byteLength(text: string) {
  return encoder.encode(text).byteLength;
}

// Preserve tabs, line breaks and Unicode, but reject invalid UTF-16, binary
// control codes and directional overrides that can disguise imported text.
export function isPackageText(text: string) {
  return !/[\p{Surrogate}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(
    text,
  );
}

// This catches recognizable secrets, not arbitrary PII. Preview stays local;
// explicit review is still required before submitting any free-form Markdown.
export function looksSensitive(text: string) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:^|[\s"'])(?:bearer\s+[a-z0-9._~+/=-]{8,}|(?:password|authorization|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|employee[-_]?id)["']?\s*[:=]\s*\S)|https?:\/\/[^\s/:@]+:[^\s/@]+@/i.test(
    text,
  );
}

const referenceText = z
  .string()
  .min(1)
  .max(SKILL_PACKAGE_LIMITS.referenceBytes)
  .refine(
    (text) =>
      text.trim().length > 0 &&
      isPackageText(text) &&
      byteLength(text) <= SKILL_PACKAGE_LIMITS.referenceBytes,
  );

export const skillReferenceFileSchema = z.strictObject({
  path: skillReferencePathSchema,
  content: referenceText,
});
export type SkillReferenceFile = z.infer<typeof skillReferenceFileSchema>;

export const skillReferencesSchema = z
  .array(skillReferenceFileSchema)
  .max(SKILL_PACKAGE_LIMITS.references)
  .refine(
    (files) =>
      new Set(files.map((file) => file.path)).size === files.length &&
      files.reduce((size, file) => size + byteLength(file.content), 0) <=
        SKILL_PACKAGE_LIMITS.referencesBytes,
    '引用路径重复或文本总量超限',
  );

export const skillPackageFieldsSchema = z
  .strictObject({
    requires: toolIds.optional(),
    optional: toolIds.optional(),
    references: skillReferencesSchema
      .refine(
        (files) => !files.some((file) => looksSensitive(file.content)),
        '引用包含疑似凭据或身份信息',
      )
      .optional(),
    sourceVersion: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/)
      .describe('仅展示作者标注的来源版本，不能代替本人修订号')
      .optional(),
  })
  .refine(validDependencies, '工具依赖不可重复或超限');
export type SkillPackageFields = z.infer<typeof skillPackageFieldsSchema>;

const fileSchema = z.strictObject({
  path: z.union([
    z.literal('SKILL.md'),
    z.literal('best.json'),
    skillReferencePathSchema,
  ]),
  content: z
    .string()
    .min(1)
    .max(SKILL_PACKAGE_LIMITS.packageBytes)
    .refine(isPackageText),
});

export const skillPackageInputSchema = z
  .strictObject({
    files: z
      .array(fileSchema)
      .min(1)
      .max(SKILL_PACKAGE_LIMITS.references + 2),
  })
  .refine(({ files }) => {
    const paths = new Set(files.map((file) => file.path));
    if (!paths.has('SKILL.md') || paths.size !== files.length) return false;
    const manifest = files.find((file) => file.path === 'best.json');
    if (
      manifest &&
      byteLength(manifest.content) > SKILL_PACKAGE_LIMITS.manifestBytes
    )
      return false;
    return (
      files.reduce((size, file) => size + byteLength(file.content), 0) <=
        SKILL_PACKAGE_LIMITS.packageBytes &&
      skillReferencesSchema.safeParse(
        files.filter((file) => file.path.startsWith('references/')),
      ).success
    );
  }, '文件缺失、重复或超限');
export type SkillPackageInput = z.infer<typeof skillPackageInputSchema>;

export const skillToolSchema = z
  .strictObject({
    id: skillToolIdSchema,
    name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .refine((text) => isPackageText(text) && !looksSensitive(text)),
    description: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((text) => isPackageText(text) && !looksSensitive(text)),
    effect: z.literal('read'),
    status: z.enum([
      'available',
      'disconnected',
      'forbidden',
      'disabled',
      'unavailable',
    ]),
  })
  .describe('当前账号可见的只读工具，不包含授权材料');
export type SkillTool = z.infer<typeof skillToolSchema>;

export const skillToolListSchema = z
  .strictObject({
    list: z.array(skillToolSchema),
  })
  .refine(
    ({ list }) => new Set(list.map((tool) => tool.id)).size === list.length,
  );
export type SkillToolList = z.infer<typeof skillToolListSchema>;

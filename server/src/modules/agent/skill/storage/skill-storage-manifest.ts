import { createHash } from 'node:crypto';
import {
  SKILL_PACKAGE_LIMITS as limits,
  skillIdSchema,
  skillReferencePathSchema,
  skillReferencesSchema,
  skillVersionSchema,
} from '@best/contracts';
import { z } from 'zod';
import {
  SkillStorageError,
  type SkillStorageFile,
  type SkillStorageScope,
} from './skill-storage.provider.js';

const scopeSchema = z.strictObject({
  userId: z.int().positive(),
  skillId: skillIdSchema,
  version: skillVersionSchema,
});

const pathSchema = z.union([
  z.literal('SKILL.md'),
  z.literal('best.json'),
  skillReferencePathSchema,
]);

const filesSchema = z
  .array(
    z.strictObject({
      path: pathSchema,
      content: z
        .string()
        .min(1)
        .max(limits.packageBytes)
        .refine((text) => !text.includes('\0') && !/\p{Surrogate}/u.test(text)),
    }),
  )
  .min(1)
  .max(limits.references + 2);

const manifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    attempt: z.uuidv4(),
    files: z
      .array(
        z.strictObject({
          path: pathSchema,
          bytes: z.int().positive().max(limits.packageBytes),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          versionId: z
            .string()
            .min(1)
            .max(1024)
            .regex(/^[\x21-\x7e]+$/)
            .optional(),
        }),
      )
      .min(1)
      .max(limits.references + 2),
  })
  .refine(({ files }) => {
    const paths = new Set(files.map(({ path }) => path));
    const references = files.filter(({ path }) =>
      path.startsWith('references/'),
    );
    const manifest = files.find(({ path }) => path === 'best.json');
    return (
      paths.has('SKILL.md') &&
      paths.size === files.length &&
      (!manifest || manifest.bytes <= limits.manifestBytes) &&
      references.length <= limits.references &&
      references.every(({ bytes }) => bytes <= limits.referenceBytes) &&
      references.reduce((sum, file) => sum + file.bytes, 0) <=
        limits.referencesBytes &&
      files.reduce((sum, file) => sum + file.bytes, 0) <= limits.packageBytes
    );
  });

export function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

export function storagePrefix(scope: SkillStorageScope, attempt: string) {
  const parsed = scopeSchema.safeParse(scope);
  if (!parsed.success) throw new SkillStorageError('invalid');
  const { userId, skillId, version } = parsed.data;
  const owner = sha256(
    JSON.stringify([userId, skillId.toLowerCase(), version]),
  );
  return `skills/v1/${owner}/${attempt}/`;
}

export function parseManifest(input: unknown) {
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) throw new SkillStorageError('integrity');
  return parsed.data;
}

export function prepareFiles(
  files: readonly SkillStorageFile[],
  attempt: string,
) {
  const parsed = filesSchema.safeParse(files);
  if (
    !parsed.success ||
    !skillReferencesSchema.safeParse(
      parsed.data.filter(({ path }) => path.startsWith('references/')),
    ).success
  )
    throw new SkillStorageError('invalid');

  const entries = parsed.data.map(({ path, content }) => ({
    path,
    bytes: Buffer.byteLength(content),
    sha256: sha256(content),
  }));
  if (
    !manifestSchema.safeParse({ schemaVersion: 1, attempt, files: entries })
      .success
  )
    throw new SkillStorageError('invalid');
  return parsed.data.map(({ content }, index) => ({
    content,
    entry: entries[index],
  }));
}

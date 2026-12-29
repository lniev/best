import { createHash } from 'node:crypto';
import {
  createSkillSchema,
  skillInstructionsSchema,
  type SkillSummary,
  ErrorCode,
  SKILL_PACKAGE_LIMITS,
  skillPackageFieldsSchema,
  skillReferencePathSchema,
  type CreateSkillDto,
  type SkillPackageFields,
} from '@best/contracts';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ServiceUnavailableException } from '@nestjs/common';
import type {
  SkillStorageFile,
  SkillStorageManifest,
} from './storage/skill-storage.provider.js';

const { requires, optional, sourceVersion } = skillPackageFieldsSchema.shape;
const metadataSchema = z
  .strictObject({
    requires,
    optional,
    sourceVersion,
    referencePaths: z
      .array(skillReferencePathSchema)
      .max(SKILL_PACKAGE_LIMITS.references)
      .optional(),
  })
  .refine(
    ({ referencePaths = [], ...fields }) =>
      new Set(referencePaths).size === referencePaths.length &&
      skillPackageFieldsSchema.safeParse(fields).success,
  );

export function validateDraft(input: unknown): CreateSkillDto {
  const parsed = createSkillSchema.safeParse(input);
  if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return parsed.data;
}

export function parseMetadata(value: unknown) {
  const result = metadataSchema.safeParse(value ?? {});
  if (!result.success) throw new ServiceUnavailableException();
  return result.data;
}

export function packageIndex({
  requires,
  optional,
  sourceVersion,
  references,
}: SkillPackageFields) {
  return {
    ...(requires && { requires }),
    ...(optional && { optional }),
    ...(sourceVersion && { sourceVersion }),
    ...(references && { referencePaths: references.map((file) => file.path) }),
  };
}

type Header = Pick<SkillSummary, 'name' | 'description' | 'slug'> &
  Pick<SkillPackageFields, 'sourceVersion'>;

// Unlike an import, a personal draft may have an empty description or ordinary
// free-form text. JSON-quoted YAML values keep even line breaks in a single key.
function frontMatter({ name, slug, description, sourceVersion }: Header) {
  const quote = (text: string) =>
    JSON.stringify(text).replace(
      /[\u007f-\u009f\u2028\u2029]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
    );
  return [
    '---',
    'name: ' + quote(slug),
    'description: ' + quote(description),
    'metadata:',
    '  display-name: ' + quote(name),
    ...(sourceVersion ? ['  version: ' + quote(sourceVersion)] : []),
    '---',
    '',
  ].join('\n');
}

export function dependencyFile({
  requires = [],
  optional = [],
}: SkillPackageFields) {
  return JSON.stringify({ schemaVersion: 1, requires, optional }) + '\n';
}

export function packageFiles(draft: CreateSkillDto): SkillStorageFile[] {
  return [
    { path: 'SKILL.md', content: frontMatter(draft) + draft.instructions },
    { path: 'best.json', content: dependencyFile(draft) },
    ...(draft.references ?? []),
  ];
}

export function readInstructions(header: Header, markdown: string) {
  // Compare the exact canonical header against the authoritative SQL projection.
  // Never parse an arbitrary header or derive a path/permission from an object.
  const prefix = frontMatter(header);
  if (!markdown.startsWith(prefix)) throw new ServiceUnavailableException();
  const result = skillInstructionsSchema.safeParse(
    markdown.slice(prefix.length),
  );
  if (!result.success) throw new ServiceUnavailableException();
  return result.data;
}

// Whitelist the persisted fields. An adapter must not be able to add bodies,
// credentials or an alternate key to the database manifest.
export function checkedManifest(
  manifest: SkillStorageManifest,
  files: readonly SkillStorageFile[],
) {
  if (
    manifest.schemaVersion !== 1 ||
    !z.uuid().safeParse(manifest.attempt).success ||
    manifest.files.length !== files.length
  ) {
    throw new ServiceUnavailableException();
  }
  return {
    schemaVersion: 1,
    attempt: manifest.attempt,
    files: files.map(({ path, content }) => {
      const stored = manifest.files.find((file) => file.path === path);
      const bytes = Buffer.byteLength(content);
      const sha256 = createHash('sha256').update(content).digest('hex');
      if (!stored || stored.bytes !== bytes || stored.sha256 !== sha256)
        throw new ServiceUnavailableException();
      return {
        path,
        bytes,
        sha256,
        ...(stored.versionId !== undefined && { versionId: stored.versionId }),
      };
    }),
  };
}

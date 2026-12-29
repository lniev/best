import {
  isAlias,
  isMap,
  isScalar,
  parseDocument,
  stringify,
  visit,
} from 'yaml';
import { z } from 'zod';
import {
  SKILL_PACKAGE_LIMITS,
  byteLength,
  isPackageText,
  looksSensitive,
  skillManifestSchema,
  skillPackageFieldsSchema,
  skillPackageInputSchema,
  type SkillPackageInput,
} from './skill-files.js';
import {
  createSkillSchema,
  skillDescriptionSchema,
  skillImportPreviewSchema,
  skillNameSchema,
  skillSchema,
  skillSlugSchema,
  type SkillImportPreview,
} from './skill.js';

export type SkillImportErrorCode =
  | 'invalid-files'
  | 'invalid-front-matter'
  | 'invalid-description'
  | 'invalid-instructions'
  | 'invalid-manifest'
  | 'invalid-skill'
  | 'sensitive-content';

type Result<T> =
  { ok: true; value: T } | { ok: false; code: SkillImportErrorCode };

const frontMatterSchema = z.strictObject({
  name: skillSlugSchema,
  description: skillDescriptionSchema.refine((text) => text.length > 0),
  metadata: z
    .strictObject({
      'display-name': skillNameSchema.optional(),
      version: skillPackageFieldsSchema.shape.sourceVersion,
    })
    .optional(),
});

// No parser warnings, source excerpts, input paths or exception messages escape.
function readDocument(text: string, json: boolean): unknown {
  try {
    // YAML's AST checks duplicate keys (including escaped keys) which native
    // JSON.parse would silently overwrite. Require actual JSON syntax too.
    if (json) JSON.parse(text);
    const document = parseDocument(text, {
      schema: json ? 'json' : 'core',
      logLevel: 'error',
      prettyErrors: false,
      uniqueKeys: true,
      resolveKnownTags: false,
      merge: false,
    });
    if (document.errors.length || document.warnings.length) return;
    if (json) {
      // A non-integer JSON number can round to 1 before Zod sees it.
      if (!isMap(document.contents)) return;
      const version = document.contents.get('schemaVersion', true);
      if (!isScalar(version) || version.source !== '1') return;
    }
    visit(document, {
      Node(_key, node, path) {
        if (isAlias(node) || node.anchor || node.tag || path.length > 5)
          throw new Error('Unsupported YAML node');
      },
    });
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    return;
  }
}

export function previewSkillPackage(
  input: unknown,
): Result<SkillImportPreview> {
  const parsed = skillPackageInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid-files' };
  const { files } = parsed.data;
  if (files.some((file) => looksSensitive(file.content)))
    return { ok: false, code: 'sensitive-content' };

  const markdown = files.find((file) => file.path === 'SKILL.md')!.content;
  const start = /^\uFEFF?---\r?\n/.exec(markdown);
  if (!start) return { ok: false, code: 'invalid-front-matter' };
  const delimiter = /^---\r?\n/gm;
  delimiter.lastIndex = start[0].length;
  const end = delimiter.exec(markdown);
  if (!end) return { ok: false, code: 'invalid-front-matter' };
  const header = markdown.slice(start[0].length, end.index);
  if (byteLength(header) > SKILL_PACKAGE_LIMITS.frontMatterBytes)
    return { ok: false, code: 'invalid-front-matter' };
  const front = frontMatterSchema.safeParse(readDocument(header, false));
  if (!front.success) {
    return {
      ok: false,
      code: front.error.issues.some((issue) => issue.path[0] === 'description')
        ? 'invalid-description'
        : 'invalid-front-matter',
    };
  }
  const { name: slug, description, metadata } = front.data;
  const name = metadata?.['display-name'] ?? slug;
  if (![name, description].every(isPackageText))
    return { ok: false, code: 'invalid-front-matter' };
  if ([name, description].some(looksSensitive))
    return { ok: false, code: 'sensitive-content' };

  const manifest = files.find((file) => file.path === 'best.json');
  const dependencies = skillManifestSchema.safeParse(
    manifest ? readDocument(manifest.content, true) : { schemaVersion: 1 },
  );
  if (!dependencies.success) return { ok: false, code: 'invalid-manifest' };
  const { requires, optional } = dependencies.data;
  const references = files.filter((file) =>
    file.path.startsWith('references/'),
  );
  const instructions = markdown.slice(delimiter.lastIndex);
  const preview = skillImportPreviewSchema.safeParse({
    draft: {
      name,
      slug,
      description,
      instructions,
      enabled: true,
      autoTrigger: false,
      ...(metadata?.version ? { sourceVersion: metadata.version } : {}),
      ...(requires.length ? { requires } : {}),
      ...(optional.length ? { optional } : {}),
      ...(references.length ? { references } : {}),
    },
    exceedsTurnLimit: instructions.length > SKILL_PACKAGE_LIMITS.turn,
  });
  return preview.success
    ? { ok: true, value: preview.data }
    : { ok: false, code: 'invalid-instructions' };
}

export function exportSkillPackage(input: unknown): Result<SkillPackageInput> {
  const parsed = z.union([skillSchema, createSkillSchema]).safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid-skill' };
  const {
    name,
    slug,
    description,
    instructions,
    sourceVersion,
    requires = [],
    optional = [],
    references = [],
  } = parsed.data;
  if (!description) return { ok: false, code: 'invalid-description' };
  const header = stringify(
    {
      name: slug,
      description,
      metadata: {
        'display-name': name,
        ...(sourceVersion ? { version: sourceVersion } : {}),
      },
    },
    { defaultStringType: 'QUOTE_DOUBLE', lineWidth: 0, blockQuote: false },
  );
  const files = [
    { path: 'SKILL.md', content: '---\n' + header + '---\n' + instructions },
  ];
  if (requires.length || optional.length) {
    files.push({
      path: 'best.json',
      content:
        JSON.stringify({ schemaVersion: 1, requires, optional }, null, 2) +
        '\n',
    });
  }
  files.push(...references);
  // Export only data accepted by the same importer. Owner, cloud revision,
  // automatic matching consent and enabled state never leave the account.
  const preview = previewSkillPackage({ files });
  return preview.ok ? { ok: true, value: { files } } : preview;
}

const relaxedFrontMatterBytes = 16 * 1024;

function compactSummary(text: string) {
  return text.replace(/\s+/gu, ' ').trim();
}

function toSkillSlug(source: string) {
  const slug = source
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/, '');
  return slug || 'skill';
}

function summaryField(value: unknown, max: number) {
  if (typeof value !== 'string') return '';
  return compactSummary(value).slice(0, max);
}

export function parseInstalledSkill(
  markdown: string,
  folder: string,
): { name: string; slug: string; description: string; instructions: string } | undefined {
  if (!isPackageText(markdown)) return;
  const start = /^\uFEFF?---\r?\n/.exec(markdown);
  if (!start) return;
  const delimiter = /^---\r?\n/gm;
  delimiter.lastIndex = start[0].length;
  const end = delimiter.exec(markdown);
  if (!end) return;
  const header = markdown.slice(start[0].length, end.index);
  if (byteLength(header) > relaxedFrontMatterBytes) return;
  const front = z
    .object({
      name: z.string().optional(),
      description: z.string().optional(),
      metadata: z.unknown().optional(),
    })
    .safeParse(readDocument(header, false));
  if (!front.success) return;
  const rawName = front.data.name;
  const rawDescription = front.data.description;
  const metadata = z
    .object({
      'display-name': z.string().optional(),
    })
    .safeParse(front.data.metadata ?? {});
  const rawDisplayName = metadata.success
    ? metadata.data['display-name']
    : undefined;
  const instructions = markdown.slice(delimiter.lastIndex);
  if (!instructions.trim()) return;

  const displayName = summaryField(rawDisplayName, 160);
  let name = displayName && !looksSensitive(displayName) ? displayName : '';
  if (!name) {
    const plainName = summaryField(rawName, 160);
    if (plainName && !looksSensitive(plainName)) name = plainName;
  }
  if (!name) {
    const folderName = summaryField(folder, 160);
    if (folderName && !looksSensitive(folderName)) name = folderName;
  }
  if (!name) return;

  const description = compactSummary(
    summaryField(rawDescription, 2048),
  );
  const safeDescription = description && !looksSensitive(description)
    ? description
    : '';

  const rawSlugSource =
    typeof rawName === 'string' && rawName.trim() ? rawName.trim() : '';
  const slugSource =
    rawSlugSource && !looksSensitive(rawSlugSource)
      ? rawSlugSource
      : folder && !looksSensitive(folder)
        ? folder
        : 'skill';
  const slug = toSkillSlug(slugSource);
  return {
    name,
    slug,
    description: safeDescription,
    instructions,
  };
}

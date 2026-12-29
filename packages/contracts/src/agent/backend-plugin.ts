import { z } from 'zod';

const RESERVED_IDENTIFIERS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'toString',
  'toLocaleString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEBAB_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const CONTROL_OR_BIDI_PATTERN = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const ASCII_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

function isSafeIdentifier(value: string): boolean {
  if (!IDENTIFIER_PATTERN.test(value)) return false;
  if (RESERVED_IDENTIFIERS.has(value)) return false;
  if (value.startsWith('__') && value.endsWith('__')) return false;
  return true;
}

function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  if (value.startsWith('/') || value.includes('\\')) return false;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment === '.' || segment === '..') return false;
    if (segment.startsWith('.')) return false;
    if (!ASCII_SEGMENT_PATTERN.test(segment)) return false;
  }
  return true;
}

function hasCaseInsensitiveCollision(paths: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

const identifierSchema = z.string().min(1).max(48).refine(isSafeIdentifier, { message: 'Invalid identifier' });

const safeTextSchema = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !CONTROL_OR_BIDI_PATTERN.test(value), {
      message: 'Control or bidirectional characters are not allowed',
    });

const relativePathSchema = z.string().refine(isSafeRelativePath, { message: 'Invalid relative path' });

export const backendPermissionSchema = z.enum(['project.read', 'project.write', 'network']);
export type BackendPermission = z.infer<typeof backendPermissionSchema>;

const backendPermissionListSchema = z
  .array(backendPermissionSchema)
  .max(3)
  .refine((items) => new Set(items).size === items.length, {
    message: 'Permissions must be unique',
  });

const backendToolFieldSchema = z.strictObject({
  type: z.enum(['string', 'number', 'integer', 'boolean']),
  description: safeTextSchema(1, 300).optional(),
  maxLength: z.number().int().min(1).max(8192).optional(),
});

const backendToolInputSchema = z
  .strictObject({
    type: z.literal('object'),
    properties: z.record(identifierSchema, backendToolFieldSchema),
    required: z.array(identifierSchema).max(32).optional(),
    additionalProperties: z.literal(false),
  })
  .superRefine((value, ctx) => {
    const propertyNames = Object.keys(value.properties);
    if (propertyNames.length > 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['properties'],
        message: 'At most 32 properties are allowed',
      });
    }
    for (const name of propertyNames) {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        ctx.addIssue({
          code: 'custom',
          path: ['properties', name],
          message: 'Prototype-related property names are not allowed',
        });
      }
    }
    if (value.required !== undefined) {
      const requiredSet = new Set(value.required);
      if (requiredSet.size !== value.required.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['required'],
          message: 'Required fields must be unique',
        });
      }
      for (const name of value.required) {
        if (!Object.prototype.hasOwnProperty.call(value.properties, name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['required'],
            message: `Required field "${name}" is not declared in properties`,
          });
        }
      }
    }
    for (const [name, field] of Object.entries(value.properties)) {
      if (field.maxLength !== undefined && field.type !== 'string') {
        ctx.addIssue({
          code: 'custom',
          path: ['properties', name, 'maxLength'],
          message: 'maxLength is only allowed for string fields',
        });
      }
    }
  });

export const backendToolSchema = z.strictObject({
  name: identifierSchema,
  description: safeTextSchema(1, 300),
  permissions: backendPermissionListSchema.default([]),
  inputSchema: backendToolInputSchema,
});
export type BackendTool = z.infer<typeof backendToolSchema>;

const backendRuntimeSchema = z.enum(['node', 'python']);

const backendEntrySchema = z.string().refine(isSafeRelativePath, { message: 'Invalid entry path' });

const backendFilesSchema = z
  .array(relativePathSchema)
  .max(31)
  .refine((files) => !hasCaseInsensitiveCollision(files), {
    message: 'File paths must not collide case-insensitively',
  });

const backendManifestBaseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => KEBAB_PATTERN.test(value), { message: 'Invalid plugin id' }),
  name: safeTextSchema(1, 64),
  packageVersion: z
    .string()
    .max(47)
    .refine(
      (value) =>
        SEMVER_PATTERN.test(value) && value.split('.').every((part) => Number.isSafeInteger(Number(part))),
      { message: 'Invalid package version' },
    ),
  description: safeTextSchema(1, 512).optional(),
  backend: z.strictObject({
    runtime: backendRuntimeSchema,
    entry: backendEntrySchema,
    files: backendFilesSchema.optional(),
  }),
  tools: z
    .array(backendToolSchema)
    .min(1)
    .max(32)
    .refine((tools) => new Set(tools.map((tool) => tool.name)).size === tools.length, {
      message: 'Tool names must be unique',
    }),
});

export const backendManifestSchema = backendManifestBaseSchema.superRefine((value, ctx) => {
  const { runtime, entry, files } = value.backend;
  const entryLower = entry.toLowerCase();
  if (runtime === 'node') {
    if (!entryLower.endsWith('.mjs') && !entryLower.endsWith('.cjs')) {
      ctx.addIssue({
        code: 'custom',
        path: ['backend', 'entry'],
        message: 'Node entry must end with .mjs or .cjs',
      });
    }
  } else if (!entryLower.endsWith('.py')) {
    ctx.addIssue({
      code: 'custom',
      path: ['backend', 'entry'],
      message: 'Python entry must end with .py',
    });
  }
  if (files !== undefined) {
    const allPaths = [entry, ...files];
    if (hasCaseInsensitiveCollision(allPaths)) {
      ctx.addIssue({
        code: 'custom',
        path: ['backend', 'files'],
        message: 'Entry and files must not collide case-insensitively',
      });
    }
    for (const file of files) {
      if (file.toLowerCase() === 'plugin.json') {
        ctx.addIssue({
          code: 'custom',
          path: ['backend', 'files'],
          message: 'plugin.json is not allowed in files',
        });
      }
      if (file.toLowerCase() === entryLower) {
        ctx.addIssue({
          code: 'custom',
          path: ['backend', 'files'],
          message: 'Entry must not be repeated in files',
        });
      }
    }
  }
});
export type BackendManifest = z.infer<typeof backendManifestSchema>;

export const backendGrantSchema = z.strictObject({
  projectId: z.uuid(),
  tools: z
    .array(identifierSchema)
    .max(32)
    .refine((tools) => new Set(tools).size === tools.length, {
      message: 'Tool names must be unique',
    }),
  permissions: backendPermissionListSchema,
});
export type BackendGrant = z.infer<typeof backendGrantSchema>;

export const backendPluginSummarySchema = z.strictObject({
  manifest: backendManifestSchema,
  digest: z.string().regex(DIGEST_PATTERN, 'Invalid digest'),
  enabled: z.boolean(),
  grants: z.array(backendGrantSchema).max(100),
});
export type BackendPluginSummary = z.infer<typeof backendPluginSummarySchema>;

const backendProjectSchema = z.strictObject({
  id: z.uuid(),
  name: safeTextSchema(1, 128),
  authorized: z.boolean(),
});

const backendPreviewSchema = z.strictObject({
  ticket: z.uuid(),
  manifest: backendManifestSchema,
  digest: z.string().regex(DIGEST_PATTERN, 'Invalid digest'),
  bytes: z.number().int().min(0),
});

export const backendPluginStateSchema = z.strictObject({
  userId: z.number().int().positive(),
  available: z.boolean(),
  reason: safeTextSchema(1, 512).optional(),
  projects: z.array(backendProjectSchema),
  activeProjectId: z.uuid().optional(),
  plugins: z.array(backendPluginSummarySchema).max(24),
  preview: backendPreviewSchema.optional(),
});
export type BackendPluginState = z.infer<typeof backendPluginStateSchema>;

const backendPluginRequestListSchema = z.strictObject({
  op: z.literal('list'),
});

const backendPluginRequestPreviewSchema = z.strictObject({
  op: z.literal('preview'),
});

const backendPluginRequestInstallSchema = z.strictObject({
  op: z.literal('install'),
  ticket: z.uuid(),
});

const backendPluginRequestDiscardSchema = z.strictObject({
  op: z.literal('discard'),
  ticket: z.uuid(),
});

const backendPluginRequestEnableSchema = z.strictObject({
  op: z.literal('enable'),
  id: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => KEBAB_PATTERN.test(value), { message: 'Invalid plugin id' }),
  digest: z.string().regex(DIGEST_PATTERN, 'Invalid digest'),
  enabled: z.boolean(),
});

const backendPluginRequestRemoveSchema = z.strictObject({
  op: z.literal('remove'),
  id: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => KEBAB_PATTERN.test(value), { message: 'Invalid plugin id' }),
  digest: z.string().regex(DIGEST_PATTERN, 'Invalid digest'),
});

const backendPluginRequestGrantSchema = z.strictObject({
  op: z.literal('grant'),
  id: z
    .string()
    .min(1)
    .max(64)
    .refine((value) => KEBAB_PATTERN.test(value), { message: 'Invalid plugin id' }),
  digest: z.string().regex(DIGEST_PATTERN, 'Invalid digest'),
  grant: backendGrantSchema,
  expected: backendGrantSchema.nullable(),
});

export const backendPluginRequestSchema = z.discriminatedUnion('op', [
  backendPluginRequestListSchema,
  backendPluginRequestPreviewSchema,
  backendPluginRequestInstallSchema,
  backendPluginRequestDiscardSchema,
  backendPluginRequestEnableSchema,
  backendPluginRequestRemoveSchema,
  backendPluginRequestGrantSchema,
]);
export type BackendPluginRequest = z.infer<typeof backendPluginRequestSchema>;

export interface BackendPluginBridge {
  request(input: BackendPluginRequest, userId: number): Promise<BackendPluginState>;
}

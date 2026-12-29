import { z } from 'zod';
import { mcpApprovalSchema, mcpInvocationSchema } from './mcp.js';
import { pluginReadAtSchema, pluginReadLinkSchema } from './plugin-read.js';
import { identifier } from './plugin-package/hosted.js';
import { byteLength } from './skill-files.js';

// Display only the minimized input schema from a restored MCP publication.
// The server's compiler still owns identifier policy and actual validation.
// Bound recursion before handing an untrusted object to the recursive schema.
function bounded(value: unknown): boolean {
  let remaining = 128;
  function visit(item: unknown, depth: number): boolean {
    if (
      depth > 6 ||
      --remaining < 0 ||
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item)
    )
      return false;
    if ('items' in item && !visit(item.items, depth + 1)) return false;
    if ('properties' in item) {
      const props = item.properties;
      if (!props || typeof props !== 'object' || Array.isArray(props))
        return false;
      const keys = Object.keys(props);
      if (keys.length > 64 || keys.some((key) => key === '__proto__'))
        return false;
      return Object.values(props).every((child) => visit(child, depth + 1));
    }
    return true;
  }
  return visit(value, 0);
}

const key = identifier.refine(
  (name) =>
    mcpInvocationSchema.shape.arguments.safeParse({ [name]: true }).success,
);
const length = z.int().min(0).max(8192);
const count = z.int().min(0).max(256);
const text = z
  .strictObject({
    type: z.literal('string'),
    format: z.literal('date-time').optional(),
    enum: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/))
      .min(1)
      .max(64)
      .optional(),
    minLength: length.optional(),
    maxLength: length.optional(),
  })
  .refine(
    (s) =>
      (s.format !== undefined || s.enum !== undefined) &&
      (!s.enum || new Set(s.enum).size === s.enum.length) &&
      (s.minLength ?? 0) <= (s.maxLength ?? 8192),
  );
const numeric = z
  .strictObject({
    type: z.enum(['number', 'integer']),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  })
  .refine(
    ({ minimum, maximum }) =>
      minimum === undefined || maximum === undefined || minimum <= maximum,
  );
const primitive = z.union([
  text,
  numeric,
  z.strictObject({ type: z.literal('boolean') }),
]);

type Field =
  | z.infer<typeof primitive>
  | { type: 'array'; items: Field; minItems?: number; maxItems?: number }
  | {
      type: 'object';
      additionalProperties: false;
      properties?: Record<string, Field>;
      required?: string[];
    };
// Name both recursive definitions. Otherwise OpenAPI assigns the same
// component keys as the existing recursive MCP argument/result schema.
const child: z.ZodType<Field> = z
  .lazy(() => z.union([primitive, array, object]))
  .meta({ id: 'PluginAppField' });
const array = z
  .strictObject({
    type: z.literal('array'),
    items: child,
    minItems: count.optional(),
    maxItems: count.optional(),
  })
  .refine(({ minItems, maxItems }) => (minItems ?? 0) <= (maxItems ?? 256));
const object = z
  .strictObject({
    type: z.literal('object'),
    additionalProperties: z.literal(false),
    properties: z.record(key, child).optional(),
    required: z.array(key).max(64).optional(),
  })
  .refine(
    ({ properties, required = [] }) =>
      new Set(required).size === required.length &&
      required.every((name) => Object.hasOwn(properties ?? {}, name)),
  )
  .meta({ id: 'PluginAppFields' });

export const pluginAppFieldsSchema = z
  .unknown()
  .refine(bounded)
  .pipe(object)
  .refine((schema) => byteLength(JSON.stringify(schema)) <= 16 * 1024);
export type PluginAppFields = z.infer<typeof pluginAppFieldsSchema>;

export const pluginAppInputSchema = z.strictObject({
  at: pluginReadAtSchema,
  viewId: identifier,
  link: pluginReadLinkSchema,
  requestId: mcpInvocationSchema.shape.callId,
  expiresAt: mcpApprovalSchema.shape.expiresAt,
  inputSchema: pluginAppFieldsSchema,
});
export type PluginAppInput = z.infer<typeof pluginAppInputSchema>;

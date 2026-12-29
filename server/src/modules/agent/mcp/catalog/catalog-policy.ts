import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import {
  mcpConnectionChangeSchema,
  mcpProtocolVersionSchema,
  mcpRemoteCreateSchema,
  mcpToolIdSchema,
  skillIdSchema,
  skillVersionSchema,
} from '@best/contracts';
import type { McpProtocolVersion, McpTool } from '@best/contracts';
import {
  publishTool,
  toolPublicationSchema,
  type DiscoveredTool,
  type ToolPublication,
} from '@best/mcp-client';
import { z } from 'zod';
import type { McpTool as ToolRow } from '../../../../generated/prisma/client.js';
export const MCP_CATALOG_CONFIG = Symbol('MCP_CATALOG_CONFIG');
export class McpCatalogError extends Error {
  constructor(
    readonly reason: 'invalid' | 'denied' | 'unavailable' | 'cancelled',
  ) {
    super(reason);
  }
}

export function allow(condition: unknown): asserts condition {
  if (!condition) throw new McpCatalogError('denied');
}

export function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new McpCatalogError('invalid');
  return result.data;
}

export function hash(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const id = mcpConnectionChangeSchema.shape.connectionId;
const positive = z.int().positive().max(2147483647);
export const revisionSchema = mcpConnectionChangeSchema.omit({ enabled: true });
const deviceSchema = z.strictObject({
  deviceId: id,
  generation: positive,
  keyHash: digest,
});
export const ownerSchema = z.strictObject({
  userId: positive,
  device: deviceSchema.optional(),
});
const wireName = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
// A remote discovery is a live M2 handle. Only the authenticated desktop
// channel may submit a serialized publication after host and profile checks.
const discovered = z.unknown().transform((value, ctx) => {
  try {
    return toolPublicationSchema.parse(publishTool(value as DiscoveredTool));
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid MCP discovery' });
    return z.NEVER;
  }
});

export function snapshotSchema(local: boolean) {
  return z
    .strictObject({
      protocolVersion: mcpProtocolVersionSchema,
      tools: z.array(local ? toolPublicationSchema : discovered).max(256),
      unsupported: z.array(wireName).max(local ? 0 : 256),
    })
    .refine(({ tools, unsupported }) => {
      const names = [...tools.map((t) => t.wireName), ...unsupported];
      return names.length <= 256 && new Set(names).size === names.length;
    });
}

export const turnSchema = z.strictObject({
  conversationId: skillIdSchema,
  assistantId: skillIdSchema,
});
export const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('direct') }),
  z.strictObject({
    kind: z.literal('skill'),
    skill: z.strictObject({ id: skillIdSchema, version: skillVersionSchema }),
  }),
]);
const selectionSchema = z.strictObject({
  toolId: mcpToolIdSchema,
  source: sourceSchema,
  bindingKey: digest,
});
export const selectionsSchema = z
  .array(selectionSchema)
  .min(1)
  .max(16)
  .refine(
    (items) => new Set(items.map((item) => item.toolId)).size === items.length,
  );

// Store the exact reviewed spelling. R must independently recheck DNS, TLS and egress.
const endpoint = mcpRemoteCreateSchema.shape.endpoint.refine((value) => {
  const parts = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[a-zA-Z0-9._~/-]*)?$/.exec(
    value,
  );
  if (!parts || !URL.canParse(value)) return false;
  const { hostname, pathname } = new URL(value);
  return (
    hostname === parts[1] &&
    hostname.length <= 253 &&
    !isIP(hostname) &&
    /^[a-z]/.test(hostname.split('.').at(-1)!) &&
    hostname.includes('.') &&
    !/\.(?:localhost|local|internal|intranet|lan|home|corp|arpa|onion|invalid|test|example|localdomain|alt|svc)$/.test(
      hostname,
    ) &&
    hostname
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    pathname === (parts[2] ?? '/') &&
    !pathname.includes('//')
  );
});
export const remoteSchema = mcpRemoteCreateSchema
  .extend({ endpoint })
  .refine(
    ({ credential, label, endpoint }) =>
      !credential ||
      (!label.includes(credential) && !endpoint.includes(credential)),
  );
export type CatalogConfig = { key?: string };
export type CatalogOwner = Readonly<z.infer<typeof ownerSchema>>;
export type DeviceBinding = Readonly<z.infer<typeof deviceSchema>>;
export type CatalogRevision = Readonly<z.infer<typeof revisionSchema>>;
export type CatalogTurn = z.infer<typeof turnSchema>;
export type CatalogSource = z.infer<typeof sourceSchema>;
export type CatalogSelection = z.infer<typeof selectionSchema>;
export type CatalogDeclaration = ToolPublication;
export type CatalogSnapshot = Readonly<{
  protocolVersion: McpProtocolVersion;
  tools: readonly CatalogDeclaration[];
  unsupported: readonly string[];
}>;
export type CatalogBinding = Readonly<{
  tool: McpTool;
  wireName: string;
  definitionHash: string;
  bindingKey: string;
  protocolVersion: McpProtocolVersion;
}>;

export function serverConfig(): CatalogConfig {
  return { key: process.env.MCP_CATALOG_KEY };
}

export function logicalId(tool: Pick<ToolRow, 'id' | 'version'>) {
  return checked(
    mcpToolIdSchema,
    'mcp.t' + tool.id.replaceAll('-', '') + '@' + tool.version,
  );
}

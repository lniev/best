import { z } from 'zod';
import { mcpApprovalPreviewSchema } from './mcp-approval.js';
import {
  mcpConnectionChangeSchema,
  mcpConnectionSchema,
  mcpToolIdSchema,
  mcpToolListSchema,
  type McpTool,
} from './mcp.js';
import { identifier } from './plugin-package/hosted.js';
import { pluginReadDeclarationSchema } from './plugin-package/read-declaration.js';
import { pluginParamsSchema, resolvePluginSchema } from './plugin.js';

const id = pluginParamsSchema.shape.installationId;
const { connectionId, expectedRevision } = mcpConnectionChangeSchema.shape;

export const pluginReadTargetSchema = resolvePluginSchema.extend({
  expectedRevisionId: id,
});
export type PluginReadTarget = z.infer<typeof pluginReadTargetSchema>;
export const pluginReadAtSchema = pluginReadTargetSchema.extend(
  pluginParamsSchema.shape,
);
export type PluginReadAt = z.infer<typeof pluginReadAtSchema>;

export const pluginReadPickSchema = z
  .strictObject({
    ref: identifier,
    connectionId,
    expectedRevision,
    toolId: mcpToolIdSchema,
    expectedLinkId: id.nullable(),
    expectedSlotLinkIds: z.array(id).min(1).max(64).optional(),
  })
  .refine(
    ({ expectedLinkId, expectedSlotLinkIds: ids }) =>
      !ids ||
      (expectedLinkId !== null &&
        ids.includes(expectedLinkId) &&
        new Set(ids).size === ids.length),
  );
export type PluginReadPick = z.infer<typeof pluginReadPickSchema>;

export const bindPluginReadToolSchema = pluginReadTargetSchema.extend({
  pick: pluginReadPickSchema,
});
export type BindPluginReadTool = z.infer<typeof bindPluginReadToolSchema>;
export const unbindPluginReadToolSchema = pluginReadTargetSchema.extend({
  linkId: id,
});
export type UnbindPluginReadTool = z.infer<typeof unbindPluginReadToolSchema>;

// The ID locates the original link. All other fields are expectations,
// never authority to select a new target when that link is gone.
export const pluginReadLinkSchema = z.strictObject({
  ref: identifier,
  linkId: id,
  toolId: mcpToolIdSchema,
  revision: expectedRevision,
});
export type PluginReadLink = z.infer<typeof pluginReadLinkSchema>;

export const pluginReadSourceSchema = z.strictObject({
  kind: z.literal('plugin'),
  installationId: id,
  revisionId: id,
  linkId: id,
  ref: identifier,
});
export type PluginReadSource = z.infer<typeof pluginReadSourceSchema>;

export const pluginReadCandidateSchema = z
  .strictObject({
    connection: mcpConnectionSchema.safeExtend({
      transport: z.literal('streamable-http'),
      enabled: z.literal(true),
      status: z.literal('available'),
    }),
    origin: mcpApprovalPreviewSchema.options[0].shape.origin,
    tools: mcpToolListSchema.safeExtend({
      list: mcpToolListSchema.shape.list.min(1),
    }),
  })
  .refine(
    ({ connection, tools: { list } }) =>
      new Set(list.map((tool) => tool.name)).size === list.length &&
      list.every(
        (tool) =>
          tool.connectionId === connection.connectionId &&
          tool.serviceId === connection.serviceId &&
          tool.revision === connection.revision &&
          tool.transport === connection.transport &&
          tool.status === 'available',
      ),
  );
export type PluginReadCandidate = z.infer<typeof pluginReadCandidateSchema>;

// A coherent display snapshot, not an authorization proof. Recheck the
// live declaration, actual discovery and grant on every use.
export const pluginReadOptionsSchema = z
  .strictObject({
    at: pluginReadAtSchema,
    sidebarView: identifier.nullable(),
    declaration: pluginReadDeclarationSchema,
    candidates: z.array(pluginReadCandidateSchema),
    links: z.array(pluginReadLinkSchema).max(64),
  })
  .refine(({ declaration, candidates, links }) => {
    const declared = new Map(declaration.tools.map((tool) => [tool.id, tool]));
    const names = new Set(declaration.tools.map((tool) => tool.name));
    const connections = new Set<string>();
    const services = new Set<string>();
    const logical = new Set<string>();
    const targets = new Map<string, McpTool>();
    for (const { connection, tools } of candidates) {
      if (
        connections.has(connection.connectionId) ||
        services.has(connection.serviceId)
      )
        return false;
      connections.add(connection.connectionId);
      services.add(connection.serviceId);
      for (const tool of tools.list) {
        const key = tool.id.split('@')[0];
        if (logical.has(key) || !names.has(tool.name)) return false;
        logical.add(key);
        targets.set(tool.id, tool);
      }
    }

    const slots = new Map<string, string>();
    const ids = new Set<string>();
    for (const link of links) {
      const ref = declared.get(link.ref);
      const target = targets.get(link.toolId);
      if (
        !ref ||
        !target ||
        ids.has(link.linkId) ||
        ref.name !== target.name ||
        link.revision !== target.revision ||
        (slots.has(ref.binding) &&
          slots.get(ref.binding) !== target.connectionId)
      )
        return false;
      declared.delete(link.ref);
      ids.add(link.linkId);
      slots.set(ref.binding, target.connectionId);
    }
    return true;
  });
export type PluginReadOptions = z.infer<typeof pluginReadOptionsSchema>;

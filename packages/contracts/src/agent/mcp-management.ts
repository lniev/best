import { z } from 'zod';
import {
  mcpConnectionChangeSchema,
  mcpConnectionSchema,
  mcpRemoteCreateSchema,
  mcpToolIdSchema,
} from './mcp.js';

export const mcpConnectionParamsSchema = mcpConnectionChangeSchema.pick({
  connectionId: true,
});
export type McpConnectionParams = z.infer<typeof mcpConnectionParamsSchema>;

export const mcpConnectionListSchema = z.strictObject({
  list: z.array(
    mcpConnectionSchema
      .safeExtend({
        toolTokens: z.int().nonnegative().optional(),
        toolCount: z.int().min(0).max(256).optional(),
      })
      .refine(
        (connection) => connection.transport === 'streamable-http',
      ),
  ),
});
export type McpConnectionList = z.infer<typeof mcpConnectionListSchema>;

export const mcpRevisionSchema = mcpConnectionChangeSchema.pick({
  expectedRevision: true,
});
export type McpRevision = z.infer<typeof mcpRevisionSchema>;

export const mcpRemoteReplaceSchema = mcpRemoteCreateSchema.extend(
  mcpRevisionSchema.shape,
);
export type McpRemoteReplace = z.infer<typeof mcpRemoteReplaceSchema>;

export const mcpCredentialReplaceSchema = mcpRevisionSchema.extend({
  credential: mcpRemoteCreateSchema.shape.credential.unwrap().nullable(),
});
export type McpCredentialReplace = z.infer<typeof mcpCredentialReplaceSchema>;

export const mcpEnabledChangeSchema = mcpConnectionChangeSchema.omit({
  connectionId: true,
});
export type McpEnabledChange = z.infer<typeof mcpEnabledChangeSchema>;

export const mcpToolChangeSchema = mcpEnabledChangeSchema.extend({
  toolId: mcpToolIdSchema,
});
export type McpToolChange = z.infer<typeof mcpToolChangeSchema>;

export const deleteMcpConnectionQuerySchema = z.strictObject({
  expectedRevision: z.preprocess(
    (value) =>
      typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value)
        ? Number(value)
        : value,
    mcpRevisionSchema.shape.expectedRevision,
  ),
});
export type DeleteMcpConnectionQuery = z.infer<
  typeof deleteMcpConnectionQuerySchema
>;

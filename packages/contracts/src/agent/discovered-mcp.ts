import { z } from 'zod';

const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

const displayText = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !UNSAFE_DISPLAY.test(value), '展示字段不能包含控制字符或双向控制字符');

const serverId = z.string().regex(/^[0-9a-f]{64}$/);

const toolNames = z.array(displayText(1, 256)).max(256);

export const discoveredMcpRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('set'), id: serverId, enabled: z.boolean() }),
  z.strictObject({ op: z.literal('refresh'), id: serverId }),
  z.strictObject({ op: z.literal('clearCache') }),
]);

export const discoveredMcpServerSchema = z.strictObject({
  id: serverId,
  name: displayText(1, 160),
  sources: z.array(displayText(1, 256)).min(1).max(24),
  transport: z.enum(['stdio', 'http', 'sse', 'unknown']),
  enabled: z.boolean(),
  status: z.enum(['ready', 'off', 'unavailable', 'blocked', 'idle']),
  toolNames: toolNames.optional(),
  toolTokens: z.int().nonnegative().optional(),
  startupMs: z.number().int().nonnegative().optional(),
  memoryMiB: z.number().nonnegative().optional(),
  reason: displayText(1, 256).optional(),
});

const discoveredMcpPluginSchema = z.strictObject({
  id: displayText(1, 64),
  name: displayText(1, 160),
  toolNames,
  toolTokens: z.int().nonnegative().optional(),
});

export const discoveredMcpListSchema = z.strictObject({
  servers: z.array(discoveredMcpServerSchema).max(256),
  plugins: z.array(discoveredMcpPluginSchema).max(64),
  warnings: z.array(displayText(1, 256)).max(32),
  appDataCount: z.int().nonnegative().optional(),
});

export type DiscoveredMcpRequest = z.infer<typeof discoveredMcpRequestSchema>;
export type DiscoveredMcpServer = z.infer<typeof discoveredMcpServerSchema>;
export type DiscoveredMcpList = z.infer<typeof discoveredMcpListSchema>;

import { z } from 'zod';
import { uuidSchema } from './shared.js';
import {
  byteLength,
  isPackageText,
  looksSensitive,
  skillToolIdSchema,
  skillToolSchema,
  SKILL_PACKAGE_LIMITS,
} from './skill-files.js';

export const MCP_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25'] as const;
export const CLOUD_TOOL_LIMITS = {
  calls: 128,
  bytes: 512 * 1024,
  resultBytes: 128 * 1024,
  timeoutMs: 60_000,
} as const;
export const mcpProtocolVersionSchema = z.enum(MCP_PROTOCOL_VERSIONS);
export type McpProtocolVersion = z.infer<typeof mcpProtocolVersionSchema>;
export const mcpTransportSchema = z.enum(['streamable-http', 'stdio']);
export type McpTransport = z.infer<typeof mcpTransportSchema>;

const id = z.uuidv4().refine((value) => value === value.toLowerCase());
const revision = z.int().positive().max(2_147_483_647);
// Only use reviewed display aliases. The remote server cannot supply these.
const label = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      value === value.trim() &&
      /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(value) &&
      !/(?:bearer\s+|sk-[\w-]{8})/i.test(value.normalize('NFKC')),
  );

// Syntax only. DNS, address pinning, redirect and egress policy belong to
// the backend and must also be enforced on tests and discovery requests.
const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    if (
      !/^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/u.test(value) ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    )
      return false;
    try {
      const url = new URL(value);
      return !url.username && !url.password && !!url.hostname;
    } catch {
      return false;
    }
  });

// Write only. Do not log validation input or echo credentials on any response.
export const mcpRemoteCreateSchema = z.strictObject({
  label,
  endpoint,
  credential: z
    .string()
    .max(4096)
    .regex(/^[a-zA-Z0-9._~+/-]+=*$/)
    .optional(),
});
export type McpRemoteCreate = z.infer<typeof mcpRemoteCreateSchema>;

const binding = {
  connectionId: id,
  serviceId: id,
  revision,
};
const connection = {
  ...binding,
  transport: mcpTransportSchema,
  status: skillToolSchema.shape.status,
};

export const mcpConnectionSchema = z
  .strictObject({
    ...connection,
    label,
    enabled: z.boolean(),
    hasCredential: z.boolean(),
  })
  .refine((item) => item.enabled === (item.status !== 'disabled'));
export type McpConnection = z.infer<typeof mcpConnectionSchema>;

export const mcpConnectionChangeSchema = z.strictObject({
  connectionId: id,
  expectedRevision: revision,
  enabled: z.boolean(),
});
export type McpConnectionChange = z.infer<typeof mcpConnectionChangeSchema>;

const logicalId =
  /^mcp\.t([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})@([1-9][0-9]{0,8})$/;
// Emit one OpenAPI pattern so Orval can apply maxLength to a string.
export const mcpToolIdSchema = z
  .string()
  .max(96)
  .regex(logicalId)
  .refine((value) => skillToolIdSchema.safeParse(value).success);
export type McpToolId = z.infer<typeof mcpToolIdSchema>;

export function mcpToolAlias(toolId: McpToolId): string {
  return mcpToolIdSchema
    .parse(toolId)
    .replace(logicalId, 'skill_tool_mcp_$1_v$2');
}

export const mcpToolSchema = z.strictObject({
  ...connection,
  id: mcpToolIdSchema,
  name: label,
  description: skillToolSchema.shape.description,
  effect: skillToolSchema.shape.effect,
});
export type McpTool = z.infer<typeof mcpToolSchema>;

export const mcpToolListSchema = z
  .strictObject({
    list: z.array(mcpToolSchema).max(256),
  })
  .refine(({ list }) => {
    const tools = new Set<string>();
    const services = new Map<string, string>();
    const connections = new Map<string, string>();
    for (const item of list) {
      const key = item.id.split('@')[0];
      const target = [item.serviceId, item.transport, item.revision].join(':');
      if (
        tools.has(key) ||
        (connections.has(item.connectionId) &&
          connections.get(item.connectionId) !== target) ||
        (services.has(item.serviceId) &&
          services.get(item.serviceId) !== item.connectionId)
      )
        return false;
      tools.add(key);
      connections.set(item.connectionId, target);
      services.set(item.serviceId, item.connectionId);
    }
    return true;
  });
export type McpToolList = z.infer<typeof mcpToolListSchema>;

// Only publish a complete, reviewed snapshot of a single live binding.
export const mcpDiscoverySchema = z
  .strictObject({
    protocolVersion: mcpProtocolVersionSchema,
    connection: mcpConnectionSchema,
    tools: mcpToolListSchema,
  })
  .refine(
    ({ connection, tools }) =>
      connection.status === 'available' &&
      tools.list.every(
        (tool) =>
          tool.connectionId === connection.connectionId &&
          tool.serviceId === connection.serviceId &&
          tool.transport === connection.transport &&
          tool.revision === connection.revision,
      ),
  );
export type McpDiscovery = z.infer<typeof mcpDiscoverySchema>;

export const mcpSelectionSchema = z.strictObject({
  toolIds: z
    .array(mcpToolIdSchema)
    .min(1)
    .max(SKILL_PACKAGE_LIMITS.dependencies)
    .refine(
      (ids) =>
        new Set(ids.map((item) => item.split('@')[0])).size === ids.length,
    ),
});
export type McpSelection = z.infer<typeof mcpSelectionSchema>;

// Preflight parsed JSON before recursive validation. Disallow unsupported
// checkpoint tags and private keys rather than silently dropping any field.
// This does not replace per-tool schemas, egress review or user consent.
function safeObject(value: unknown, limit: number) {
  let remaining = limit;
  function visit(item: unknown, depth: number): boolean {
    if (depth > 16 || --remaining < 0) return false;
    if (typeof item === 'string')
      return (
        item.length <= limit &&
        isPackageText(item) &&
        !looksSensitive(item) &&
        !/^Bearer\s+\S+/i.test(item.trim())
      );
    if (typeof item === 'number')
      return (
        Number.isFinite(item) &&
        !Object.is(item, -0) &&
        (!Number.isInteger(item) || Number.isSafeInteger(item))
      );
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item !== 'object') return false;
    if (Array.isArray(item))
      return (
        item.length <= remaining &&
        Array.from(item).every((child) => visit(child, depth + 1))
      );
    if (Object.getPrototypeOf(item) !== Object.prototype) return false;
    const entries = Object.entries(item);
    if (entries.length > remaining) return false;
    return entries.every(
      ([key, child]) =>
        key.length <= limit &&
        isPackageText(key) &&
        !looksSensitive(key) &&
        !Object.hasOwn(Object.prototype, key) &&
        !/^(?:prototype|lc|credentials?|authorization|cookie|setcookie|apikey|password|secret|clientsecret|token|bearer|accesstoken|refreshtoken|privatekey|reasoning|reasoningcontent|rawerror|stacktrace)$/i.test(
          key.replace(/[-_]/g, ''),
        ) &&
        visit(child, depth + 1),
    );
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    visit(value, 0) &&
    byteLength(JSON.stringify(value)) <= limit
  );
}

function payload(limit: number) {
  return z
    .unknown()
    .refine((value) => safeObject(value, limit))
    .pipe(z.record(z.string(), z.json()));
}

// Authenticated execution channel only. Routing and identity come from the
// live session. These frames never grant authority to invoke a tool.
export const mcpInvocationSchema = z.strictObject({
  ...binding,
  conversationId: uuidSchema,
  assistantId: uuidSchema,
  callId: id,
  toolId: mcpToolIdSchema,
  arguments: payload(4096),
});
export type McpInvocation = z.infer<typeof mcpInvocationSchema>;

export const pluginOutputSchema = payload(8192);

export const mcpResultSchema = z.strictObject({
  callId: id,
  output: payload(CLOUD_TOOL_LIMITS.resultBytes),
});
export type McpResult = z.infer<typeof mcpResultSchema>;

export const mcpFailureSchema = z.strictObject({
  callId: id,
  reason: z.enum([
    'invalid',
    'denied',
    'unavailable',
    'timeout',
    'cancelled',
    'execution',
  ]),
});
export type McpFailure = z.infer<typeof mcpFailureSchema>;

export const mcpCancelSchema = z.strictObject({ callId: id });
export type McpCancel = z.infer<typeof mcpCancelSchema>;

const approval = {
  approvalId: id,
  callId: id,
  phase: z.enum(['invoke', 'release']),
};
export const mcpApprovalSchema = z
  .strictObject({
    ...approval,
    expiresAt: z.iso.datetime(),
  })
  .refine((item) => item.approvalId !== item.callId);
export type McpApproval = z.infer<typeof mcpApprovalSchema>;

export const mcpDecisionSchema = z
  .strictObject({
    ...approval,
    decision: z.enum(['allow', 'deny']),
  })
  .refine((item) => item.approvalId !== item.callId);
export type McpDecision = z.infer<typeof mcpDecisionSchema>;

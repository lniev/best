import { z } from 'zod';
import { mcpApprovalPreviewSchema } from './mcp-approval.js';
import { mcpSelectionSchema } from './mcp.js';
import { sendMessageSchema } from './message.js';
import { SKILL_PACKAGE_LIMITS } from './skill-files.js';
import {
  pluginReadAtSchema,
  pluginReadLinkSchema,
  pluginReadSourceSchema,
} from './plugin-read.js';

export const pluginSelectionSchema = pluginReadAtSchema
  .extend({
    tools: z
      .array(pluginReadLinkSchema)
      .min(1)
      .max(SKILL_PACKAGE_LIMITS.dependencies),
  })
  .refine(
    ({ tools }) =>
      new Set(tools.map((item) => item.ref)).size === tools.length &&
      new Set(tools.map((item) => item.linkId)).size === tools.length &&
      mcpSelectionSchema.safeParse({
        toolIds: tools.map((item) => item.toolId),
      }).success,
  );
export type PluginSelection = z.infer<typeof pluginSelectionSchema>;

// Only fresh turns on the dedicated route. Reuse both original content
// variants, never the retry branch. The server resolves links independently
// and repeats the combined limit and ambiguity checks after skill activation.
const selection = { pluginSelection: pluginSelectionSchema };
const [content, withSkill] = sendMessageSchema.options;
export const sendPluginMessageSchema = z
  .xor([
    content.omit({ attachments: true, computerDeviceId: true }).extend(selection),
    withSkill.omit({ attachments: true }).extend(selection),
  ])
  .refine(
    ({ mcpSelection, pluginSelection }) =>
      !mcpSelection ||
      mcpSelectionSchema.safeParse({
        toolIds: [
          ...mcpSelection.toolIds,
          ...pluginSelection.tools.map((item) => item.toolId),
        ],
      }).success,
  );
export type SendPluginMessage = z.infer<typeof sendPluginMessageSchema>;

const source = { source: pluginReadSourceSchema };
const [invoke, release] = mcpApprovalPreviewSchema.options;
export const pluginChatApprovalSchema = z
  .discriminatedUnion('phase', [invoke.extend(source), release.extend(source)])
  .refine((item) => item.approvalId !== item.callId);
export type PluginChatApproval = z.infer<typeof pluginChatApprovalSchema>;

// Partition pending attempts by sending protocol, not by tool name. A new
// turn can also contain independently authorized personal calls.
export const mcpApprovalPreviewV2Schema = z.union([
  mcpApprovalPreviewSchema,
  pluginChatApprovalSchema,
]);
export type McpApprovalPreviewV2 = z.infer<typeof mcpApprovalPreviewV2Schema>;
export const mcpApprovalListV2Schema = z
  .strictObject({
    protocolVersion: z.literal(2),
    list: z.array(mcpApprovalPreviewV2Schema),
  })
  .refine(
    ({ list }) =>
      new Set(list.map((item) => item.approvalId)).size === list.length &&
      new Set(list.map((item) => item.callId)).size === list.length,
  );
export type McpApprovalListV2 = z.infer<typeof mcpApprovalListV2Schema>;

import { z } from 'zod';
import { mcpApprovalPreviewSchema } from './mcp-approval.js';
import {
  mcpDecisionSchema,
  mcpInvocationSchema,
  mcpResultSchema,
  pluginOutputSchema,
} from './mcp.js';
import { identifier } from './plugin-package/hosted.js';
import {
  pluginReadLinkSchema,
  pluginReadSourceSchema,
  pluginReadTargetSchema,
} from './plugin-read.js';

const requestId = mcpInvocationSchema.shape.callId;

export const describePluginAppReadSchema = pluginReadTargetSchema.extend({
  viewId: identifier,
  link: pluginReadLinkSchema,
});
export type DescribePluginAppRead = z.infer<typeof describePluginAppReadSchema>;

// Only the trusted host may continue the server-issued request. Neither
// the target nor the reviewed schema can be replaced on prepare or decide.
export const preparePluginAppReadSchema = z.strictObject({
  requestId,
  args: mcpInvocationSchema.shape.arguments.meta({
    type: 'object',
    additionalProperties: true,
  }),
});
export type PreparePluginAppRead = z.infer<typeof preparePluginAppReadSchema>;

// Internal remote dispatch only. No fake turn, SDK method or device frame.
export const pluginAppInvocationSchema = mcpInvocationSchema
  .omit({ conversationId: true, assistantId: true })
  .extend({ kind: z.literal('app') });
export type PluginAppInvocation = z.infer<typeof pluginAppInvocationSchema>;

function distinctIds({
  requestId,
  callId,
  approvalId,
}: {
  requestId: string;
  callId: string;
  approvalId: string;
}) {
  return new Set([requestId, callId, approvalId]).size === 3;
}
export const pluginAppApprovalSchema = mcpApprovalPreviewSchema.options[0]
  .omit({
    conversationId: true,
    assistantId: true,
    modelId: true,
    modelName: true,
  })
  .extend({ requestId, viewId: identifier, source: pluginReadSourceSchema })
  .refine(distinctIds);
export type PluginAppApproval = z.infer<typeof pluginAppApprovalSchema>;

export const decidePluginAppReadSchema = mcpDecisionSchema
  .safeExtend({ requestId, phase: z.literal('invoke') })
  .refine(distinctIds);
export type DecidePluginAppRead = z.infer<typeof decidePluginAppReadSchema>;

export const pluginAppResultSchema = mcpResultSchema
  .extend({ requestId, output: pluginOutputSchema })
  .refine((item) => item.requestId !== item.callId);
export type PluginAppResult = z.infer<typeof pluginAppResultSchema>;

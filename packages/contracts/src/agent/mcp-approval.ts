import { z } from 'zod';
import { availableModelSchema } from './available-model.js';
import {
  mcpApprovalSchema,
  mcpConnectionSchema,
  mcpInvocationSchema,
  mcpResultSchema,
  mcpToolSchema,
} from './mcp.js';
import { skillIdSchema, skillVersionSchema } from './skill.js';
import { looksSensitive } from './skill-files.js';

// A transient preview of the exact payload. Never use a preview as a decision
// or as an invocation. Only the server keeps the binding and the destination URL.
const preview = {
  ...mcpApprovalSchema.shape,
  ...mcpInvocationSchema.shape,
  service: mcpConnectionSchema.shape.label,
  name: mcpToolSchema.shape.name,
  origin: z
    .string()
    .max(262)
    .regex(/^https:\/\/[a-z0-9.-]+$/)
    .refine((value) => URL.canParse(value) && new URL(value).origin === value),
  hasCredential: z.boolean(),
  modelId: availableModelSchema.shape.id,
  modelName: availableModelSchema.shape.name.refine(
    (name) => !looksSensitive(name) && !/[\p{Cc}\p{Cf}]/u.test(name),
  ),
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('direct') }),
    z.strictObject({
      kind: z.literal('skill'),
      skill: z.strictObject({ id: skillIdSchema, version: skillVersionSchema }),
    }),
  ]),
};

export const mcpApprovalPreviewSchema = z
  .discriminatedUnion('phase', [
    z.strictObject({ ...preview, phase: z.literal('invoke') }),
    z.strictObject({
      ...preview,
      phase: z.literal('release'),
      output: mcpResultSchema.shape.output,
    }),
  ])
  .refine((item) => item.approvalId !== item.callId);
export type McpApprovalPreview = z.infer<typeof mcpApprovalPreviewSchema>;
export const mcpApprovalListSchema = z.strictObject({
  list: z.array(mcpApprovalPreviewSchema),
});
export type McpApprovalList = z.infer<typeof mcpApprovalListSchema>;

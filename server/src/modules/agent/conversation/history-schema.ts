import {
  CLOUD_TOOL_LIMITS,
  mcpToolIdSchema,
  skillIdSchema,
  skillToolIdSchema,
  skillVersionSchema,
} from '@best/contracts';
import { z } from 'zod';
import { id, hash } from '../mcp/catalog/catalog-policy.js';
import { isReadAlias } from '../tool/read-gateway.js';

export const skillSchema = z.strictObject({
  id: skillIdSchema,
  version: skillVersionSchema,
});
export const originSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('skill'), skill: skillSchema }),
  z.strictObject({ kind: z.literal('direct') }),
]);
export const toolSchema = z.strictObject({
  id: skillToolIdSchema,
  name: z.string().refine(isReadAlias),
  origin: originSchema,
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const sourceSchema = toolSchema.extend({
  assistantId: z.uuid(),
  bindingHash: digest,
  modelId: z.uuid().optional(),
});
export const callSchema = z.strictObject({
  callId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/),
  source: sourceSchema,
  status: z.enum(['ok', 'invalid', 'denied', 'unavailable', 'timeout']),
  at: z.iso.datetime(),
  pairHash: digest,
  activityHash: digest.optional(),
});
export const failureSchema = z.strictObject({
  ok: z.literal(false),
  reason: z.enum(['invalid', 'denied', 'unavailable', 'timeout']),
  hint: z.string().optional(),
  fields: z.array(z.string()).optional(),
});
export const successSchema = z.strictObject({
  ok: z.literal(true),
  data: z.record(z.string(), z.json()),
});
export const proofSchema = z.strictObject({
  version: z.literal(2),
  assistantId: z.uuid(),
  inherited: z.array(sourceSchema),
  calls: z.array(callSchema).max(CLOUD_TOOL_LIMITS.calls),
});

export const dependencySchema = z.strictObject({
  assistantId: z.uuid(),
  marker: digest,
});
export type ProtectedRef = z.infer<typeof dependencySchema>;
export const releasedCallSchema = z.strictObject({
  linkId: id,
  toolId: mcpToolIdSchema,
  pinHash: digest,
  callId: id,
  argumentsHash: digest,
  outputHash: digest,
  invokeHash: digest,
  releaseHash: digest,
  modelCallId: callSchema.shape.callId,
  activityHash: digest,
  pairHash: digest,
  inputCount: z.int().nonnegative(),
  resultBytes: z.int().positive(),
});
export type ReleasedRecord = z.infer<typeof releasedCallSchema>;
export const protectedHistorySchema = z
  .strictObject({
    personal: proofSchema,
    calls: z.array(releasedCallSchema).max(CLOUD_TOOL_LIMITS.calls),
    inherited: z.array(dependencySchema).max(CLOUD_TOOL_LIMITS.calls),
    modelHash: digest,
    seal: digest.optional(),
  })
  .refine(({ personal, calls, inherited }) => {
    const models = [
      ...personal.calls.map((c) => c.callId),
      ...calls.map((c) => c.modelCallId),
    ];
    const decisions = calls.flatMap((c) => [c.invokeHash, c.releaseHash]);
    return (
      models.length <= CLOUD_TOOL_LIMITS.calls &&
      new Set(models).size === models.length &&
      new Set(decisions).size === decisions.length &&
      new Set(calls.map((c) => c.callId)).size === calls.length &&
      new Set(calls.map((c) => c.activityHash)).size === calls.length &&
      new Set(inherited.map((c) => c.assistantId)).size === inherited.length
    );
  });
export type ProtectedHistory = z.infer<typeof protectedHistorySchema>;
export function textHash(question: string, answer: string) {
  return hash(['chat-text-v3', question, answer]);
}

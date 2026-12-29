import { z } from 'zod';
import { mcpInvocationSchema } from './mcp.js';

const id = z.uuid();
const version = z.int().positive();
const stamp = z.iso.datetime({ offset: true });
const text = (n: number) => z.string().trim().min(1).max(n);
const kind = z.enum(['learn', 'review', 'report', 'news', 'check', 'service']);
const executor = z.enum(['cloud', 'desktop']);
const status = z.enum(['open', 'done', 'ignored']);
export const automationInvocationSchema = mcpInvocationSchema
  .omit({ conversationId: true, assistantId: true })
  .extend({ subscriptionId: id, runId: id });
export type AutomationInvocation = z.infer<typeof automationInvocationSchema>;
export const automationMcpSchema = mcpInvocationSchema
  .pick({ toolId: true, connectionId: true, serviceId: true, revision: true })
  .extend({
    args: text(4096).refine((raw) => {
      try {
        return mcpInvocationSchema.shape.arguments.safeParse(JSON.parse(raw))
          .success;
      } catch {
        return false;
      }
    }),
  });
const timezone = text(80).refine((zone) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
});
const specFields = z.strictObject({
  name: text(80),
  kind,
  prompt: text(6000),
  cycle: z.enum(['daily', 'weekdays', 'weekly']),
  weekday: z.int().min(1).max(7),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timezone,
  executor,
  agentId: text(100).optional(),
  projectId: id.optional(),
  deviceId: id.optional(),
  mcp: automationMcpSchema.optional(),
  modelId: id.optional(),
  storage: z.enum(['none', 'cloud', 'local', 'project']),
  action: z.enum(['none', 'always', 'alert']),
  catchUp: z.boolean(),
  sources: z.string().trim().max(2000).optional(),
  skillId: id.optional(),
  fileIds: z.array(id).max(5).optional(),
});
function validBindings(spec: z.infer<typeof specFields>) {
  if (spec.executor === 'desktop')
    return (
      !spec.mcp &&
      !!spec.deviceId &&
      !!spec.projectId &&
      !!spec.agentId &&
      spec.agentId !== 'best-local' &&
      spec.storage !== 'cloud' &&
      !spec.skillId &&
      !spec.modelId &&
      !spec.fileIds?.length
    );
  return (
    !spec.agentId &&
    !spec.deviceId &&
    !spec.projectId &&
    (spec.storage === 'none' || spec.storage === 'cloud') &&
    new Set(spec.fileIds).size === (spec.fileIds?.length ?? 0)
  );
}
export const automationSpecSchema = specFields.refine(validBindings);
export type AutomationSpec = z.infer<typeof automationSpecSchema>;
export const automationSubscriptionSchema = specFields
  .extend({
    id,
    version,
    enabled: z.boolean(),
    nextRunAt: stamp.nullable(),
    createdAt: stamp,
    updatedAt: stamp,
  })
  .refine(validBindings);
export type AutomationSubscription = z.infer<
  typeof automationSubscriptionSchema
>;
export const automationResultSchema = z.strictObject({
  title: text(160),
  summary: text(600),
  body: text(60000),
  alert: z.boolean(),
  fileId: id.optional(),
  fileName: text(255).optional(),
  localPath: text(2048).optional(),
});
export type AutomationResult = z.infer<typeof automationResultSchema>;
export const automationRunSchema = z.strictObject({
  id,
  subscriptionId: id,
  name: text(80),
  kind,
  executor,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'skipped']),
  scheduledAt: stamp,
  finishedAt: stamp.nullable(),
  error: text(500).optional(),
  output: automationResultSchema.optional(),
  read: z.boolean(),
  starred: z.boolean(),
  manual: z.boolean(),
});
export type AutomationRun = z.infer<typeof automationRunSchema>;
export const actionDraftSchema = z.strictObject({
  title: text(160),
  detail: z.string().trim().max(2000),
  dueAt: stamp.nullable(),
});
export const actionItemSchema = actionDraftSchema.extend({
  id,
  version,
  status,
  createdAt: stamp,
  updatedAt: stamp,
  runId: id.optional(),
  subscriptionId: id.optional(),
});
export type ActionDraft = z.infer<typeof actionDraftSchema>;
export type ActionItem = z.infer<typeof actionItemSchema>;
export const automationSnapshotSchema = z.strictObject({
  subscriptions: z.array(automationSubscriptionSchema),
  templates: z.array(automationSpecSchema),
  runs: z.array(automationRunSchema),
  items: z.array(actionItemSchema),
  nextCursor: id.nullable().optional(),
});
export const automationPageSchema = z.strictObject({ cursor: id.optional() });
export type AutomationPage = z.infer<typeof automationPageSchema>;
export type AutomationSnapshot = z.infer<typeof automationSnapshotSchema>;
export const automationProposalSchema = z.strictObject({
  spec: automationSpecSchema,
  subscriptionId: id.optional(),
  version: version.optional(),
});
export type AutomationProposal = z.infer<typeof automationProposalSchema>;
export const automationInstructionSchema = z.strictObject({
  text: text(6000),
  timezone,
  subscriptionId: id.optional(),
  draft: automationSpecSchema.optional(),
});
export type AutomationInstruction = z.infer<typeof automationInstructionSchema>;
export const automationCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('create'),
    spec: automationSpecSchema,
    requestId: id,
  }),
  z.strictObject({
    op: z.literal('update'),
    id,
    version,
    spec: automationSpecSchema,
  }),
  z.strictObject({
    op: z.literal('enable'),
    id,
    version,
    enabled: z.boolean(),
  }),
  z.strictObject({ op: z.literal('delete'), id, version }),
  z.strictObject({ op: z.literal('run'), id, requestId: id }),
  z
    .strictObject({
      op: z.literal('mark'),
      id,
      read: z.boolean().optional(),
      starred: z.boolean().optional(),
    })
    .refine((v) => v.read !== undefined || v.starred !== undefined),
  z.strictObject({
    op: z.literal('addItem'),
    item: actionDraftSchema,
    requestId: id,
  }),
  z.strictObject({
    op: z.literal('editItem'),
    id,
    version,
    item: actionDraftSchema,
  }),
  z.strictObject({ op: z.literal('itemStatus'), id, version, status }),
  z.strictObject({ op: z.literal('deleteItem'), id, version }),
]);
export type AutomationCommand = z.infer<typeof automationCommandSchema>;
export const automationReceiptSchema = z.strictObject({ id });
export const automationLeaseSchema = z.strictObject({
  id,
  subscriptionId: id,
  token: id,
  spec: automationSpecSchema,
});
export type AutomationLease = z.infer<typeof automationLeaseSchema>;
const leaseFields = { id, deviceId: id, token: id };
export const automationDeviceCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('study'),
    deviceId: id,
    plan: text(550).regex(/^[^\r\n]+$/).optional(),
  }),
  z.strictObject({ op: z.literal('claim'), deviceId: id }),
  z.strictObject({ op: z.literal('heartbeat'), ...leaseFields }),
  z
    .strictObject({
      op: z.literal('finish'),
      ...leaseFields,
      output: automationResultSchema.optional(),
      error: text(500).optional(),
    })
    .refine((v) => !!v.output !== !!v.error && !v.output?.fileId),
]);
export type AutomationDeviceCommand = z.infer<
  typeof automationDeviceCommandSchema
>;
export const automationDeviceReplySchema = z.strictObject({
  lease: automationLeaseSchema.nullable(),
  wantsStudy: z.boolean().optional(),
});

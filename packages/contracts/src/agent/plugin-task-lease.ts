import { z } from 'zod';
import { ErrorCode } from '../common/error-code.js';
import { errorResponseSchema } from '../common/response.schema.js';
import {
  pluginParamsSchema,
  pluginReceiptSchema,
  resolvePluginSchema,
} from './plugin.js';

export const PLUGIN_TASK_LEASE_MS = 15_000;
export const PLUGIN_TASK_LEASE_RENEW_MS = 5_000;

// The installation is in the route. No device, task, or client clock on the wire.
export const renewPluginTaskLeaseSchema = resolvePluginSchema.extend({
  revisionId: pluginParamsSchema.shape.installationId,
});
export type RenewPluginTaskLease = z.infer<typeof renewPluginTaskLeaseSchema>;

// The host must match the response to its live login and original target.
// leaseMs bounds time from request start, never from response arrival.
export const pluginTaskLeaseSchema = pluginParamsSchema.extend({
  userId: pluginReceiptSchema.shape.userId,
  version: renewPluginTaskLeaseSchema.shape.expectedVersion,
  revisionId: renewPluginTaskLeaseSchema.shape.revisionId,
  leaseMs: z.literal(PLUGIN_TASK_LEASE_MS),
});
export type PluginTaskLease = z.infer<typeof pluginTaskLeaseSchema>;

// Preserve the literal wire type for clients that do not import the enum.
export const PLUGIN_TASK_BUSY: 40001 = ErrorCode.PLUGIN_TASK_BUSY;
export const pluginTaskBusyResponseSchema = errorResponseSchema
  .omit({ errors: true })
  .extend({ code: z.literal(PLUGIN_TASK_BUSY) })
  .strict();
export type PluginTaskBusyResponse = z.infer<
  typeof pluginTaskBusyResponseSchema
>;

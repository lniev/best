import { z } from 'zod';
import { looksSensitive } from './skill-files.js';

export const PLUGIN_SQUARES_TARGET = 'math.squares';
export const PLUGIN_SDK_LIMITS = {
  frameLength: 32768,
  count: 10000,
  pageSize: 100,
  defaultPageSize: 20,
} as const;

export const pluginSdkIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);

// Only for short host-authored UI text. This cannot sanitize arbitrary
// plugin output, exceptions or task inputs for display.
const displayText = z
  .string()
  .min(1)
  .max(128)
  .refine((text) => {
    const normalized = text.normalize('NFKC');
    return (
      text === text.trim() &&
      !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>/\\=]/u.test(normalized) &&
      !looksSensitive(normalized)
    );
  });

export const pluginSdkErrorCodeSchema = z.enum([
  'CANCELLED',
  'DENIED',
  'UNSUPPORTED',
  'NOT_READY',
  'INVALID_REQUEST',
  'CONFLICT',
  'STALE_CONTEXT',
  'ACCESS_REVOKED',
  'TIMEOUT',
  'DISCONNECTED',
  'RESULT_EXPIRED',
]);
export type PluginSdkErrorCode = z.infer<typeof pluginSdkErrorCodeSchema>;
export const pluginSdkErrorSchema = z.strictObject({
  code: pluginSdkErrorCodeSchema,
  message: displayText,
});
export type PluginSdkError = z.infer<typeof pluginSdkErrorSchema>;

const count = z.int().positive().max(PLUGIN_SDK_LIMITS.count);
const squares = z.literal(PLUGIN_SQUARES_TARGET);
const compare = z.literal('reader.compare');
export const pluginTaskTargetSchema = z.union([squares, compare]);
export type PluginTaskTarget = z.infer<typeof pluginTaskTargetSchema>;

// Recognizing the reserved file operation allows a structured rejection.
// Neither a target nor a well-formed reference grants any access.
export const pluginServiceCallSchema = z.discriminatedUnion('target', [
  z.strictObject({
    target: squares,
    input: z.strictObject({ count }),
  }),
  z.strictObject({
    target: compare,
    input: z.strictObject({ fileGroupRef: pluginSdkIdSchema }),
  }),
]);
export type PluginServiceCall = z.infer<typeof pluginServiceCallSchema>;

const progress = z
  .strictObject({ completed: z.int().nonnegative(), total: count })
  .refine((p) => p.completed <= p.total);
const snapshot = z.strictObject({
  taskId: pluginSdkIdSchema,
  seq: z.int().positive(),
  progress: progress.optional(),
  label: displayText.max(64).optional(),
});
const cancelling = snapshot.extend({ state: z.literal('cancelling') });
const terminal = [
  snapshot
    .extend({
      state: z.literal('succeeded'),
      result: z.enum(['available', 'expired']),
    })
    .refine((s) => !s.progress || s.progress.completed === s.progress.total),
  snapshot.extend({ state: z.literal('failed'), error: pluginSdkErrorSchema }),
  snapshot.extend({ state: z.literal('cancelled') }),
  snapshot.extend({ state: z.literal('interrupted') }),
] as const;

export const pluginTaskCancelResultSchema = z.discriminatedUnion('state', [
  cancelling,
  ...terminal,
]);
export type PluginTaskCancelResult = z.infer<
  typeof pluginTaskCancelResultSchema
>;
export const pluginTaskSnapshotSchema = z.discriminatedUnion('state', [
  snapshot
    .extend({ state: z.literal('queued') })
    .refine((s) => !s.progress?.completed),
  snapshot.extend({ state: z.literal('running') }),
  snapshot.extend({ state: z.literal('waiting_user') }),
  cancelling,
  ...terminal,
]);
export type PluginTaskSnapshot = z.infer<typeof pluginTaskSnapshotSchema>;

export const pluginTaskLookupSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('accepted'),
    task: pluginTaskSnapshotSchema,
  }),
  z.strictObject({ status: z.literal('not_accepted') }),
  z.strictObject({ status: z.literal('unknown') }),
]);
export type PluginTaskLookup = z.infer<typeof pluginTaskLookupSchema>;

const item = z
  .strictObject({ index: count, square: z.int().positive() })
  .refine((i) => i.square === i.index ** 2);
export const pluginTaskResultPageSchema = z
  .strictObject({
    items: z.array(item).max(PLUGIN_SDK_LIMITS.pageSize),
    nextCursor: pluginSdkIdSchema.optional(),
  })
  .refine(
    ({ items, nextCursor }) =>
      (!nextCursor ||
        (items.length > 0 &&
          items[items.length - 1].index < PLUGIN_SDK_LIMITS.count)) &&
      items.every((i, n) => !n || i.index === items[n - 1].index + 1),
  );
export type PluginTaskResultPage = z.infer<typeof pluginTaskResultPageSchema>;

// Adjacent host commits only. A fresh snapshot after a gap may have skipped
// several states and must not be interpreted as a single transition.
export function canUpdatePluginTask(
  previous: PluginTaskSnapshot,
  next: PluginTaskSnapshot,
) {
  if (previous.taskId !== next.taskId || next.seq !== previous.seq + 1)
    return false;
  if (
    previous.progress &&
    (previous.progress.total !== next.progress?.total ||
      previous.progress.completed > next.progress.completed)
  )
    return false;

  switch (previous.state) {
    case 'queued':
    case 'waiting_user':
    case 'running':
      return (
        next.state === 'running' ||
        next.state === 'waiting_user' ||
        next.state === 'cancelling' ||
        next.state === 'failed' ||
        next.state === 'interrupted' ||
        (previous.state === 'running' && next.state === 'succeeded')
      );
    case 'cancelling':
      return (
        next.state === 'cancelled' ||
        next.state === 'failed' ||
        next.state === 'interrupted'
      );
    case 'succeeded':
      return (
        next.state === 'succeeded' &&
        previous.result === 'available' &&
        next.result === 'expired' &&
        previous.progress?.total === next.progress?.total
      );
    case 'failed':
    case 'cancelled':
    case 'interrupted':
      return false;
  }
}

export function classifyPluginTaskEvent(
  previous: PluginTaskSnapshot,
  next: PluginTaskSnapshot,
) {
  if (previous.taskId !== next.taskId || next.seq <= previous.seq)
    return 'ignore';
  return canUpdatePluginTask(previous, next) ? 'apply' : 'refresh';
}

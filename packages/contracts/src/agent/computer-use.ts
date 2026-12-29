import { z } from 'zod';

const computerUseIdSchema = z.uuid();
const computerUseCountSchema = z.int().min(0);
const computerUseLabelSchema = z.string().min(1).max(256);
const computerUseOptionalStringSchema = (max: number) => z.string().max(max).optional();

export const COMPUTER_USE_PREVIEW_MAX_LENGTH = 8 * 1024 * 1024;
export const computerUsePreviewSchema = z.strictObject({
  dataUrl: z
    .string()
    .max(COMPUTER_USE_PREVIEW_MAX_LENGTH)
    .refine(
      (value) => /^data:image\/(png|jpeg|webp);base64,/.test(value),
      'preview must be a png, jpeg, or webp base64 data URL',
    ),
  at: computerUseCountSchema,
});
export type ComputerUsePreview = z.infer<typeof computerUsePreviewSchema>;

export const computerUseApprovalSchema = z.strictObject({
  id: computerUseIdSchema,
  message: z.string().max(8192),
  choices: z.array(computerUseLabelSchema).max(8),
});
export type ComputerUseApproval = z.infer<typeof computerUseApprovalSchema>;

export const computerUseHistoryEntrySchema = z.strictObject({
  label: z.string().max(256),
  at: computerUseCountSchema,
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
});
export type ComputerUseHistoryEntry = z.infer<typeof computerUseHistoryEntrySchema>;

const computerUseCloudSchema = z.strictObject({
  phase: z.enum(['off', 'connecting', 'online', 'error']),
  name: z.string().max(256).optional(),
  id: z.uuid().optional(),
  error: z.string().max(2048).optional(),
});

export const COMPUTER_USE_GRANTS_MAX = 128;
const computerUseSubjectSchema = z.union([
  z.string().regex(/^[a-f0-9]{64}$/),
  z.literal('input'),
]);
export const computerUseGrantSchema = z
  .strictObject({
    id: computerUseIdSchema,
    source: z.enum(['local', 'cloud']),
    kind: z.enum(['app', 'input']),
    name: z.string().min(1).max(200),
    subjectId: computerUseSubjectSchema,
  })
  .refine((value) => value.kind !== 'input' || value.subjectId === 'input', {
    path: ['subjectId'],
    message: 'input grant subjectId must be "input"',
  })
  .refine((value) => value.kind !== 'app' || value.subjectId !== 'input', {
    path: ['subjectId'],
    message: 'app grant subjectId must be a digest',
  });
export type ComputerUseGrant = z.infer<typeof computerUseGrantSchema>;
export const computerUseCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({ op: z.literal('refresh') }),
  z.strictObject({ op: z.literal('enable'), enabled: z.boolean() }),
  z.strictObject({ op: z.literal('cloud'), enabled: z.boolean() }),
  z.strictObject({ op: z.literal('stop'), taskId: computerUseIdSchema }),
  z.strictObject({
    op: z.literal('decide'),
    id: computerUseIdSchema,
    choice: z.int().min(0).max(7).nullable(),
  }),
  z.strictObject({
    op: z.literal('settings'),
    permission: z.enum(['accessibility', 'screenRecording']),
  }),
  z.strictObject({ op: z.literal('clear') }),
  z.strictObject({ op: z.literal('forget'), id: computerUseIdSchema }),
]);
export type ComputerUseCommand = z.infer<typeof computerUseCommandSchema>;

export const computerUseStateSchema = z.strictObject({
  userId: z.int().min(1),
  revision: computerUseCountSchema,
  enabled: z.boolean(),
  installed: z.boolean(),
  accessibility: z.boolean(),
  screenRecording: z.boolean(),
  locked: z.boolean(),
  version: z.string().max(128).optional(),
  phase: z.enum([
    'idle',
    'starting',
    'ready',
    'running',
    'waiting',
    'stopped',
    'error',
  ]),
  taskId: computerUseIdSchema.optional(),
  projectId: computerUseIdSchema.optional(),
  conversationId: computerUseIdSchema.optional(),
  agentName: computerUseOptionalStringSchema(256),
  action: computerUseOptionalStringSchema(512),
  error: computerUseOptionalStringSchema(2048),
  approval: computerUseApprovalSchema.optional(),
  preview: computerUsePreviewSchema.optional(),
  history: z.array(computerUseHistoryEntrySchema).max(50),
  allowedApps: z.array(z.string().max(512)).max(64),
  cloud: computerUseCloudSchema.optional(),
  remembered: z.array(computerUseGrantSchema).max(COMPUTER_USE_GRANTS_MAX).optional(),
});
export type ComputerUseState = z.infer<typeof computerUseStateSchema>;

import { z } from 'zod';
import { remoteBrowserActionSchema } from './workbench.js';

export const ISOLATED_BROWSER_ID = '6c1da535-6a17-4b44-aa4a-128783b60be1';

const CLOUD_COMPUTER_TEXT_MAX_LENGTH = 12_000;
const CLOUD_COMPUTER_IMAGE_MAX_LENGTH = 6 * 1024 * 1024;

const printableString = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      (value) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029]/u.test(value),
      'must be a printable string without control or invisible characters',
    );

const nonEmptyPrintableString = (max: number) =>
  printableString(max).refine((value) => value.trim().length > 0, 'must not be empty');

const appNameSchema = nonEmptyPrintableString(180).refine(
  (value) => !value.includes('/') && !value.includes('\\'),
  'must not contain path separators',
);

const windowIdSchema = nonEmptyPrintableString(128);
const elementIdSchema = nonEmptyPrintableString(128);

const coordinateSchema = z.int().min(0).max(16_384);

const keySchema = z.enum([
  'Return',
  'Enter',
  'Tab',
  'Space',
  'Escape',
  'Backspace',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

const textSchema = z
  .string()
  .min(1)
  .max(1000)
  .refine((value) => !value.includes('\u0000') && !value.includes('\t') && !/[\r\n]/.test(value), 'must not contain NUL, Tab or line breaks');

export const cloudComputerActionSchema = z
  .strictObject({
    action: z.enum(['windows', 'observe', 'screenshot', 'invoke', 'click', 'type', 'press', 'scroll']),
    app: appNameSchema,
    windowId: windowIdSchema.optional(),
    elementId: elementIdSchema.optional(),
    x: coordinateSchema.optional(),
    y: coordinateSchema.optional(),
    text: textSchema.optional(),
    key: keySchema.optional(),
    direction: z.enum(['up', 'down']).optional(),
    amount: z.int().min(1).max(10).optional(),
  })
  .superRefine((value, ctx) => {
    const allowed: Record<string, readonly string[]> = {
      windows: ['action', 'app'],
      observe: ['action', 'app', 'windowId'],
      screenshot: ['action', 'app', 'windowId'],
      invoke: ['action', 'app', 'windowId', 'elementId'],
      click: ['action', 'app', 'windowId', 'x', 'y'],
      type: ['action', 'app', 'windowId', 'text'],
      press: ['action', 'app', 'windowId', 'key'],
      scroll: ['action', 'app', 'windowId', 'direction', 'amount'],
    };
    const required: Record<string, readonly string[]> = {
      windows: ['app'],
      observe: ['windowId'],
      screenshot: ['windowId'],
      invoke: ['windowId', 'elementId'],
      click: ['windowId', 'x', 'y'],
      type: ['windowId', 'text'],
      press: ['windowId', 'key'],
      scroll: ['windowId', 'direction'],
    };
    const record = value as Record<string, unknown>;
    const permitted = allowed[value.action];
    for (const field of Object.keys(record)) {
      if (field !== 'action' && !permitted.includes(field) && record[field] !== undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: `field ${field} is not allowed for action ${value.action}` });
      }
    }
    for (const field of required[value.action] ?? []) {
      if (record[field] === undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: `${field} is required for action ${value.action}` });
      }
    }
  });
export type CloudComputerAction = z.infer<typeof cloudComputerActionSchema>;

const base64Schema = z
  .string()
  .max(CLOUD_COMPUTER_IMAGE_MAX_LENGTH)
  .refine(
    (value) => /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0,
    'must be valid base64',
  );

export const cloudComputerResultSchema = z
  .strictObject({
    ok: z.boolean(),
    text: z.string().max(CLOUD_COMPUTER_TEXT_MAX_LENGTH),
    image: z
      .strictObject({
        mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
        data: base64Schema,
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.ok && value.image !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['image'], message: 'image is not allowed when ok is false' });
    }
  });
export type CloudComputerResult = z.infer<typeof cloudComputerResultSchema>;

export const cloudComputerDeviceSchema = z.strictObject({
  id: z.uuid(),
  name: nonEmptyPrintableString(80),
  kind: z.enum(['browser', 'isolated']).optional(),
});
export type CloudComputerDevice = z.infer<typeof cloudComputerDeviceSchema>;

export const cloudComputerDeviceListSchema = z.strictObject({
  list: z.array(cloudComputerDeviceSchema).max(13),
});
export type CloudComputerDeviceList = z.infer<typeof cloudComputerDeviceListSchema>;

// Short-lived, unlisted channel for a single conversation. No project path
// or project identifier is part of the model-facing request.
export const cloudProjectDeviceSchema = cloudComputerDeviceSchema.extend({
  kind: z.literal('project'),
  conversationId: z.uuid(),
});
export type CloudProjectDevice = z.infer<typeof cloudProjectDeviceSchema>;

export const cloudProjectRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('open'),
    userId: z.int().positive(),
    projectId: z.uuidv4(),
    conversationId: z.uuid(),
    deviceId: z.uuidv4(),
  }),
  z.strictObject({ op: z.literal('close'), deviceId: z.uuidv4() }),
]);
export type CloudProjectRequest = z.infer<typeof cloudProjectRequestSchema>;

export const cloudProjectFileActionSchema = z.strictObject({
  fileOp: z.enum(['search', 'read']),
  query: printableString(200).optional(),
  path: nonEmptyPrintableString(1024).refine((path) =>
    !path.includes('\\') && !path.includes(':') &&
    path.split('/').every((part) => !!part && !part.startsWith('.') && part.length <= 255),
  ).optional(),
  startLine: z.int().positive().max(1_000_000).optional(),
  endLine: z.int().positive().max(1_000_000).optional(),
}).refine((input) =>
  input.fileOp === 'search'
    ? input.query !== undefined && !input.path && !input.startLine && !input.endLine
    : !!input.path && input.query === undefined &&
      (input.endLine ?? Infinity) >= (input.startLine ?? 1),
);
export type CloudProjectFileAction = z.infer<typeof cloudProjectFileActionSchema>;

export const cloudDeviceActionSchema = z.union([
  cloudComputerActionSchema,
  remoteBrowserActionSchema,
  cloudProjectFileActionSchema,
]);
export type CloudDeviceAction = z.infer<typeof cloudDeviceActionSchema>;
export const cloudComputerJobSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  assistantId: z.uuid(),
  action: cloudDeviceActionSchema,
});
export type CloudComputerJob = z.infer<typeof cloudComputerJobSchema>;

export const cloudComputerPollSchema = z.strictObject({
  job: cloudComputerJobSchema.nullable(),
  activeAssistantId: z.uuid().nullable(),
});
export type CloudComputerPoll = z.infer<typeof cloudComputerPollSchema>;

export const cloudComputerReplySchema = z.strictObject({
  id: z.uuid(),
  assistantId: z.uuid(),
  result: cloudComputerResultSchema,
});
export type CloudComputerReply = z.infer<typeof cloudComputerReplySchema>;

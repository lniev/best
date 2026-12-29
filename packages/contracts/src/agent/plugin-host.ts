import { z } from 'zod';

export const pluginHostActionSchema = z.enum([
  'browser.open',
  'browser.read',
  'terminal.run',
  'services.list',
  'services.logs',
  'services.restart',
  'files.list',
  'files.read',
  'files.write',
]);

const httpOrHttpsUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => {
    if (
      !/^https?:\/\/[^/]/i.test(value) ||
      /[\s\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    )
      return false;
    try {
      const url = new URL(value);
      return !!url.hostname && !url.username && !url.password;
    } catch {
      return false;
    }
  });

const singleLineCommandSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value),
  );

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());

const relativePathSchema = z
  .string()
  .max(1024)
  .refine(
    (value) =>
      !/^[a-z]:/i.test(value) &&
      !/[\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value) &&
      value
        .split('/')
        .every(
          (segment) =>
            !!segment &&
            segment.length <= 255 &&
            segment !== '.' &&
            segment !== '..',
        ),
  );

const optionalRootPathSchema = z
  .union([z.literal(''), relativePathSchema])
  .optional();
const contentSchema = z
  .string()
  .max(12000)
  .refine(
    (value) =>
      !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value.replace(/[\t\r\n]/g, '')),
  );

const browserOpenCallSchema = z.strictObject({
  action: z.literal('browser.open'),
  url: httpOrHttpsUrlSchema,
});

const browserReadCallSchema = z.strictObject({
  action: z.literal('browser.read'),
});

const terminalRunCallSchema = z.strictObject({
  action: z.literal('terminal.run'),
  command: singleLineCommandSchema,
});

const servicesListCallSchema = z.strictObject({
  action: z.literal('services.list'),
});

const servicesLogsCallSchema = z.strictObject({
  action: z.literal('services.logs'),
  serviceId: uuidSchema,
});

const servicesRestartCallSchema = z.strictObject({
  action: z.literal('services.restart'),
  serviceId: uuidSchema,
});

const filesListCallSchema = z.strictObject({
  action: z.literal('files.list'),
  path: optionalRootPathSchema,
});

const filesReadCallSchema = z.strictObject({
  action: z.literal('files.read'),
  path: relativePathSchema,
});

const filesWriteCallSchema = z.strictObject({
  action: z.literal('files.write'),
  path: relativePathSchema,
  content: contentSchema,
});

export const pluginHostCallSchema = z.discriminatedUnion('action', [
  browserOpenCallSchema,
  browserReadCallSchema,
  terminalRunCallSchema,
  servicesListCallSchema,
  servicesLogsCallSchema,
  servicesRestartCallSchema,
  filesListCallSchema,
  filesReadCallSchema,
  filesWriteCallSchema,
]);

export const pluginHostResultSchema = z.strictObject({
  action: pluginHostActionSchema,
  text: z.string().max(20000),
  truncated: z.boolean().optional(),
});

export type PluginHostCall = z.infer<typeof pluginHostCallSchema>;
export type PluginHostResult = z.infer<typeof pluginHostResultSchema>;

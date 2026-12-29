import { z } from 'zod';

export const devServiceIdSchema = z.uuid().refine((value) => value === value.toLowerCase());
export const devServiceProjectIdSchema = z.uuid();

// Commands are stored verbatim; reject control characters and line breaks
// instead of silently rewriting user input.
const devServiceCommandSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.trim().length > 0 && !/[\p{Cc}\p{Bidi_Control}]/u.test(value));

export const devServiceRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), projectId: devServiceProjectIdSchema }),
  z.strictObject({
    op: z.literal('register'),
    projectId: devServiceProjectIdSchema,
    serviceId: devServiceIdSchema,
    command: devServiceCommandSchema,
  }),
  z.strictObject({
    op: z.literal('logs'),
    projectId: devServiceProjectIdSchema,
    serviceId: devServiceIdSchema,
  }),
  z.strictObject({
    op: z.literal('restart'),
    projectId: devServiceProjectIdSchema,
    serviceId: devServiceIdSchema,
  }),
  z.strictObject({
    op: z.literal('forget'),
    projectId: devServiceProjectIdSchema,
    serviceId: devServiceIdSchema,
  }),
]);
export type DevServiceRequest = z.infer<typeof devServiceRequestSchema>;

export const devServiceToolInputSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({ op: z.literal('logs'), serviceId: devServiceIdSchema }),
  z.strictObject({ op: z.literal('restart'), serviceId: devServiceIdSchema }),
]);
export type DevServiceToolInput = z.infer<typeof devServiceToolInputSchema>;

export const devServiceToolShape = {
  op: z.enum(['list', 'logs', 'restart']),
  serviceId: devServiceIdSchema.optional(),
};

export function validDevServiceToolInput(input: unknown): boolean {
  return devServiceToolInputSchema.safeParse(input).success;
}

export const devServiceSchema = z.strictObject({
  id: devServiceIdSchema,
  port: z.int().min(1).max(65535),
  name: z.string().min(1).max(256),
  cwd: z.string().min(1).max(4096),
  command: devServiceCommandSchema.optional(),
  source: z.enum(['external', 'managed']),
  state: z.enum(['running', 'stopped', 'starting', 'occupied', 'failed']),
  canReadLogs: z.boolean(),
});
export type DevService = z.infer<typeof devServiceSchema>;

export const DEV_SERVICE_MAX_RESULT_CHARS = 32768;

export const devServiceResultSchema = z.strictObject({
  services: z.array(devServiceSchema).max(64).optional(),
  output: z.string().max(DEV_SERVICE_MAX_RESULT_CHARS).optional(),
  service: devServiceSchema.optional(),
});
export type DevServiceResult = z.infer<typeof devServiceResultSchema>;

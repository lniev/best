import { z } from 'zod';
import { ErrorCode } from './error-code.js';

export const fieldErrorSchema = z.object({
  field: z.string(),
  message: z.string().min(1),
});

export const errorResponseSchema = z.object({
  code: z.enum(ErrorCode),
  message: z.string().min(1),
  data: z.null(),
  requestId: z.string().min(1),
  errors: z.array(fieldErrorSchema).optional(),
});

export function successResponseSchema<TSchema extends z.ZodType>(
  dataSchema: TSchema,
) {
  return z.object({
    code: z.literal(0),
    message: z.string().min(1),
    data: dataSchema,
    requestId: z.string().min(1),
  });
}

export type FieldError = z.infer<typeof fieldErrorSchema>;
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
export type SuccessResponse<T> = z.infer<
  ReturnType<typeof successResponseSchema<z.ZodType<T>>>
>;
export type ApiResponse<T> = SuccessResponse<T> | ErrorResponse;

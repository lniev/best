import { ErrorCode, errorResponseSchema } from '@best/contracts';
import { ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import { errorDefinitions } from '../constants/error-code.js';

export function ApiBusinessErrorResponse(
  code: ErrorCode,
  description?: string,
) {
  const { status, message } = errorDefinitions[code];
  const schema = errorResponseSchema.extend({
    code: z.literal(code),
    message: z.literal(message),
  });
  return ApiResponse({
    status,
    description: description ?? message,
    standardSchema:
      code === ErrorCode.INVALID_PARAMS
        ? schema
        : schema.omit({ errors: true }),
  });
}

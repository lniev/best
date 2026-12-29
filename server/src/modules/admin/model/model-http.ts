import {
  ErrorCode,
  errorResponseSchema,
  modelUserSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  applyDecorators,
  type ExecutionContext,
  Header,
  HttpCode,
  HttpStatus,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';

export type ModelRequest = Request & { user: { sub: string } };

export function modelUserId(request: ModelRequest) {
  const id = modelUserSchema.shape.id.safeParse(Number(request.user.sub));
  if (!id.success || String(id.data) !== request.user.sub) {
    throw new BusinessException(ErrorCode.TOKEN_INVALID);
  }
  return id.data;
}

export function ModelResponses() {
  return applyDecorators(
    ApiBearerAuth(),
    ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS),
    ApiUnauthorizedResponse({
      description: '缺少访问令牌、令牌无效或过期、账号不存在或已停用',
      standardSchema: errorResponseSchema.omit({ errors: true }).extend({
        code: z.literal([
          ErrorCode.UNAUTHORIZED,
          ErrorCode.TOKEN_INVALID,
          ErrorCode.TOKEN_EXPIRED,
        ]),
      }),
    }),
    ApiBusinessErrorResponse(ErrorCode.INTERNAL_ERROR),
  );
}

const emptyQuery = z.strictObject({});

export function ModelOperation(
  operationId: string,
  summary: string,
  schema: z.ZodType,
  input?: 'query' | 'body',
) {
  return applyDecorators(
    HttpCode(HttpStatus.OK),
    Header('Cache-Control', 'no-store'),
    ApiOperation({ operationId, summary }),
    ApiOkResponse({ standardSchema: successResponseSchema(schema) }),
    SerializeOptions({ schema }),
    // Reject undeclared inputs without generating a requestBody for bodyless actions.
    UseGuards({
      canActivate(context: ExecutionContext) {
        const request = context.switchToHttp().getRequest<Request>();
        if (
          (input !== 'query' && !emptyQuery.safeParse(request.query).success) ||
          (input !== 'body' &&
            (Number(request.headers['content-length'] ?? 0) > 0 ||
              request.headers['transfer-encoding'] !== undefined))
        ) {
          throw new BusinessException(ErrorCode.INVALID_PARAMS);
        }
        return true;
      },
    }),
  );
}

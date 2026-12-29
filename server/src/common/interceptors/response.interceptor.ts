import { ErrorCode, type SuccessResponse } from '@best/contracts';
import {
  type CallHandler,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  type NestInterceptor,
  StreamableFile,
} from '@nestjs/common';
import { SSE_METADATA } from '@nestjs/common/constants.js';
import { isStreamingBody } from '@nestjs/common/utils/is-streaming-body.util.js';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { catchError, map } from 'rxjs';
import { ResponseMessage } from '../decorators/response-message.decorator.js';
import { BusinessException } from '../exceptions/business.exception.js';
import { getRequestId } from '../request-id.js';

@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const response = context.switchToHttp().getResponse<Response>();
    const requestId = getRequestId(response);
    const handler = context.getHandler();
    if (this.reflector.get<boolean>(SSE_METADATA, handler)) {
      // Once SSE starts, Nest writes exception messages directly into events.
      return next.handle().pipe(
        catchError((error: unknown) => {
          if (!response.headersSent) throw error;
          throw new BusinessException(ErrorCode.INTERNAL_ERROR);
        }),
      );
    }

    const message =
      this.reflector.getAllAndOverride(ResponseMessage, [
        handler,
        context.getClass(),
      ]) ?? 'success';

    return next.handle().pipe(
      map((data: unknown) => {
        if (
          response.headersSent ||
          response.statusCode === HttpStatus.NO_CONTENT ||
          typeof data === 'string' ||
          data instanceof StreamableFile ||
          Buffer.isBuffer(data) ||
          isStreamingBody(data)
        ) {
          return data;
        }
        return {
          code: 0,
          message,
          data: data ?? null,
          requestId,
        } satisfies SuccessResponse<unknown>;
      }),
    );
  }
}

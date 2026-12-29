import { ErrorCode, type ErrorResponse } from '@best/contracts';
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { errorDefinitions } from '../constants/error-code.js';
import { BusinessException } from '../exceptions/business.exception.js';
import { FieldValidationException } from '../pipes/request-validation.pipe.js';
import { getRequestId } from '../request-id.js';

const httpCodes: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: ErrorCode.INVALID_PARAMS,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.INVALID_PARAMS,
  [HttpStatus.UNAUTHORIZED]: ErrorCode.UNAUTHORIZED,
  [HttpStatus.FORBIDDEN]: ErrorCode.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: ErrorCode.NOT_FOUND,
  [HttpStatus.CONFLICT]: ErrorCode.CONFLICT,
  [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.TOO_MANY_REQUESTS,
};

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent) {
      response.end();
      return;
    }

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;
    const code =
      exception instanceof BusinessException
        ? exception.code
        : (httpCodes[status] ?? ErrorCode.INTERNAL_ERROR);

    response
      .status(status)
      .type('application/json')
      .json({
        code,
        message: errorDefinitions[code].message,
        data: null,
        requestId: getRequestId(response),
        ...(exception instanceof FieldValidationException
          ? { errors: exception.errors }
          : {}),
      } satisfies ErrorResponse);
  }
}

import type { ErrorCode } from '@best/contracts';
import { HttpException } from '@nestjs/common';
import { errorDefinitions } from '../constants/error-code.js';

export class BusinessException extends HttpException {
  constructor(readonly code: ErrorCode) {
    const { message, status } = errorDefinitions[code];
    super(message, status);
  }
}

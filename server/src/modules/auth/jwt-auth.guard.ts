import { ErrorCode } from '@best/contracts';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import type { Request } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../common/exceptions/business.exception.js';

const claimsSchema = z.object({
  sub: z.string().regex(/^[0-9]+$/),
  exp: z.int(),
});

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { user?: { sub: string } }>();
    const authorization = request.headers.authorization;
    if (!authorization) {
      throw new BusinessException(ErrorCode.UNAUTHORIZED);
    }
    const token = /^Bearer (\S+)$/i.exec(authorization)?.[1];
    if (!token) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }

    try {
      const { sub } = claimsSchema.parse(await this.jwt.verifyAsync(token));
      request.user = { sub };
      return true;
    } catch (error) {
      throw new BusinessException(
        error instanceof TokenExpiredError
          ? ErrorCode.TOKEN_EXPIRED
          : ErrorCode.TOKEN_INVALID,
      );
    }
  }
}

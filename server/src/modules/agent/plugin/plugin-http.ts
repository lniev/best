import {
  ErrorCode,
  PLUGIN_TASK_BUSY,
  errorResponseSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  applyDecorators,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  SerializeOptions,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import { protectedDomains } from './plugin-target.js';

export type PluginSession = AuthLogin & {
  domains: string[];
  signal: AbortSignal;
  assertLive(): void;
  assertCurrent(): Promise<void>;
};

type PluginRequest = Request & { pluginSession: PluginSession };

export function pluginNoStore(
  request: Request,
  response: Response,
  next: NextFunction,
) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  // A conditional 304 cannot establish a fresh installation or session.
  delete request.headers['if-none-match'];
  delete request.headers['if-modified-since'];
  next();
}

@Injectable()
export class PluginGuard implements CanActivate {
  constructor(
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
    @Inject(JwtService) private readonly jwt: JwtService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<PluginRequest>();
    const response = http.getResponse<Response>();
    if (
      request.originalUrl.includes('?') ||
      (request.method === 'GET'
        ? Number(request.headers['content-length'] ?? 0) > 0 ||
          request.headers['transfer-encoding'] !== undefined
        : !['POST', 'PUT', 'PATCH'].includes(request.method) ||
          !request.is('application/json'))
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);

    const login = await this.sessions.current(request);
    if (!login) throw new BusinessException(ErrorCode.TOKEN_INVALID);
    // JwtAuthGuard and current() have verified this same token, including exp.
    const { exp } = this.jwt.decode<{ exp: number }>(
      request.headers.authorization!.slice(7),
    );
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    const assertLive = () => {
      if (response.destroyed || controller.signal.aborted)
        throw new BusinessException(ErrorCode.TOKEN_INVALID);
      if (Date.now() >= exp * 1000)
        throw new BusinessException(ErrorCode.TOKEN_EXPIRED);
    };
    assertLive();
    request.pluginSession = {
      ...login,
      domains: protectedDomains(request),
      signal: controller.signal,
      assertLive,
      assertCurrent: async () => {
        assertLive();
        const current = await this.sessions.current(request);
        if (
          current?.userId !== login.userId ||
          current.sessionId !== login.sessionId
        )
          throw new BusinessException(ErrorCode.TOKEN_INVALID);
        assertLive();
      },
    };
    return true;
  }
}

export const CurrentPluginSession = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<PluginRequest>().pluginSession,
);

export function PluginResponses() {
  return applyDecorators(
    ApiBearerAuth(),
    ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS),
    ApiBusinessErrorResponse(ErrorCode.FORBIDDEN),
    ApiBusinessErrorResponse(ErrorCode.NOT_FOUND),
    ApiBusinessErrorResponse(ErrorCode.CONFLICT),
    ApiBusinessErrorResponse(ErrorCode.TOO_MANY_REQUESTS),
    ApiBusinessErrorResponse(ErrorCode.INTERNAL_ERROR),
    ApiUnauthorizedResponse({
      description: '未登录、访问令牌无效或过期',
      standardSchema: errorResponseSchema.omit({ errors: true }).extend({
        code: z.literal([
          ErrorCode.UNAUTHORIZED,
          ErrorCode.TOKEN_INVALID,
          ErrorCode.TOKEN_EXPIRED,
        ]),
      }),
    }),
  );
}

export function PluginUnavailableResponse() {
  return ApiServiceUnavailableResponse({
    description: '插件修订或存储暂不可用，写入结果请查询回执',
    standardSchema: errorResponseSchema.omit({ errors: true }).extend({
      code: z.literal(ErrorCode.INTERNAL_ERROR),
    }),
  });
}

export function PluginUploadResponses() {
  return applyDecorators(
    PluginUnavailableResponse(),
    ApiPayloadTooLargeResponse({
      description: '上传 JSON 超过 1.5 MiB',
      standardSchema: errorResponseSchema.omit({ errors: true }).extend({
        code: z.literal(ErrorCode.INVALID_PARAMS),
      }),
    }),
  );
}

export function PluginUpgradeResponses() {
  return applyDecorators(
    PluginUploadResponses(),
    ApiConflictResponse({
      description:
        '修订或操作冲突（10005），或插件近期有任务在用（40001），请稍后重新确认升级',
      standardSchema: errorResponseSchema.omit({ errors: true }).extend({
        code: z.literal([ErrorCode.CONFLICT, PLUGIN_TASK_BUSY]),
      }),
    }),
  );
}

export function PluginOperation(
  operationId: string,
  summary: string,
  schema: z.ZodType,
) {
  return applyDecorators(
    HttpCode(HttpStatus.OK),
    ApiOperation({ operationId, summary }),
    ApiOkResponse({ standardSchema: successResponseSchema(schema) }),
    SerializeOptions({ schema }),
  );
}

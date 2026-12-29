import {
  ErrorCode,
  errorResponseSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  applyDecorators,
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  SerializeOptions,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { errorDefinitions } from '../../../../common/constants/error-code.js';
import { ApiBusinessErrorResponse } from '../../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';

export type McpLogin = Readonly<{ userId: number; sessionId: string }>;

// Bind to the same trusted session authority as the runtime when it is mounted.
// Standalone management uses the existing signed JWT and active catalog owner.
export const MCP_MANAGEMENT_LIFECYCLE = Symbol('MCP_MANAGEMENT_LIFECYCLE');
export interface McpManagementLifecycle {
  login(request: Request): Promise<McpLogin>;
  revokeConnection(userId: number, connectionId: string): void;
}

export type McpSession = Readonly<{
  userId: number;
  signal: AbortSignal;
  login?: McpLogin;
  isCurrent?: () => Promise<boolean>;
}>;
type AuthenticatedRequest = Request & {
  user: { sub: string };
  mcpSession: McpSession;
};

// Install before the CSRF and JSON middleware, which can reject before guards run.
export function mcpNoStore(
  _request: Request,
  response: Response,
  next: NextFunction,
) {
  response.setHeader('Cache-Control', 'no-store');
  next();
}

@Injectable()
export class McpManagementGuard implements CanActivate {
  constructor(
    @Inject(JwtService) private readonly jwt: JwtService,
    @Optional()
    @Inject(MCP_MANAGEMENT_LIFECYCLE)
    private readonly lifecycle?: McpManagementLifecycle,
  ) {}

  // JwtAuthGuard has verified this exact Bearer token and its exp claim.
  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<AuthenticatedRequest>();
    const response = http.getResponse<Response>();
    const userId = Number(request.user.sub);
    const token = request.headers.authorization!.slice(7);
    const { exp } = this.jwt.decode<{ exp: number }>(token);
    if (
      !Number.isInteger(userId) ||
      userId < 1 ||
      userId > 2147483647 ||
      String(userId) !== request.user.sub
    ) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    const remaining = exp * 1000 - Date.now();
    if (remaining <= 0) throw new BusinessException(ErrorCode.TOKEN_EXPIRED);

    const write = ['POST', 'PUT', 'PATCH'].includes(request.method);
    if (
      (request.method !== 'DELETE' && Object.keys(request.query).length) ||
      (write
        ? !request.is('application/json')
        : Number(request.headers['content-length'] ?? 0) > 0 ||
          request.headers['transfer-encoding'] !== undefined)
    ) {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
    // Never let a copied Best access token become an outbound MCP Bearer.
    const credential: unknown = request.body?.credential;
    if (typeof credential === 'string' && this.isBestToken(credential)) {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }

    const lifetime = new AbortController();
    const timer = setTimeout(
      () => lifetime.abort(),
      Math.min(remaining, 2147483647),
    );
    timer.unref();
    response.once('close', () => {
      clearTimeout(timer);
      lifetime.abort();
    });
    if (response.destroyed) {
      clearTimeout(timer);
      lifetime.abort();
    }
    const signal = lifetime.signal;
    const authority = this.lifecycle;
    if (!authority) {
      request.mcpSession = { userId, signal };
      return true;
    }
    const login = await authority.login(request).catch(() => null);
    if (!login || login.userId !== userId || !login.sessionId || signal.aborted)
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    request.mcpSession = {
      userId,
      signal,
      login,
      isCurrent: async () => {
        const current = await authority.login(request).catch(() => null);
        return (
          !signal.aborted &&
          current?.userId === userId &&
          current.sessionId === login.sessionId
        );
      },
    };
    return true;
  }

  private isBestToken(value: string) {
    try {
      this.jwt.verify(value, { ignoreExpiration: true, ignoreNotBefore: true });
      return true;
    } catch {
      return false;
    }
  }
}

export const CurrentMcpSession = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<AuthenticatedRequest>().mcpSession,
);

function errorSchema(code: ErrorCode) {
  return errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal(code),
    message: z.literal(errorDefinitions[code].message),
  });
}

export function McpResponses() {
  return applyDecorators(
    ApiBearerAuth(),
    ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS),
    ApiBusinessErrorResponse(ErrorCode.FORBIDDEN),
    ApiBusinessErrorResponse(ErrorCode.NOT_FOUND),
    ApiBusinessErrorResponse(
      ErrorCode.CONFLICT,
      '连接版本或当前状态已变化，请刷新后核对',
    ),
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
    ApiPayloadTooLargeResponse({
      description: '请求体超限',
      standardSchema: errorSchema(ErrorCode.INVALID_PARAMS),
    }),
    ApiServiceUnavailableResponse({
      description: '目录或发现暂不可用，请刷新核对，勿自动重试',
      standardSchema: errorSchema(ErrorCode.INTERNAL_ERROR),
    }),
  );
}

export function McpOperation(
  operationId: string,
  summary: string,
  schema: z.ZodType,
) {
  return applyDecorators(
    HttpCode(HttpStatus.OK),
    Header('Cache-Control', 'no-store'),
    ApiOperation({ operationId, summary }),
    ApiOkResponse({ standardSchema: successResponseSchema(schema) }),
    SerializeOptions({ schema }),
  );
}

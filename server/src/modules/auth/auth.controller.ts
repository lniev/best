import {
  ErrorCode,
  errorResponseSchema,
  type LoginDto,
  loginResponseSchema,
  loginSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  Body,
  Controller,
  Cookies,
  type CookieSerializeOptions,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Res,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import { ApplicationConfig, HttpAdapterHost } from '@nestjs/core';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { z } from 'zod';
import { ApiBusinessErrorResponse } from '../../common/decorators/api-response.decorator.js';
import { ResponseMessage } from '../../common/decorators/response-message.decorator.js';
import { AuthService } from './auth.service.js';

const REFRESH_COOKIE = 'best_refresh';
const sessionHeaders = {
  'Set-Cookie': {
    description:
      '仅限当前主机的 HttpOnly 会话 Cookie，自登录起最多有效 7 天，续期不延长到期时间。',
    schema: { type: 'string' },
  },
};

@ApiTags('auth')
@ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求')
@ApiBusinessErrorResponse(ErrorCode.INTERNAL_ERROR)
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ApplicationConfig,
    private readonly adapterHost: HttpAdapterHost,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseGuards(ThrottlerGuard)
  @ResponseMessage('登录成功')
  @ApiOperation({ operationId: 'login', summary: '用户名密码登录' })
  @ApiOkResponse({
    standardSchema: successResponseSchema(loginResponseSchema),
    description: '登录成功',
    headers: sessionHeaders,
  })
  @ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS)
  @ApiBusinessErrorResponse(ErrorCode.INVALID_CREDENTIALS)
  @ApiBusinessErrorResponse(
    ErrorCode.TOO_MANY_REQUESTS,
    '每个 IP 每 60 秒最多登录 10 次',
  )
  @SerializeOptions({ schema: loginResponseSchema })
  async login(
    @Body({ schema: loginSchema }) body: LoginDto,
    @Cookies(REFRESH_COOKIE) cookie: string | undefined,
    @Res({ passthrough: true }) response: unknown,
  ) {
    const { data, refreshToken, expiresAt } = await this.auth.login(
      body,
      cookie,
    );
    this.setSessionCookie(response, refreshToken, expiresAt);
    return data;
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ResponseMessage('续期成功')
  @ApiOperation({
    operationId: 'refresh',
    summary: '轮换当前会话凭证并签发访问令牌',
    description: '无需访问令牌。同一 Cookie 只能成功续期一次，请串行续期。',
  })
  @ApiCookieAuth()
  @ApiOkResponse({
    standardSchema: successResponseSchema(loginResponseSchema),
    description: '续期成功',
    headers: sessionHeaders,
  })
  @ApiUnauthorizedResponse({
    description: '未提供凭证（20004）、凭证无效（20002）或会话过期（20003）',
    standardSchema: errorResponseSchema.omit({ errors: true }).extend({
      code: z.literal([
        ErrorCode.UNAUTHORIZED,
        ErrorCode.TOKEN_INVALID,
        ErrorCode.TOKEN_EXPIRED,
      ]),
    }),
  })
  @SerializeOptions({ schema: loginResponseSchema })
  async refresh(
    @Cookies(REFRESH_COOKIE) cookie: string | undefined,
    @Res({ passthrough: true }) response: unknown,
  ) {
    const { data, refreshToken, expiresAt } = await this.auth.refresh(cookie);
    // A failed concurrent rotation must never overwrite the winning cookie.
    this.setSessionCookie(response, refreshToken, expiresAt);
    return data;
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ResponseMessage('退出成功')
  @ApiOperation({
    operationId: 'logout',
    summary: '退出当前会话',
    description:
      '未携带 Cookie 也可退出。已签发的访问令牌在原有效期内仍可使用，最长 15 分钟。',
    security: [{ cookie: [] }, {}],
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(z.null()),
    description: '退出成功',
    headers: {
      'Set-Cookie': {
        description: '清除会话 Cookie',
        schema: { type: 'string' },
      },
    },
  })
  async logout(
    @Cookies(REFRESH_COOKIE) cookie: string | undefined,
    @Res({ passthrough: true }) response: unknown,
  ) {
    await this.auth.logout(cookie);
    this.adapterHost.httpAdapter.clearCookie(
      response,
      REFRESH_COOKIE,
      this.cookieOptions(),
    );
    return null;
  }

  private cookieOptions(): CookieSerializeOptions {
    const prefix = this.config.getGlobalPrefix();
    return {
      path: prefix ? `/${prefix}/auth` : '/auth',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
    };
  }

  private setSessionCookie(response: unknown, token: string, expires: Date) {
    this.adapterHost.httpAdapter.setCookie(response, REFRESH_COOKIE, token, {
      ...this.cookieOptions(),
      expires,
    });
  }
}

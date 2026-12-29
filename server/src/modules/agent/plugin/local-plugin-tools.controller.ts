import {
  ErrorCode,
  LOCAL_PLUGIN_TOOLS_PATH,
  localPluginRequestSchema,
  type LocalPluginRequest,
} from '@best/contracts';
import {
  Body,
  Controller,
  Header,
  HttpCode,
  Inject,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  CurrentPluginSession,
  PluginGuard,
  type PluginSession,
} from './plugin-http.js';
import { LocalPluginToolsService } from './local-plugin-tools.service.js';

@Controller('agent')
@UseGuards(JwtAuthGuard, PluginGuard, ThrottlerGuard)
export class LocalPluginToolsController {
  constructor(
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
    @Inject(LocalPluginToolsService)
    private readonly service: LocalPluginToolsService,
  ) {}

  @Post('local-plugin-tools')
  @ApiExcludeEndpoint()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({
    default: {
      limit: 60,
      ttl: 60_000,
      getTracker: (_, context) =>
        context.switchToHttp().getRequest<{ user: { sub: string } }>().user.sub,
    },
  })
  async handle(
    @Req() request: Request,
    @Body({ schema: localPluginRequestSchema }) input: LocalPluginRequest,
    @CurrentPluginSession() session: PluginSession,
  ) {
    try {
      const { host, origin, 'sec-fetch-site': site } = request.headers;
      if (
        !host ||
        request.originalUrl !== LOCAL_PLUGIN_TOOLS_PATH ||
        request.headers.cookie !== undefined ||
        request.headers['content-encoding'] !== undefined ||
        request.headers['content-transfer-encoding'] !== undefined ||
        !request.is('application/json') ||
        ['origin', 'host', 'authorization', 'content-type'].some(
          (key) => request.headersDistinct[key]?.length !== 1,
        ) ||
        (site !== undefined && site !== 'same-origin' && site !== 'none') ||
        (origin !== 'https://' + host &&
          !(
            request.protocol === 'http' &&
            /^127\.0\.0\.1:\d+$/.test(host) &&
            origin === 'http://' + host
          ))
      )
        throw new BusinessException(ErrorCode.FORBIDDEN);

      const lifetime = new AbortController();
      try {
        const signal = this.sessions.watch(
          { userId: session.userId, sessionId: session.sessionId },
          AbortSignal.any([
            session.signal,
            lifetime.signal,
            AbortSignal.timeout(25000),
          ]),
        );
        await session.assertCurrent();
        signal.throwIfAborted();
        const result = await this.service.handle(session, input, signal);
        await session.assertCurrent();
        signal.throwIfAborted();
        return result;
      } finally {
        lifetime.abort();
      }
    } catch (error) {
      if (error instanceof BusinessException) throw error;
      throw new BusinessException(ErrorCode.FORBIDDEN);
    }
  }
}

import {
  Body,
  Controller,
  type CanActivate,
  type ExecutionContext,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  PluginAppGateway,
  appStreamSchema,
  appControlSchema,
} from './plugin-app-gateway.js';
import {
  CurrentPluginSession,
  PluginGuard,
  pluginNoStore,
  type PluginSession,
} from './plugin-http.js';

class ControlHeaders implements CanActivate {
  canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    pluginNoStore(
      http.getRequest<Request>(),
      http.getResponse<Response>(),
      () => {},
    );
    return true;
  }
}

// Only these two handshake operations use the existing /api/auth Cookie.
// Business requests and plugin resources retain their original DTOs.
@ApiExcludeController()
@UseGuards(ControlHeaders, JwtAuthGuard, PluginGuard)
@Controller('auth/plugin-app')
export class PluginAppControlController {
  constructor(
    @Inject(PluginAppGateway) private readonly gateway: PluginAppGateway,
  ) {}

  @Post('channel')
  @HttpCode(200)
  connect(
    @CurrentPluginSession() session: PluginSession,
    @Req() request: Request,
    @Res() response: Response,
    @Body({ schema: appStreamSchema }) body: z.infer<typeof appStreamSchema>,
  ) {
    return this.gateway.connect(request, response, session, body);
  }

  @Post('control')
  @HttpCode(200)
  control(
    @CurrentPluginSession() session: PluginSession,
    @Req() request: Request,
    @Body({ schema: appControlSchema }) body: z.infer<typeof appControlSchema>,
  ) {
    return this.gateway.control(request, session, body);
  }
}

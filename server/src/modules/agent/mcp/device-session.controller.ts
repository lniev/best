import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { McpHttpService } from './mcp-http.service.js';

@Controller('agent/mcp')
@UseGuards(JwtAuthGuard, ThrottlerGuard)
export class DeviceSessionController {
  constructor(private readonly http: McpHttpService) {}

  @Post('device-session')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiExcludeEndpoint()
  @Throttle({
    default: {
      getTracker: (_, context) =>
        context.switchToHttp().getRequest<{ user: { sub: string } }>().user.sub,
    },
  })
  exchange(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() input: unknown,
  ) {
    return this.http.exchange(request, response, input);
  }
}

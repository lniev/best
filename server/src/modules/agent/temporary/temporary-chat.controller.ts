import {
  ErrorCode,
  type TemporaryMessage,
  temporaryMessageSchema,
} from '@best/contracts';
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
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import {
  modelUserId,
  type ModelRequest,
} from '../../admin/model/model-http.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { TemporaryChatService } from './temporary-chat.service.js';

@ApiTags('agent')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, ThrottlerGuard)
@Controller('agent/temporary-messages')
export class TemporaryChatController {
  constructor(
    private readonly chat: TemporaryChatService,
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store, no-transform')
  @Header('X-Content-Type-Options', 'nosniff')
  @Throttle({
    default: {
      getTracker: (_, context) =>
        String(modelUserId(context.switchToHttp().getRequest<ModelRequest>())),
    },
  })
  @ApiOperation({
    operationId: 'sendTemporaryMessage',
    summary: '发送无持久化的临时对话消息',
    description:
      '不保存消息、附件、检查点或日志正文。purpose 为 translation 时仅接收单条文本，发送前复核翻译模型与使用权限。返回 AI SDK UI Message Stream v1，流内错误已脱敏。',
  })
  @ApiOkResponse({
    description: '以 SSE 返回助手回答增量，流内错误已脱敏。',
    headers: {
      'x-vercel-ai-ui-message-stream': {
        description: '仅流式响应返回',
        schema: { type: 'string', enum: ['v1'] },
      },
    },
    content: {
      'text/event-stream': { schema: { type: 'string' } },
    },
  })
  async send(
    @Req() request: Request,
    @Body({ schema: temporaryMessageSchema }) body: TemporaryMessage,
    @Res({ passthrough: true }) response: Response,
  ) {
    const login = await this.sessions.current(request);
    if (!login) throw new BusinessException(ErrorCode.UNAUTHORIZED);
    // The incoming request body can close before the answer starts streaming.
    const lifetime = new AbortController();
    const onClose = () => lifetime.abort();
    if (response.destroyed || response.writableEnded) lifetime.abort();
    else response.once('close', onClose);

    return this.chat.send(login, body, lifetime.signal, () =>
      response.off('close', onClose),
    );
  }
}

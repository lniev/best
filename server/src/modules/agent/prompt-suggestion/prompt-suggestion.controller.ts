import {
  ErrorCode,
  promptSuggestionSchema,
  suggestedPromptSchema,
  type PromptSuggestionInput,
} from '@best/contracts';
import { Body, Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  ModelOperation,
  ModelResponses,
  modelUserId,
  type ModelRequest,
} from '../../admin/model/model-http.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { PromptSuggestionService } from './prompt-suggestion.service.js';

@ApiTags('agent')
@ModelResponses()
@UseGuards(JwtAuthGuard, ThrottlerGuard)
@Controller('agent/prompt-suggestion')
export class PromptSuggestionController {
  constructor(
    private readonly predictions: PromptSuggestionService,
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  @Post()
  @Throttle({
    default: {
      getTracker: (_, ctx) =>
        String(modelUserId(ctx.switchToHttp().getRequest<ModelRequest>())),
    },
  })
  @ModelOperation(
    'predictNextPrompt',
    '预测下一条用户提问，不执行工具或创建消息',
    suggestedPromptSchema,
    'body',
  )
  async predict(
    @Req() request: ModelRequest,
    @Res({ passthrough: true }) response: Response,
    @Body({ schema: promptSuggestionSchema }) input: PromptSuggestionInput,
  ) {
    const login = await this.sessions.current(request);
    if (!login || response.destroyed)
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    const end = new AbortController();
    const cancel = () => end.abort();
    response.once('close', cancel);
    try {
      const signal = this.sessions.watch(
        login,
        AbortSignal.any([end.signal, AbortSignal.timeout(30000)]),
      );
      const suggestion = await this.predictions.predict(login, input, signal);
      return {
        suggestion:
          suggestion &&
          !signal.aborted &&
          (await this.sessions.active(login, signal))
            ? suggestion
            : null,
      };
    } finally {
      response.off('close', cancel);
      cancel();
    }
  }
}

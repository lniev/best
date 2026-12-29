import {
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import {
  ErrorCode,
  automationSnapshotSchema,
  automationCommandSchema,
  automationProposalSchema,
  automationDeviceCommandSchema,
  automationDeviceReplySchema,
  automationInstructionSchema,
  automationReceiptSchema,
  automationPageSchema,
  type AutomationCommand,
  type AutomationInstruction,
  type AutomationDeviceCommand,
  type AutomationPage,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  ModelResponses,
  ModelOperation,
  modelUserId,
  type ModelRequest,
} from '../../admin/model/model-http.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { AutomationService } from './automation.service.js';
import { AutomationEngine } from './engine.service.js';
import { AutomationQueue } from './queue.service.js';
import { AutomationScheduler } from './scheduler.service.js';

@ApiTags('agent')
@ModelResponses()
@UseGuards(JwtAuthGuard)
@Controller('agent/automations')
export class AutomationController {
  constructor(
    private readonly sessions: AuthSessionLifecycle,
    private readonly service: AutomationService,
    private readonly engine: AutomationEngine,
    private readonly queue: AutomationQueue,
    private readonly scheduler: AutomationScheduler,
  ) {}
  private async login(request: ModelRequest) {
    const login = await this.sessions.current(request);
    if (!login) throw new BusinessException(ErrorCode.TOKEN_INVALID);
    return login;
  }
  @Get()
  @ModelOperation(
    'listAutomations',
    '个人订阅、今日内容与待办',
    automationSnapshotSchema,
    'query',
  )
  async list(
    @Req() req: ModelRequest,
    @Query({ schema: automationPageSchema }) q: AutomationPage,
  ) {
    return this.service.list((await this.login(req)).userId, q.cursor);
  }
  @Post('command')
  @ModelOperation(
    'changeAutomation',
    '管理本人订阅、执行记录和待办',
    automationReceiptSchema,
    'body',
  )
  async change(
    @Req() req: ModelRequest,
    @Body({ schema: automationCommandSchema }) input: AutomationCommand,
  ) {
    const result = await this.service.change(
      (await this.login(req)).userId,
      input,
    );
    if (input.op === 'run') this.scheduler.wake();
    return result;
  }
  @Post('device')
  @ModelOperation(
    'runAutomationDevice',
    '领取、续期或提交本机订阅',
    automationDeviceReplySchema,
    'body',
  )
  async device(
    @Req() req: ModelRequest,
    @Body({ schema: automationDeviceCommandSchema })
    input: AutomationDeviceCommand,
  ) {
    const { userId } = await this.login(req);
    if (input.op === 'study') {
      return {lease: null, wantsStudy: await this.service.study(userId, input.plan)};
    }
    return {lease: await this.queue.device(userId, input)};
  }
  @Post('propose')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    default: {
      limit: 15,
      ttl: 60000,
      getTracker: (_, ctx) =>
        String(modelUserId(ctx.switchToHttp().getRequest<ModelRequest>())),
    },
  })
  @ModelOperation(
    'proposeAutomation',
    '根据对话生成创建或修改订阅的草稿，不写入任务',
    automationProposalSchema,
    'body',
  )
  async propose(
    @Req() req: ModelRequest,
    @Body({ schema: automationInstructionSchema }) input: AutomationInstruction,
    @Res({ passthrough: true }) res: Response,
  ) {
    const login = await this.login(req);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      const signal = this.sessions.watch(
        login,
        AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]),
      );
      const list = await this.service.subscriptions(login.userId);
      if (
        input.subscriptionId &&
        !list.some((v) => v.id === input.subscriptionId)
      )
        throw new BusinessException(ErrorCode.NOT_FOUND);
      const proposal = await this.engine.propose(
        login.userId,
        input.text,
        input.timezone,
        list,
        signal,
        input.subscriptionId,
        input.draft,
      );
      if (signal.aborted || !(await this.sessions.active(login, signal)))
        throw new BusinessException(ErrorCode.TOKEN_INVALID);
      return proposal;
    } finally {
      res.off('close', cancel);
      cancel();
    }
  }
}

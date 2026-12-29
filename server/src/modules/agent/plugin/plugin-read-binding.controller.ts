import {
  ErrorCode,
  bindPluginReadToolSchema,
  errorResponseSchema,
  pluginParamsSchema,
  pluginReadLinkSchema,
  pluginReadOptionsSchema,
  pluginReadTargetSchema,
  unbindPluginReadToolSchema,
  type BindPluginReadTool,
  type PluginParams,
  type PluginReadTarget,
  type UnbindPluginReadTool,
} from '@best/contracts';
import {
  Body,
  Controller,
  Inject,
  Param,
  Post,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import {
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  CurrentPluginSession,
  PluginGuard,
  PluginOperation,
  PluginResponses,
  type PluginSession,
} from './plugin-http.js';
import { PluginReadBindingService } from './plugin-read-binding.service.js';

// Express also matches case variants, escaped IDs and trailing slashes.
class ReadRequestGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    const params = pluginParamsSchema.safeParse(request.params);
    if (
      !params.success ||
      !['options', 'bind', 'unbind'].some(
        (action) =>
          request.originalUrl ===
          `/api/agent/plugins/v2/${params.data.installationId}/read/${action}`,
      ) ||
      request.headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        request.headers['content-type'] ?? '',
      ) ||
      request.headers['content-encoding'] !== undefined ||
      request.headers['content-transfer-encoding'] !== undefined
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    return true;
  }
}

@ApiTags('agent')
@PluginResponses()
@ApiPayloadTooLargeResponse({
  description: '请求 JSON 超过 100 KiB',
  standardSchema: errorResponseSchema
    .omit({ errors: true })
    .extend({ code: z.literal(ErrorCode.INVALID_PARAMS) }),
})
@ApiServiceUnavailableResponse({
  description: '插件修订或工具关联暂不可用，请重新查询当前关联',
  standardSchema: errorResponseSchema
    .omit({ errors: true })
    .extend({ code: z.literal(ErrorCode.INTERNAL_ERROR) }),
})
@UseGuards(JwtAuthGuard, PluginGuard, ReadRequestGuard)
@Controller('agent/plugins/v2/:installationId/read')
export class PluginReadBindingController {
  constructor(
    @Inject(PluginReadBindingService)
    private readonly service: PluginReadBindingService,
  ) {}

  @Post('options')
  @PluginOperation(
    'listPluginReadOptions',
    '查询本人的插件工具声明、可选工具和当前关联',
    pluginReadOptionsSchema,
  )
  listPluginReadOptions(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: pluginReadTargetSchema }) body: PluginReadTarget,
  ) {
    return this.service.listPluginReadOptions(
      session,
      params.installationId,
      body,
    );
  }

  @Post('bind')
  @PluginOperation(
    'bindPluginReadTool',
    '为当前插件修订关联本人已启用的只读工具',
    pluginReadLinkSchema,
  )
  bindPluginReadTool(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: bindPluginReadToolSchema }) body: BindPluginReadTool,
  ) {
    return this.service.bindPluginReadTool(
      session,
      params.installationId,
      body,
    );
  }

  @Post('unbind')
  @PluginOperation(
    'unbindPluginReadTool',
    '解除本人当前插件修订的指定工具关联',
    z.null(),
  )
  unbindPluginReadTool(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: unbindPluginReadToolSchema }) body: UnbindPluginReadTool,
  ) {
    return this.service.unbindPluginReadTool(
      session,
      params.installationId,
      body,
    );
  }
}

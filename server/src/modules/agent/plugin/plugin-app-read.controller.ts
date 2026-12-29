import {
  ErrorCode,
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  errorResponseSchema,
  pluginAppApprovalSchema,
  pluginAppInputSchema,
  pluginAppResultSchema,
  pluginParamsSchema,
  preparePluginAppReadSchema,
  successResponseSchema,
  type DecidePluginAppRead,
  type DescribePluginAppRead,
  type PluginParams,
  type PreparePluginAppRead,
} from '@best/contracts';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
  applyDecorators,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { getRequestId } from '../../../common/request-id.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { McpCatalogError } from '../mcp/catalog/catalog-policy.js';
import { PluginAppGateway } from './plugin-app-gateway.js';
import { PluginAppChannel } from './plugin-app-channel.js';
import {
  PluginAppReadService,
  type AppIntent,
} from './plugin-app-read.service.js';
import {
  CurrentPluginSession,
  PluginGuard,
  PluginResponses,
  type PluginSession,
} from './plugin-http.js';

const replies = {
  input: successResponseSchema(pluginAppInputSchema),
  prepare: successResponseSchema(pluginAppApprovalSchema),
  decide: successResponseSchema(pluginAppResultSchema.nullable()),
};

function appOperation(
  operationId: string,
  summary: string,
  kind: AppIntent['kind'],
) {
  return applyDecorators(
    HttpCode(200),
    ApiOperation({ operationId, summary }),
    ApiOkResponse({ standardSchema: replies[kind] }),
  );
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
  description: '应用查询暂不可用，请勿自动重试',
  standardSchema: errorResponseSchema
    .omit({ errors: true })
    .extend({ code: z.literal(ErrorCode.INTERNAL_ERROR) }),
})
@UseGuards(JwtAuthGuard, PluginGuard)
@Controller('agent/plugins/v2/:installationId/read/app')
export class PluginAppReadController {
  constructor(
    @Inject(PluginAppGateway) private readonly gateway: PluginAppGateway,
    @Inject(PluginAppChannel) private readonly channels: PluginAppChannel,
    @Inject(PluginAppReadService) private readonly reads: PluginAppReadService,
  ) {}

  @Post('input')
  @appOperation(
    'describePluginAppRead',
    '为本人当前应用视图读取工具输入表单',
    'input',
  )
  describePluginAppRead(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: describePluginAppReadSchema }) body: DescribePluginAppRead,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.handle(request, response, session, {
      kind: 'input',
      ...params,
      body,
    });
  }

  @Post('prepare')
  @appOperation(
    'preparePluginAppRead',
    '准备当前应用视图的单次调用确认',
    'prepare',
  )
  preparePluginAppRead(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: preparePluginAppReadSchema }) body: PreparePluginAppRead,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.handle(request, response, session, {
      kind: 'prepare',
      ...params,
      body,
    });
  }

  @Post('decide')
  @appOperation('decidePluginAppRead', '确认或拒绝本次应用查询', 'decide')
  decidePluginAppRead(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: decidePluginAppReadSchema }) body: DecidePluginAppRead,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.handle(request, response, session, {
      kind: 'decide',
      ...params,
      body,
    });
  }

  private async handle(
    request: Request,
    response: Response,
    session: PluginSession,
    intent: AppIntent,
  ) {
    await this.gateway.confirm(request, response, session, intent);
    const operation = this.channels.begin(request, session, intent);
    // The final response must be committed synchronously inside App9's
    // display gate, without another asynchronous serializer or cached result.
    const send = (data: unknown) => {
      const result = replies[intent.kind].parse({
        code: 0,
        message: 'success',
        requestId: getRequestId(response),
        data,
      });
      if (response.headersSent || response.writableEnded || response.destroyed)
        throw new BusinessException(ErrorCode.FORBIDDEN);
      operation.assertLive();
      response.status(200).json(result);
    };
    const { input, view } = operation;
    try {
      if (intent.kind === 'decide') {
        await this.reads.decidePluginAppRead(input, intent.body, send);
      } else {
        const data =
          intent.kind === 'input'
            ? await this.reads.describePluginAppRead(input, intent.body)
            : await this.reads.preparePluginAppRead(input, intent.body);
        const pin = this.reads.assertPending(view, data.requestId);
        if (intent.kind === 'input') operation.watchDisplay(pin);
        send(data);
      }
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      if (error instanceof BusinessException) throw error;
      if (error instanceof McpCatalogError) {
        if (error.reason === 'invalid')
          throw new BusinessException(ErrorCode.INVALID_PARAMS);
        if (error.reason !== 'unavailable')
          throw new BusinessException(ErrorCode.FORBIDDEN);
      }
      throw new ServiceUnavailableException();
    } finally {
      operation.finish();
    }
  }
}

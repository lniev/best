import {
  ErrorCode,
  errorResponseSchema,
  mcpApprovalListV2Schema,
  mcpDecisionSchema,
  type McpDecision,
} from '@best/contracts';
import {
  Body,
  Controller,
  Get,
  Inject,
  Post,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiPayloadTooLargeResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../../auth/jwt-auth.guard.js';
import {
  CurrentPluginSession,
  PluginGuard,
  PluginOperation,
  PluginResponses,
  type PluginSession,
} from '../../plugin/plugin-http.js';
import { PluginApprovalService } from './plugin-approval.service.js';

class ApprovalRequestGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    delete request.headers['if-none-match'];
    delete request.headers['if-modified-since'];
    const { host, origin, 'sec-fetch-site': site } = request.headers;
    const headers = request.headersDistinct;
    if (
      !host ||
      ['host', 'origin', 'authorization', 'sec-fetch-site'].some(
        (key) => (headers[key]?.length ?? 0) > 1,
      ) ||
      (site !== undefined && site !== 'same-origin') ||
      (origin !== undefined
        ? origin !== 'https://' + host &&
          origin !== request.protocol + '://' + host
        : site !== 'same-origin')
    )
      throw new BusinessException(ErrorCode.FORBIDDEN);
    const path = '/api/agent/mcp/v2/approvals';
    const post = request.method === 'POST';
    if (
      request.originalUrl !== (post ? path + '/decision' : path) ||
      request.headers['content-encoding'] !== undefined ||
      request.headers['content-transfer-encoding'] !== undefined ||
      (post
        ? headers['content-type']?.length !== 1 ||
          !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
            request.headers['content-type'] ?? '',
          )
        : request.method !== 'GET' ||
          request.headers['transfer-encoding'] !== undefined ||
          Number(request.headers['content-length'] ?? 0) !== 0)
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    return true;
  }
}

@ApiTags('agent')
@PluginResponses()
@UseGuards(ApprovalRequestGuard, JwtAuthGuard, PluginGuard)
@Controller('agent/mcp/v2/approvals')
export class McpApprovalV2Controller {
  constructor(
    @Inject(PluginApprovalService)
    private readonly approvals: PluginApprovalService,
  ) {}

  @Get()
  @PluginOperation(
    'listMcpApprovalsV2',
    '列出本人当前登录发起的插件聊天轮次待确认项',
    mcpApprovalListV2Schema,
  )
  listMcpApprovalsV2(@CurrentPluginSession() session: PluginSession) {
    return this.approvals.list(session);
  }

  @Post('decision')
  @ApiPayloadTooLargeResponse({
    description: '请求 JSON 超过 100 KiB',
    standardSchema: errorResponseSchema
      .omit({ errors: true })
      .extend({ code: z.literal(ErrorCode.INVALID_PARAMS) }),
  })
  @PluginOperation(
    'decideMcpApprovalV2',
    '确认或拒绝本次插件聊天轮次的远程调用或结果外发',
    z.null(),
  )
  decideMcpApprovalV2(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: mcpDecisionSchema }) body: McpDecision,
  ) {
    return this.approvals.decide(session, body);
  }
}

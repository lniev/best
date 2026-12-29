import {
  ErrorCode,
  errorResponseSchema,
  mcpApprovalListSchema,
  mcpDecisionSchema,
  successResponseSchema,
  type McpDecision,
} from '@best/contracts';
import {
  Body,
  Controller,
  Get,
  type CanActivate,
  type ExecutionContext,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ApiBusinessErrorResponse } from '../../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../../auth/jwt-auth.guard.js';
import { McpApprovalService } from './mcp-approval.service.js';

function checkRequest(request: Request) {
  // Unsafe requests also go through the application's CSRF middleware.
  const site = request.headers['sec-fetch-site'];
  if (
    site
      ? site !== 'same-origin'
      : request.headers.origin !==
        request.protocol + '://' + request.headers.host
  )
    throw new BusinessException(ErrorCode.FORBIDDEN);
  if (
    Object.keys(request.query).length ||
    (request.method === 'POST'
      ? !request.is('application/json')
      : request.method !== 'GET' ||
        request.headers['transfer-encoding'] !== undefined ||
        Number(request.headers['content-length'] ?? 0) !== 0)
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
}

// Set before JWT and DTO validation so their errors cannot be cached either.
const noStore: CanActivate = {
  canActivate(context: ExecutionContext) {
    context
      .switchToHttp()
      .getResponse<Response>()
      .setHeader('Cache-Control', 'no-store');
    return true;
  },
};

@ApiTags('agent')
@ApiBearerAuth()
@ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS)
@ApiBusinessErrorResponse(ErrorCode.FORBIDDEN)
@ApiBusinessErrorResponse(ErrorCode.INTERNAL_ERROR)
@ApiUnauthorizedResponse({
  description: '登录会话或令牌无效',
  standardSchema: errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal([
      ErrorCode.UNAUTHORIZED,
      ErrorCode.TOKEN_INVALID,
      ErrorCode.TOKEN_EXPIRED,
    ]),
  }),
})
@UseGuards(noStore, JwtAuthGuard)
@Controller('agent/mcp/approvals')
export class McpApprovalController {
  constructor(
    @Inject(McpApprovalService) private readonly approvals: McpApprovalService,
  ) {}

  @Get()
  @ApiOperation({
    operationId: 'listMcpApprovals',
    summary: '列出当前登录待确认的远程工具请求与结果',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(mcpApprovalListSchema),
  })
  @SerializeOptions({ schema: mcpApprovalListSchema })
  async list(@Req() request: Request) {
    checkRequest(request);
    return this.approvals.list(await this.approvals.login(request));
  }

  @Post('decision')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    operationId: 'decideMcpApproval',
    summary: '确认或拒绝一次远程调用或结果外发',
  })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiOkResponse({ standardSchema: successResponseSchema(z.null()) })
  async decide(
    @Req() request: Request,
    @Body({ schema: mcpDecisionSchema }) body: McpDecision,
  ) {
    checkRequest(request);
    return this.approvals.decide(await this.approvals.login(request), body);
  }
}

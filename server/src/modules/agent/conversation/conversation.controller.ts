import {
  chatMessageSchema,
  cloudTurnControlSchema,
  cloudTurnResultSchema,
  type CloudTurnControl,
  type CloudTurnResult,
  conversationListSchema,
  type ConversationParamsDto,
  conversationParamsSchema,
  type ConversationQueryDto,
  conversationQuerySchema,
  conversationSchema,
  type CreateConversationDto,
  createConversationSchema,
  ErrorCode,
  errorResponseSchema,
  messageListSchema,
  type MessageQueryDto,
  messageQuerySchema,
  type SendMessageDto,
  sendMessageSchema,
  sendPluginMessageSchema,
  type SendPluginMessage,
  successResponseSchema,
  type UpdateConversationDto,
  updateConversationSchema,
} from '@best/contracts';
import {
  Body,
  Controller,
  createParamDecorator,
  Delete,
  type ExecutionContext,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiPayloadTooLargeResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { errorDefinitions } from '../../../common/constants/error-code.js';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  PluginGuard,
  CurrentPluginSession,
  type PluginSession,
} from '../plugin/plugin-http.js';
import { ChatService } from '../chat/chat.service.js';
import { CloudFileQuotaException } from '../files/cloud-file.service.js';
import { McpHttpService } from '../mcp/mcp-http.service.js';
import {
  AttachmentsRequiredException,
  ConversationService,
  SkillUnavailableException,
} from './conversation.service.js';

function userId(context: ExecutionContext) {
  const { user } = context
    .switchToHttp()
    .getRequest<{ user: { sub: string } }>();
  const id = Number(user.sub);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647) {
    throw new BusinessException(ErrorCode.TOKEN_INVALID);
  }
  return id;
}

const CurrentUserId = createParamDecorator(
  (_: unknown, context: ExecutionContext) => userId(context),
);

@ApiTags('agent')
@ApiBearerAuth()
@ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS)
@ApiUnauthorizedResponse({
  description: '缺少访问令牌、令牌无效或过期',
  standardSchema: errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal([
      ErrorCode.UNAUTHORIZED,
      ErrorCode.TOKEN_INVALID,
      ErrorCode.TOKEN_EXPIRED,
    ]),
  }),
})
@ApiBusinessErrorResponse(ErrorCode.INTERNAL_ERROR)
@UseGuards(JwtAuthGuard)
@Controller('agent/conversations')
export class ConversationController {
  constructor(
    private readonly conversations: ConversationService,
    private readonly chat: ChatService,
    private readonly mcp: McpHttpService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createConversation',
    summary: '创建或取回本人会话',
    description:
      '新建时指定有权使用的模型 UUID，省略时仅使用本人有权使用的平台默认模型。同一客户端标识按创建时模型核验，重放不会更换当前模型。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(conversationSchema) })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求或所选模型不可用')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND, '该客户端标识对应的会话已删除')
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '该客户端标识已绑定其他模型')
  @SerializeOptions({ schema: conversationSchema })
  create(
    @CurrentUserId() id: number,
    @Body({ schema: createConversationSchema }) body: CreateConversationDto,
  ) {
    return this.conversations.createConversation(
      id,
      body.clientConversationId,
      body.modelId,
    );
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listConversations',
    summary: '列出或搜索本人的非空会话',
    description:
      '按标题或消息正文匹配。partsVersion=1 同时搜索可见附件、产物和公开工具名称，并返回命中的消息、片段和摘要。置顶会话按置顶时间倒序在前，其他会话按最后对话时间倒序。更改搜索条件后从首页开始。',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(conversationListSchema),
  })
  @SerializeOptions({ schema: conversationListSchema })
  async list(
    @Req() request: Request,
    @CurrentUserId() id: number,
    @Query({ schema: conversationQuerySchema }) query: ConversationQueryDto,
  ) {
    const login = await this.mcp.login(request);
    return login
      ? this.conversations.listConversations(id, query, login)
      : this.conversations.listConversations(id, query);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getConversation',
    summary: '读取本人会话，包括尚无消息的会话',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(conversationSchema) })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @SerializeOptions({ schema: conversationSchema })
  get(
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
  ) {
    return this.conversations.getConversation(id, params.id);
  }

  @Patch(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateConversation',
    summary: '重命名或设置本人会话的置顶状态',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(conversationSchema) })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @SerializeOptions({ schema: conversationSchema })
  update(
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
    @Body({ schema: updateConversationSchema }) body: UpdateConversationDto,
  ) {
    return this.conversations.updateConversation(id, params.id, body);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'deleteConversation',
    summary: '软删除本人会话',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(z.null()) })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '会话正在生成，请先停止生成')
  async remove(
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
  ) {
    await this.conversations.deleteConversation(id, params.id);
    return null;
  }

  @Get(':id/messages')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listMessages',
    summary: '从最新一页向前读取会话消息，页内正序',
    description: '传入 partsVersion=1 获取有序消息片段。可用 locateMessageId 定位到该消息结尾的一页，不能和 cursor 同时使用。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(messageListSchema) })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @SerializeOptions({ schema: messageListSchema })
  async messages(
    @Req() request: Request,
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
    @Query({ schema: messageQuerySchema }) query: MessageQueryDto,
  ) {
    const login = await this.mcp.login(request);
    return login
      ? this.conversations.listMessages(id, params.id, query, login)
      : this.conversations.listMessages(id, params.id, query);
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    default: { getTracker: (_, context) => String(userId(context)) },
  })
  @ApiOperation({
    operationId: 'sendMessage',
    summary: '发送问题或手动重试最新失败、停止的回答',
    description:
      '新消息可选用本人有权使用的模型，省略时沿用当前模型。重试沿用原回答模型。新生成返回 AI SDK UI Message Stream v1，可选 data-usage 为供应商报告的本轮用量。同标识同输入仅返回已存在的助手消息 JSON。当轮显式附件随问题提供，普通会话可按需读取仍关联的文件，已完成回复可返回生成文件元数据。断开后通过 GET 回读，禁止自动重放。',
  })
  @ApiPayloadTooLargeResponse({
    description: '普通聊天请求超过 12 MiB 或设备签名请求超过原有上限',
    standardSchema: errorResponseSchema
      .omit({ errors: true })
      .extend({ code: z.literal(ErrorCode.INVALID_PARAMS) }),
  })
  @ApiOkResponse({
    description:
      '新生成以 SSE 返回，保存成功才发 finish，流内错误已脱敏。同标识同输入返回 JSON。',
    headers: {
      'x-vercel-ai-ui-message-stream': {
        description: '仅流式响应返回',
        schema: { type: 'string', enum: ['v1'] },
      },
    },
    content: {
      'text/event-stream': { schema: { type: 'string' } },
      'application/json': {
        schema: z.toJSONSchema(successResponseSchema(chatMessageSchema), {
          target: 'openapi-3.0',
        }) as SchemaObject,
      },
    },
  })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求或绑定模型不可用')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '标识冲突、会话正在生成或当前回答不能重试。X-Chat-Error 为 skill-unavailable 表示技能不可用，attachments-required 表示应重新附加文件发送新消息，file-quota 表示文件库空间不足。',
  )
  @ApiBusinessErrorResponse(
    ErrorCode.TOO_MANY_REQUESTS,
    '每个用户每 60 秒最多请求 10 次',
  )
  @ApiServiceUnavailableResponse({
    description: '生成服务配置不可用',
    standardSchema: errorResponseSchema.omit({ errors: true }).extend({
      code: z.literal(ErrorCode.INTERNAL_ERROR),
      message: z.literal(errorDefinitions[ErrorCode.INTERNAL_ERROR].message),
    }),
  })
  @SerializeOptions({ schema: chatMessageSchema })
  async send(
    @Req() request: Request,
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
    @Body({ schema: sendMessageSchema }) body: SendMessageDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      const context = await this.mcp.context(
        request,
        response,
        params.id,
        body.clientMessageId,
      );
      return await this.chat.send(id, params.id, body, context);
    } catch (error) {
      if (error instanceof SkillUnavailableException) {
        response.setHeader('X-Chat-Error', 'skill-unavailable');
      }
      if (error instanceof AttachmentsRequiredException) {
        response.setHeader('X-Chat-Error', 'attachments-required');
      }
      if (error instanceof CloudFileQuotaException) {
        response.setHeader('X-Chat-Error', 'file-quota');
      }
      throw error;
    }
  }

  @Post(':id/turn-control')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'controlCloudTurn',
    summary: '控制本人会话的云端生成（转后台或停止）',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(cloudTurnResultSchema) })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求或非当前认证用户')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @SerializeOptions({ schema: cloudTurnResultSchema })
  async controlTurn(
    @Req() request: Request,
    @CurrentUserId() id: number,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
    @Body({ schema: cloudTurnControlSchema }) body: CloudTurnControl,
  ): Promise<CloudTurnResult> {
    const login = await this.mcp.login(request);
    if (!login || login.userId !== id)
      throw new BusinessException(ErrorCode.FORBIDDEN);
    return { accepted: await this.chat.control(login, params.id, body) };
  }

  @Post(':id/plugin-messages')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @UseGuards(PluginGuard, ThrottlerGuard)
  @Throttle({
    default: { getTracker: (_, context) => String(userId(context)) },
  })
  @ApiOperation({
    operationId: 'sendPluginMessage',
    summary: '发送明确选择插件只读工具的新问题',
    description:
      '仅限新消息，可指定本轮模型。调用与将结果发送给本轮模型分别确认，断开后通过历史回读。',
  })
  @ApiPayloadTooLargeResponse({
    description: '请求 JSON 超过 100 KiB',
    standardSchema: errorResponseSchema
      .omit({ errors: true })
      .extend({ code: z.literal(ErrorCode.INVALID_PARAMS) }),
  })
  @ApiOkResponse({
    description:
      '新生成以 SSE 返回，保存成功才发 finish，流内错误已脱敏。同标识同输入返回 JSON。',
    headers: {
      'x-vercel-ai-ui-message-stream': {
        description: '仅流式响应返回',
        schema: { type: 'string', enum: ['v1'] },
      },
    },
    content: {
      'text/event-stream': { schema: { type: 'string' } },
      'application/json': {
        schema: z.toJSONSchema(successResponseSchema(chatMessageSchema), {
          target: 'openapi-3.0',
        }) as SchemaObject,
      },
    },
  })
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '拒绝跨源请求或绑定模型不可用')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '标识、修订、关联、工具选择或生成状态冲突。',
  )
  @ApiBusinessErrorResponse(
    ErrorCode.TOO_MANY_REQUESTS,
    '每个用户每 60 秒最多请求 10 次',
  )
  @ApiServiceUnavailableResponse({
    description: '生成服务配置不可用',
    standardSchema: errorResponseSchema.omit({ errors: true }).extend({
      code: z.literal(ErrorCode.INTERNAL_ERROR),
      message: z.literal(errorDefinitions[ErrorCode.INTERNAL_ERROR].message),
    }),
  })
  @SerializeOptions({ schema: chatMessageSchema })
  async sendPluginMessage(
    @Req() request: Request,
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: conversationParamsSchema }) params: ConversationParamsDto,
    @Body({ schema: sendPluginMessageSchema }) body: SendPluginMessage,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (
      request.originalUrl !==
        '/api/agent/conversations/' + params.id + '/plugin-messages' ||
      request.headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        request.headers['content-type'] ?? '',
      ) ||
      request.headers['content-encoding'] !== undefined ||
      request.headers['content-transfer-encoding'] !== undefined
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const context = await this.mcp.context(
      request,
      response,
      params.id,
      body.clientMessageId,
    );
    if (!context) throw new BusinessException(ErrorCode.TOKEN_INVALID);
    return this.chat.sendPlugin(session, params.id, body, context);
  }
}

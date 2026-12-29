import {
  createSkillSchema,
  type CreateSkillDto,
  type DeleteSkillQueryDto,
  deleteSkillQuerySchema,
  ErrorCode,
  errorResponseSchema,
  skillListSchema,
  type SkillList,
  type SkillParamsDto,
  skillParamsSchema,
  type SkillQueryDto,
  skillQuerySchema,
  type Skill,
  skillSchema,
  type SkillToolList,
  skillToolListSchema,
  successResponseSchema,
  type UpdateSkillDto,
  updateSkillSchema,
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
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  SerializeOptions,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { errorDefinitions } from '../../../common/constants/error-code.js';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { McpHttpService } from '../mcp/mcp-http.service.js';
import { ReadToolRegistry } from '../tool/read-gateway.js';
import { SkillService } from './skill.service.js';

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

const ClientSignal = createParamDecorator(
  (_: unknown, context: ExecutionContext) => {
    const response = context.switchToHttp().getResponse<Response>();
    const controller = new AbortController();
    // The request stream may already be complete while storage I/O is pending.
    if (response.destroyed) return AbortSignal.abort();
    response.once('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    return controller.signal;
  },
);

const ApiStorageUnavailable = ApiServiceUnavailableResponse({
  description: '技能存储暂不可用或提交结果未确认，请保留草稿并刷新核对后重试',
  standardSchema: errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal(ErrorCode.INTERNAL_ERROR),
    message: z.literal(errorDefinitions[ErrorCode.INTERNAL_ERROR].message),
  }),
});

const ApiSkillTooLarge = ApiPayloadTooLargeResponse({
  description: '技能 JSON 请求体超过 480 KiB',
  standardSchema: errorResponseSchema.omit({ errors: true }).extend({
    code: z.literal(ErrorCode.INVALID_PARAMS),
    message: z.literal(errorDefinitions[ErrorCode.INVALID_PARAMS].message),
  }),
});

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
@Controller('agent')
export class SkillController {
  constructor(
    private readonly skills: SkillService,
    @Inject(ReadToolRegistry) private readonly registry: ReadToolRegistry,
    @Optional() private readonly mcp?: McpHttpService,
  ) {}

  @Get('skill-tools')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listSkillTools',
    summary: '列出本人可见的只读工具',
    description:
      '仅返回工具标识、说明、只读属性和当前状态。声明依赖不会授予权限。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(skillToolListSchema) })
  @SerializeOptions({ schema: skillToolListSchema })
  async listSkillTools(
    @Req() request: Request,
    @CurrentUserId() id: number,
    @ClientSignal() signal: AbortSignal,
    @Query({ schema: z.strictObject({}) }) _query: Record<string, never>,
  ): Promise<SkillToolList> {
    const existing = await this.registry.list(id, signal);
    const login = await this.mcp?.login(request);
    if (!login || !this.mcp) return existing;
    const remote = await this.mcp.skillTools(login, signal);
    return { list: [...existing.list, ...remote.list] };
  }

  @Get('skills')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listSkills',
    summary: '列出或搜索本人的技能摘要',
    description:
      '仅返回当前登录用户的未删除技能摘要，不含技能指令正文。search 对名称、标识和描述做不区分大小写的字面子串匹配；分页游标必须原样传递，更换搜索或启用筛选后从首页开始。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(skillListSchema) })
  @SerializeOptions({ schema: skillListSchema })
  list(
    @CurrentUserId() id: number,
    @Query({ schema: skillQuerySchema }) query: SkillQueryDto,
  ): Promise<SkillList> {
    return this.skills.listSkills(id, query);
  }

  @Get('skills/:id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getSkill',
    summary: '读取本人技能详情',
    description:
      '仅技能所有者可读，返回指令原文、已声明的工具依赖、参考文本和来源版本。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(skillSchema) })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '读取期间技能版本已变化')
  @ApiStorageUnavailable
  @SerializeOptions({ schema: skillSchema })
  get(
    @CurrentUserId() id: number,
    @Param({ schema: skillParamsSchema }) params: SkillParamsDto,
    @ClientSignal() signal: AbortSignal,
  ): Promise<Skill> {
    return this.skills.getSkill(id, params.id, signal);
  }

  @Post('skills')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'createSkill',
    summary: '创建本人技能',
    description:
      '名称为去除首尾空白后 1–80 个字符，标识仅小写字母、数字和单连字符并在本人范围内唯一，描述最多 500 个字符，指令原文保留前后空白、缩进与换行。可选填工具依赖、参考文本和来源版本。重复标识不会覆盖已有技能。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(skillSchema) })
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '本人已存在相同的技能标识')
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN)
  @ApiStorageUnavailable
  @ApiSkillTooLarge
  @SerializeOptions({ schema: skillSchema })
  create(
    @CurrentUserId() id: number,
    @Body({ schema: createSkillSchema }) body: CreateSkillDto,
    @ClientSignal() signal: AbortSignal,
  ): Promise<Skill> {
    return this.skills.createSkill(id, body, signal);
  }

  @Patch('skills/:id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'updateSkill',
    summary: '更新本人技能并生成新版本',
    description:
      '携带当前版本 expectedVersion 并至少修改一项。可单独修改工具依赖、参考文本或来源版本。省略的字段保持原值，数组整体替换，传 [] 清空。更新成功后返回新版本详情。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(skillSchema) })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '版本已变化或本人已存在相同的技能标识',
  )
  @ApiBusinessErrorResponse(ErrorCode.FORBIDDEN)
  @ApiStorageUnavailable
  @ApiSkillTooLarge
  @SerializeOptions({ schema: skillSchema })
  update(
    @CurrentUserId() id: number,
    @Param({ schema: skillParamsSchema }) params: SkillParamsDto,
    @Body({ schema: updateSkillSchema }) body: UpdateSkillDto,
    @ClientSignal() signal: AbortSignal,
  ): Promise<Skill> {
    return this.skills.updateSkill(id, params.id, body, signal);
  }

  @Delete('skills/:id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'deleteSkill',
    summary: '软删除本人技能',
    description:
      'expectedVersion 通过查询串传入正整数，与当前版本不一致时返回冲突。删除成功后响应 data 为 null。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(z.null()) })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '版本已变化')
  @SerializeOptions({ schema: z.null() })
  async remove(
    @CurrentUserId() id: number,
    @Param({ schema: skillParamsSchema }) params: SkillParamsDto,
    @Query({ schema: deleteSkillQuerySchema }) query: DeleteSkillQueryDto,
  ): Promise<null> {
    await this.skills.deleteSkill(id, params.id, query.expectedVersion);
    return null;
  }
}

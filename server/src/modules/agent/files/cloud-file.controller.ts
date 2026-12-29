import {
  cloudAttachmentSchema,
  cloudFileDeleteSchema,
  cloudFileListSchema,
  cloudFileParamsSchema,
  cloudFileQuerySchema,
  type CloudFileParams,
  type CloudFileQuery,
  ErrorCode,
  errorResponseSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Query,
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
import type { Request } from 'express';
import { z } from 'zod';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import { CloudFileService } from './cloud-file.service.js';

@ApiTags('agent')
@ApiBearerAuth()
@ApiBusinessErrorResponse(ErrorCode.INVALID_PARAMS)
@ApiUnauthorizedResponse({
  description: '缺少访问令牌、令牌无效或过期、账号不存在或已停用',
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
@Controller('agent/files')
export class CloudFileController {
  constructor(
    @Inject(CloudFileService)
    private readonly files: CloudFileService,
    @Inject(AuthSessionLifecycle)
    private readonly lifecycle: AuthSessionLifecycle,
  ) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'listCloudFiles',
    summary: '列出本人云文件',
    description:
      'files?conversationId&group=source 或 artifact 可按会话查询来源和产物，按最新引用分页。group 不与 q/origin 一起传。',
  })
  @ApiOkResponse({ standardSchema: successResponseSchema(cloudFileListSchema) })
  @SerializeOptions({ schema: cloudFileListSchema })
  async list(
    @Req() request: Request,
    @Query({ schema: cloudFileQuerySchema }) query: CloudFileQuery,
  ) {
    const userId = await this.currentUserId(request, true);
    return this.files.list(userId, query);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getCloudFile',
    summary: '读取本人云附件内容',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(cloudAttachmentSchema),
  })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND, '云文件不存在')
  @SerializeOptions({ schema: cloudAttachmentSchema })
  async get(
    @Req() request: Request,
    @Param({ schema: cloudFileParamsSchema }) params: CloudFileParams,
  ) {
    const userId = await this.currentUserId(request);
    return this.files.get(userId, params.id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'deleteCloudFile',
    summary: '删除本人云文件',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(cloudFileDeleteSchema),
  })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND, '云文件不存在')
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '云文件正在使用，暂不能删除')
  @SerializeOptions({ schema: cloudFileDeleteSchema })
  async remove(
    @Req() request: Request,
    @Param({ schema: cloudFileParamsSchema }) params: CloudFileParams,
  ) {
    const userId = await this.currentUserId(request);
    return this.files.remove(userId, params.id);
  }

  private async currentUserId(
    request: Request,
    allowDeclaredQuery = false,
  ): Promise<number> {
    const query = request.query as Record<string, unknown> | undefined;
    if (
      (!allowDeclaredQuery && Object.keys(query ?? {}).length > 0) ||
      request.headers['transfer-encoding'] !== undefined ||
      Number(request.headers['content-length'] ?? 0) > 0
    ) {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
    const login = await this.lifecycle.current(request);
    if (!login) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    return login.userId;
  }
}

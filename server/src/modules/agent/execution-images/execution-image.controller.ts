import {
  ErrorCode,
  errorResponseSchema,
  executionImageSchema,
  executionImageVariantSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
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
import { ExecutionImageService } from './execution-image.service.js';

const executionImageParamsSchema = z.strictObject({
  messageId: z.uuid(),
  imageId: z.uuid(),
  variant: executionImageVariantSchema,
});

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
@Controller('agent/execution-images')
export class ExecutionImageController {
  constructor(
    @Inject(ExecutionImageService)
    private readonly images: ExecutionImageService,
    @Inject(AuthSessionLifecycle)
    private readonly lifecycle: AuthSessionLifecycle,
  ) {}

  @Get(':messageId/:imageId/:variant')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    operationId: 'getExecutionImage',
    summary: '读取本人执行图片缩略图或原图',
  })
  @ApiOkResponse({
    standardSchema: successResponseSchema(executionImageSchema),
  })
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND, '执行图片不存在')
  @SerializeOptions({ schema: executionImageSchema })
  async get(
    @Req() request: Request,
    @Param({ schema: executionImageParamsSchema })
    params: z.infer<typeof executionImageParamsSchema>,
  ) {
    this.assertNoBodyOrQuery(request);
    const login = await this.requireLogin(request);
    const image = await this.images.get(
      login,
      params.messageId,
      params.imageId,
      params.variant,
    );
    const latest = await this.requireLogin(request);
    if (latest.userId !== login.userId) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    return image;
  }

  private assertNoBodyOrQuery(request: Request): void {
    const query = request.query as Record<string, unknown> | undefined;
    if (
      Object.keys(query ?? {}).length > 0 ||
      request.headers['transfer-encoding'] !== undefined ||
      Number(request.headers['content-length'] ?? 0) > 0
    ) {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
  }

  private async requireLogin(request: Request) {
    const login = await this.lifecycle.current(request);
    if (!login) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    return login;
  }
}

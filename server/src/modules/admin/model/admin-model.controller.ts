import {
  aiModelListSchema,
  aiModelSchema,
  type CreateAiModelDto,
  createAiModelSchema,
  ErrorCode,
  modelAccessSchema,
  type ModelParamsDto,
  modelParamsSchema,
  modelProviderListSchema,
  modelUserPageSchema,
  type ModelUserQueryDto,
  modelUserQuerySchema,
  type SetAiModelEnabledDto,
  setAiModelEnabledSchema,
  type UpdateAiModelDto,
  updateAiModelSchema,
} from '@best/contracts';
import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { ApiBusinessErrorResponse } from '../../../common/decorators/api-response.decorator.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ModelService } from '../../agent/model/model.service.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  type AdminModelRequest,
  ModelAccessOnly,
  ModelAdminGuard,
} from './model-admin.guard.js';
import { ModelAuditInterceptor } from './model-audit.interceptor.js';
import { ModelCatalogService } from './model-catalog.service.js';
import { ModelOperation, ModelResponses, modelUserId } from './model-http.js';

@ApiTags('admin')
@ModelResponses()
@ApiBusinessErrorResponse(ErrorCode.FORBIDDEN, '无模型管理权限或跨源请求')
@UseGuards(JwtAuthGuard, ModelAdminGuard)
@UseInterceptors(ModelAuditInterceptor)
@Controller('admin')
export class AdminModelController {
  constructor(
    private readonly catalog: ModelCatalogService,
    private readonly models: ModelService,
  ) {}

  @Get('model-access')
  @ModelAccessOnly(true)
  @ModelOperation('getModelAccess', '查询本人模型管理权限', modelAccessSchema)
  getModelAccess(@Req() request: AdminModelRequest) {
    return { canManageModels: request.canManageModels };
  }

  @Get('model-users')
  @ModelOperation(
    'listModelUsers',
    '搜索可授权的启用账号',
    modelUserPageSchema,
    'query',
  )
  listModelUsers(
    @Query({ schema: modelUserQuerySchema }) query: ModelUserQueryDto,
  ) {
    return this.catalog.listModelUsers(query);
  }

  @Get('model-providers')
  @ModelOperation(
    'listModelProviders',
    '列出服务端注册的只读连接',
    modelProviderListSchema,
  )
  listModelProviders() {
    return { list: this.models.listProviders() };
  }

  @Get('models')
  @ModelOperation('listAiModels', '列出模型配置与授权', aiModelListSchema)
  listAiModels() {
    return this.catalog.listAiModels();
  }

  @Post('models')
  @ModelOperation('createAiModel', '创建停用的模型', aiModelSchema, 'body')
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '同一连接下的模型标识重复')
  createAiModel(
    @Body({ schema: createAiModelSchema }) input: CreateAiModelDto,
  ) {
    if (!this.models.hasProvider(input.providerId)) {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
    return this.catalog.createAiModel(input);
  }

  @Patch('models/:id')
  @ModelOperation(
    'updateAiModel',
    '更新模型名称、输出上限和授权',
    aiModelSchema,
    'body',
  )
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  updateAiModel(
    @Param({ schema: modelParamsSchema }) params: ModelParamsDto,
    @Body({ schema: updateAiModelSchema }) input: UpdateAiModelDto,
  ) {
    return this.catalog.updateAiModel(params.id, input);
  }

  @Put('models/:id/enabled')
  @ModelOperation('setAiModelEnabled', '启用或停用模型', aiModelSchema, 'body')
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '启用前须通过测试，不能停用当前默认模型',
  )
  setAiModelEnabled(
    @Param({ schema: modelParamsSchema }) params: ModelParamsDto,
    @Body({ schema: setAiModelEnabledSchema }) input: SetAiModelEnabledDto,
  ) {
    return this.catalog.setAiModelEnabled(params.id, input.enabled);
  }

  @Put('models/:id/default')
  @ModelOperation('setDefaultAiModel', '切换新会话的默认模型', aiModelSchema)
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '默认模型必须已启用并且通过测试',
  )
  setDefaultAiModel(
    @Param({ schema: modelParamsSchema }) params: ModelParamsDto,
  ) {
    return this.catalog.setDefaultAiModel(params.id);
  }

  @Put('models/:id/translation')
  @ModelOperation(
    'setTranslationAiModel',
    '切换思考摘要翻译模型',
    aiModelSchema,
  )
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(
    ErrorCode.CONFLICT,
    '翻译模型必须已启用并且通过测试',
  )
  setTranslationAiModel(
    @Param({ schema: modelParamsSchema }) params: ModelParamsDto,
  ) {
    return this.catalog.setTranslationAiModel(params.id);
  }

  @Post('models/:id/test')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    default: {
      getTracker: (_, context) =>
        String(
          modelUserId(context.switchToHttp().getRequest<AdminModelRequest>()),
        ),
    },
  })
  @ModelOperation(
    'testAiModel',
    '单次付费连接测试，连接失败也返回最近测试记录',
    aiModelSchema,
  )
  @ApiBusinessErrorResponse(ErrorCode.NOT_FOUND)
  @ApiBusinessErrorResponse(ErrorCode.CONFLICT, '配置已变化或已发起新测试')
  @ApiBusinessErrorResponse(
    ErrorCode.TOO_MANY_REQUESTS,
    '每个管理员每 60 秒最多测试 10 次',
  )
  async testAiModel(
    @Param({ schema: modelParamsSchema }) params: ModelParamsDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.once('close', cancel);
    if (response.destroyed) cancel();
    try {
      const test = await this.catalog.beginTest(params.id);
      // No transaction spans the upstream call. Only this attempt can commit its result.
      const result = await this.models.testConnection(
        test.model,
        controller.signal,
      );
      return await this.catalog.finishTest(test, result);
    } finally {
      response.off('close', cancel);
    }
  }
}

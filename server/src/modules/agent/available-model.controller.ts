import {
  availableModelListSchema,
  translationModelSchema,
} from '@best/contracts';
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ModelCatalogService } from '../admin/model/model-catalog.service.js';
import {
  ModelOperation,
  type ModelRequest,
  ModelResponses,
  modelUserId,
} from '../admin/model/model-http.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { ModelService } from './model/model.service.js';

@ApiTags('agent')
@ModelResponses()
@UseGuards(JwtAuthGuard)
@Controller('agent')
export class AvailableModelController {
  constructor(
    private readonly catalog: ModelCatalogService,
    private readonly models: ModelService,
  ) {}

  @Get('models')
  @ModelOperation(
    'listAvailableModels',
    '列出本人获准使用的已启用模型',
    availableModelListSchema,
  )
  list(@Req() request: ModelRequest) {
    return this.catalog.listAvailableModels(modelUserId(request));
  }

  @Get('translation-model')
  @ModelOperation(
    'getTranslationModel',
    '查询本人可用的思考摘要翻译模型',
    translationModelSchema,
  )
  getTranslationModel(@Req() request: ModelRequest) {
    const providers = this.models
      .listProviders()
      .filter((provider) => provider.configured)
      .map((provider) => provider.id);
    return this.catalog.getTranslationModel(modelUserId(request), providers);
  }
}

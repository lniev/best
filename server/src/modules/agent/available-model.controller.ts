import { availableModelListSchema } from '@best/contracts';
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

@ApiTags('agent')
@ModelResponses()
@UseGuards(JwtAuthGuard)
@Controller('agent/models')
export class AvailableModelController {
  constructor(private readonly catalog: ModelCatalogService) {}

  @Get()
  @ModelOperation(
    'listAvailableModels',
    '列出本人获准使用的已启用模型',
    availableModelListSchema,
  )
  list(@Req() request: ModelRequest) {
    return this.catalog.listAvailableModels(modelUserId(request));
  }
}

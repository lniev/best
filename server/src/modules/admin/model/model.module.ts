import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.js';
import { ModelService } from '../../agent/model/model.service.js';
import { ModelCatalogService } from './model-catalog.service.js';

@Module({
  imports: [DatabaseModule],
  providers: [ModelCatalogService, ModelService],
  exports: [ModelCatalogService, ModelService],
})
export class ModelModule {}

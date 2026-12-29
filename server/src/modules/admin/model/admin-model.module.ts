import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.js';
import { AuthModule } from '../../auth/auth.module.js';
import { AdminModelController } from './admin-model.controller.js';
import { ModelModule } from './model.module.js';

@Module({
  imports: [AuthModule, DatabaseModule, ModelModule],
  controllers: [AdminModelController],
})
export class AdminModelModule {}

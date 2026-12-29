import {
  type MiddlewareConsumer,
  Module,
  type NestModule,
  StandardSchemaSerializerInterceptor,
} from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { HttpExceptionFilter } from './common/filters/http-exception.filter.js';
import { ResponseInterceptor } from './common/interceptors/response.interceptor.js';
import { RequestValidationPipe } from './common/pipes/request-validation.pipe.js';
import { assignRequestId } from './common/request-id.js';
import { AdminModelModule } from './modules/admin/model/admin-model.module.js';
import { AgentModule } from './modules/agent/agent.module.js';
import { AuthModule } from './modules/auth/auth.module.js';

export const API_PREFIX = 'api';

// The offline schema generator scans the same HTTP modules without booting the database.
@Module({
  imports: [AuthModule, AgentModule, AdminModelModule],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_PIPE, useClass: RequestValidationPipe },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    // Interceptors unwind in reverse order. Validate the payload before wrapping it.
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: StandardSchemaSerializerInterceptor },
  ],
})
export class ApiModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(assignRequestId).forRoutes('{*path}');
  }
}

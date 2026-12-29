import { aiModelSchema, modelParamsSchema } from '@best/contracts';
import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  Logger,
  type NestInterceptor,
} from '@nestjs/common';
import { tap } from 'rxjs';
import { z } from 'zod';
import { type ModelRequest, modelUserId } from './model-http.js';

const modelResult = z.object({
  id: modelParamsSchema.shape.id,
  enabled: aiModelSchema.shape.enabled,
  lastTestStatus: aiModelSchema.shape.lastTestStatus,
});

@Injectable()
export class ModelAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('ModelAudit');

  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<ModelRequest>();
    const actor = modelUserId(request);
    const action = context.getHandler().name;
    const target = modelParamsSchema.safeParse(request.params).data?.id ?? null;
    const record = (result: string, id = target) => {
      this.logger.log({
        action,
        actor,
        target: id,
        time: new Date().toISOString(),
        result,
      });
    };

    // Project only controlled values. Do not forward input, error messages or grants.
    return next.handle().pipe(
      tap({
        next: (value: unknown) => {
          const model = modelResult.safeParse(value).data;
          if (model && action === 'testAiModel') {
            record(model.lastTestStatus, model.id);
          } else if (model && action === 'setAiModelEnabled') {
            record(model.enabled ? 'enabled' : 'disabled', model.id);
          } else {
            record('success', model?.id);
          }
        },
        error: () => record('failed'),
      }),
    );
  }
}

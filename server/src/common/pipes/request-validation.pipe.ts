import { ErrorCode, type FieldError } from '@best/contracts';
import {
  type ArgumentMetadata,
  Injectable,
  type PipeTransform,
  StandardSchemaValidationPipe,
  type StandardSchemaValidationPipeOptions,
} from '@nestjs/common';
import { z } from 'zod';
import { BusinessException } from '../exceptions/business.exception.js';

type Issues = Parameters<
  NonNullable<StandardSchemaValidationPipeOptions['exceptionFactory']>
>[0];

// Record keys and custom issue paths may contain user input. Only expose
// declared object properties and array indices, never the raw issue message.
function fieldName(metadata: ArgumentMetadata, issue: Issues[number]) {
  let schema: unknown = metadata.schema;
  const parts: (string | number)[] = metadata.data ? [metadata.data] : [];
  for (const segment of issue.path ?? []) {
    const key = typeof segment === 'object' ? segment.key : segment;
    while (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
      schema = schema.unwrap();
    }
    if (
      schema instanceof z.ZodObject &&
      typeof key === 'string' &&
      Object.hasOwn(schema.shape, key)
    ) {
      schema = schema.shape[key];
    } else if (schema instanceof z.ZodArray && typeof key === 'number') {
      schema = schema.element;
    } else {
      break;
    }
    parts.push(key);
  }
  return parts.join('.') || metadata.type;
}

export class FieldValidationException extends BusinessException {
  readonly errors: FieldError[];

  constructor(metadata: ArgumentMetadata, issues: Issues) {
    super(ErrorCode.INVALID_PARAMS);
    this.errors = issues.slice(0, 100).map((issue) => ({
      field: fieldName(metadata, issue),
      message: '字段值无效',
    }));
  }
}

@Injectable()
export class RequestValidationPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata) {
    if (!metadata.schema) return value;

    const pipe = new StandardSchemaValidationPipe({
      exceptionFactory: (issues) =>
        new FieldValidationException(metadata, issues),
    });
    return pipe.transform(value, metadata);
  }
}

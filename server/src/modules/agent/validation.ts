import type { z } from 'zod';

export type AgentValidationKind = 'tool-input' | 'model-output';

export interface AgentValidationIssue {
  path: Array<string | number>;
  code: string;
  message: string;
}

const KIND_LABELS: Record<AgentValidationKind, string> = {
  'tool-input': 'Tool input',
  'model-output': 'Model output',
};

const SAFE_MESSAGES: Record<string, string> = {
  invalid_type: 'Invalid type',
  too_small: 'Value is too small',
  too_big: 'Value is too large',
  invalid_format: 'Invalid format',
  not_multiple_of: 'Invalid value',
  unrecognized_keys: 'Unrecognized key',
  invalid_union: 'Invalid value',
  invalid_key: 'Invalid key',
  invalid_element: 'Invalid element',
  invalid_value: 'Invalid value',
  custom: 'Invalid value',
  validation_failed: 'Validation failed',
};

function safeMessage(code: string): string {
  return SAFE_MESSAGES[code] ?? 'Invalid value';
}

function toSafeIssues(error: z.ZodError): AgentValidationIssue[] {
  return error.issues.map((issue) => {
    const code = issue.code ?? 'custom';
    return {
      path: issue.path.map((segment) =>
        typeof segment === 'number' ? segment : String(segment),
      ),
      code,
      message: safeMessage(code),
    };
  });
}

export class AgentValidationError extends Error {
  readonly kind: AgentValidationKind;
  readonly issues: AgentValidationIssue[];

  constructor(kind: AgentValidationKind, issues: AgentValidationIssue[]) {
    super(`${KIND_LABELS[kind]} validation failed`);
    this.name = 'AgentValidationError';
    this.kind = kind;
    this.issues = issues;
  }
}

function parseOrThrow<TSchema extends z.ZodType>(
  kind: AgentValidationKind,
  schema: TSchema,
  value: unknown,
): z.output<TSchema> {
  try {
    const result = schema.safeParse(value);
    if (result.success) {
      return result.data;
    }
    throw new AgentValidationError(kind, toSafeIssues(result.error));
  } catch (error) {
    if (error instanceof AgentValidationError) {
      throw error;
    }
    throw new AgentValidationError(kind, [
      {
        path: [],
        code: 'validation_failed',
        message: safeMessage('validation_failed'),
      },
    ]);
  }
}

export function parseToolInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
): z.output<TSchema> {
  return parseOrThrow('tool-input', schema, input);
}

export function parseModelOutput<TSchema extends z.ZodType>(
  schema: TSchema,
  output: unknown,
): z.output<TSchema> {
  return parseOrThrow('model-output', schema, output);
}

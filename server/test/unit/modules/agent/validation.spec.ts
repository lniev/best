import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AgentValidationError,
  parseModelOutput,
  parseToolInput,
} from '../../../../src/modules/agent/validation.js';

function captureError(action: () => unknown): AgentValidationError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AgentValidationError);
    return error as AgentValidationError;
  }
  throw new Error('Expected validation to fail');
}

describe('parseToolInput', () => {
  const toolInputSchema = z.object({
    query: z.string().trim().min(1),
    limit: z.number().int().positive().default(5),
  });

  it('returns parsed tool input and infers the caller schema type', () => {
    const input = parseToolInput(toolInputSchema, {
      query: '  summarize  ',
    });

    expectTypeOf(input).toEqualTypeOf<{ query: string; limit: number }>();
    expect(input).toEqual({ query: 'summarize', limit: 5 });
  });

  it('rejects invalid tool input before executing the tool', () => {
    const executeTool =
      vi.fn<(args: { query: string; limit: number }) => void>();
    const runTool = (rawInput: unknown) => {
      const args = parseToolInput(toolInputSchema, rawInput);
      executeTool(args);
    };

    const error = captureError(() => runTool({ query: 'ok', limit: 0 }));

    expect(executeTool).not.toHaveBeenCalled();
    expect(error.kind).toBe('tool-input');
    expect(error.message).toBe('Tool input validation failed');
    expect(error.issues).toEqual([
      {
        path: ['limit'],
        code: 'too_small',
        message: 'Value is too small',
      },
    ]);
  });

  it('executes the tool with parsed input when validation succeeds', () => {
    const executeTool =
      vi.fn<(args: { query: string; limit: number }) => void>();
    const runTool = (rawInput: unknown) => {
      const args = parseToolInput(toolInputSchema, rawInput);
      executeTool(args);
    };

    runTool({ query: 'search', limit: 2 });

    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledWith({ query: 'search', limit: 2 });
  });

  it('does not echo sensitive input or custom schema messages', () => {
    const secret = 'sk-live-secret-9f8e7d';
    const schema = z
      .strictObject({ token: z.string() })
      .superRefine((value, ctx) => {
        ctx.addIssue({
          code: 'custom',
          path: ['token'],
          message: `Rejected token: ${value.token}`,
        });
      });

    const error = captureError(() =>
      parseToolInput(schema, { token: secret, leaked: secret }),
    );

    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(JSON.stringify(error.issues)).not.toContain('leaked');
    expect(error.issues).toEqual([
      { path: [], code: 'unrecognized_keys', message: 'Unrecognized key' },
      { path: ['token'], code: 'custom', message: 'Invalid value' },
    ]);
  });

  it('hides unexpected schema errors', () => {
    const secret = 'internal-secret-value';
    const schema = z.string().superRefine(() => {
      throw new Error(`validator crashed with ${secret}`);
    });

    const error = captureError(() => parseToolInput(schema, secret));

    expect(error.kind).toBe('tool-input');
    expect(error.issues).toEqual([
      {
        path: [],
        code: 'validation_failed',
        message: 'Validation failed',
      },
    ]);
    expect(JSON.stringify(error)).not.toContain(secret);
  });
});

describe('parseModelOutput', () => {
  const modelOutputSchema = z.object({
    answer: z.string().min(1),
    confidence: z.number().min(0).max(1),
    citations: z.array(z.string()).default([]),
  });

  it('returns structured model output and infers the caller schema type', () => {
    const output = parseModelOutput(modelOutputSchema, {
      answer: 'Done',
      confidence: 0.8,
    });

    expectTypeOf(output).toEqualTypeOf<z.infer<typeof modelOutputSchema>>();
    expect(output).toEqual({
      answer: 'Done',
      confidence: 0.8,
      citations: [],
    });
  });

  it('does not pass invalid model output downstream', () => {
    const handleOutput =
      vi.fn<(output: z.infer<typeof modelOutputSchema>) => void>();
    const processModelOutput = (rawOutput: unknown) => {
      const output = parseModelOutput(modelOutputSchema, rawOutput);
      handleOutput(output);
    };

    const error = captureError(() =>
      processModelOutput({ answer: 'Done', confidence: 2 }),
    );

    expect(handleOutput).not.toHaveBeenCalled();
    expect(error.kind).toBe('model-output');
    expect(error.message).toBe('Model output validation failed');
    expect(error.issues).toEqual([
      {
        path: ['confidence'],
        code: 'too_big',
        message: 'Value is too large',
      },
    ]);
  });

  it('passes valid model output downstream', () => {
    const handleOutput =
      vi.fn<(output: z.infer<typeof modelOutputSchema>) => void>();
    const processModelOutput = (rawOutput: unknown) => {
      const output = parseModelOutput(modelOutputSchema, rawOutput);
      handleOutput(output);
    };

    processModelOutput({
      answer: 'Done',
      confidence: 1,
      citations: ['source-1'],
    });

    expect(handleOutput).toHaveBeenCalledTimes(1);
    expect(handleOutput).toHaveBeenCalledWith({
      answer: 'Done',
      confidence: 1,
      citations: ['source-1'],
    });
  });

  it('sanitizes model output errors without raw values', () => {
    const secret = 'confidential-model-field';
    const schema = z.object({
      answer: z.string().refine((value) => value !== secret, {
        error: `Secret answer rejected: ${secret}`,
      }),
    });

    const error = captureError(() =>
      parseModelOutput(schema, { answer: secret }),
    );

    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(error.issues).toEqual([
      { path: ['answer'], code: 'custom', message: 'Invalid value' },
    ]);
  });
});

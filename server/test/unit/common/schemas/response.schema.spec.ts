import {
  ErrorCode,
  errorResponseSchema,
  fieldErrorSchema,
  loginResponseSchema,
  successResponseSchema,
} from '@best/contracts';
import { expectTypeOf } from 'vitest';
import { z } from 'zod';
import { errorDefinitions } from '../../../../src/common/constants/error-code.js';

const requestId = '7c1f6a6e-6f1a-4d5e-9f0e-2b8c4d6e8f01';
const supportedCodes = Object.values(ErrorCode).filter(
  (value): value is ErrorCode => typeof value === 'number',
);

describe('fieldErrorSchema', () => {
  it('accepts a field/message pair', () => {
    expect(
      fieldErrorSchema.parse({ field: 'username', message: 'Invalid input' }),
    ).toEqual({ field: 'username', message: 'Invalid input' });
  });

  it('rejects missing or malformed entries', () => {
    for (const value of [
      {},
      { field: 'username' },
      { message: 'Invalid input' },
      { field: 1, message: 'Invalid input' },
      { field: 'username', message: '' },
      { field: 'username', message: 2 },
    ]) {
      expect(fieldErrorSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('successResponseSchema', () => {
  const responseSchema = successResponseSchema(loginResponseSchema);
  const validResponse = {
    code: 0,
    message: '登录成功',
    data: {
      accessToken: 'synthetic-token',
      tokenType: 'Bearer',
      expiresIn: 900,
      user: { id: 1, username: 'alice' },
    },
    requestId,
  };

  it('accepts a wrapped payload and validates the concrete data schema', () => {
    expect(responseSchema.parse(validResponse)).toEqual(validResponse);
  });

  it('rejects non-zero codes and invalid envelope fields', () => {
    for (const value of [
      { ...validResponse, code: 1 },
      { ...validResponse, code: ErrorCode.INVALID_PARAMS },
      { ...validResponse, code: '0' },
      { ...validResponse, code: undefined },
      { ...validResponse, message: '' },
      { ...validResponse, message: undefined },
      { ...validResponse, requestId: '' },
      { ...validResponse, requestId: undefined },
    ]) {
      expect(responseSchema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects missing or invalid business data', () => {
    for (const data of [
      undefined,
      null,
      { ...validResponse.data, accessToken: '' },
      { ...validResponse.data, tokenType: 'Basic' },
      { ...validResponse.data, expiresIn: 901 },
      { ...validResponse.data, user: { id: '1', username: 'alice' } },
      { ...validResponse.data, user: { id: 1, username: '' } },
    ]) {
      expect(responseSchema.safeParse({ ...validResponse, data }).success).toBe(
        false,
      );
    }
  });

  it('supports responses without business data through z.null()', () => {
    const emptySchema = successResponseSchema(z.null());
    const validEmpty = {
      code: 0,
      message: 'success',
      data: null,
      requestId,
    };

    expect(emptySchema.parse(validEmpty)).toEqual(validEmpty);
    for (const value of [
      { ...validEmpty, data: {} },
      { ...validEmpty, data: [] },
      { ...validEmpty, data: undefined },
      { ...validEmpty, code: 1 },
      { ...validEmpty, requestId: '' },
    ]) {
      expect(emptySchema.safeParse(value).success).toBe(false);
    }
  });

  it('infers the data and envelope types from the supplied schema', () => {
    type Body = z.infer<typeof responseSchema>;
    expectTypeOf<Body>().toEqualTypeOf<{
      code: 0;
      message: string;
      data: {
        accessToken: string;
        tokenType: 'Bearer';
        expiresIn: 900;
        user: { id: number; username: string };
      };
      requestId: string;
    }>();

    const emptySchema = successResponseSchema(z.null());
    expectTypeOf<z.infer<typeof emptySchema>>().toEqualTypeOf<{
      code: 0;
      message: string;
      data: null;
      requestId: string;
    }>();
  });

  it('exports concrete data fields to OpenAPI 3.0 JSON Schema', () => {
    const jsonSchema = z.toJSONSchema(responseSchema, {
      target: 'openapi-3.0',
    });

    expect(jsonSchema).toMatchObject({
      type: 'object',
      required: ['code', 'message', 'data', 'requestId'],
      properties: {
        code: { type: 'number', enum: [0] },
        message: { type: 'string', minLength: 1 },
        data: {
          type: 'object',
          required: ['accessToken', 'tokenType', 'expiresIn', 'user'],
          properties: {
            accessToken: { type: 'string', minLength: 1 },
            tokenType: { type: 'string', enum: ['Bearer'] },
            expiresIn: { type: 'number', enum: [900] },
            user: {
              type: 'object',
              required: ['id', 'username'],
              properties: {
                id: { type: 'integer' },
                username: { type: 'string', minLength: 1 },
              },
            },
          },
        },
        requestId: { type: 'string', minLength: 1 },
      },
    });
  });
});

describe('errorResponseSchema', () => {
  it.each(supportedCodes)('accepts supported error code %i', (code) => {
    const response = {
      code,
      message: errorDefinitions[code].message,
      data: null,
      requestId,
    };
    expect(errorResponseSchema.parse(response)).toEqual(response);
  });

  it('accepts field errors on validation failures', () => {
    const response = {
      code: ErrorCode.INVALID_PARAMS,
      message: '请求参数校验失败',
      data: null,
      requestId,
      errors: [
        { field: 'username', message: 'Invalid input' },
        { field: 'password', message: 'Invalid input' },
      ],
    };
    expect(errorResponseSchema.parse(response)).toEqual(response);
  });

  it('rejects success codes and unsupported business codes', () => {
    for (const code of [
      0,
      1,
      10006,
      20005,
      30001,
      40002,
      90002,
      '10001',
      null,
      undefined,
    ]) {
      expect(
        errorResponseSchema.safeParse({
          code,
          message: 'error',
          data: null,
          requestId,
        }).success,
      ).toBe(false);
    }
  });

  it('requires null data, a message and a non-empty requestId', () => {
    const valid = {
      code: ErrorCode.NOT_FOUND,
      message: '资源不存在',
      data: null,
      requestId,
    };
    for (const value of [
      { ...valid, data: {} },
      { ...valid, data: [] },
      { ...valid, data: 'x' },
      { ...valid, data: undefined },
      { ...valid, requestId: '' },
      { ...valid, requestId: undefined },
      { ...valid, message: '' },
      { ...valid, message: undefined },
    ]) {
      expect(errorResponseSchema.safeParse(value).success).toBe(false);
    }
  });

  it('validates the optional errors entries', () => {
    const valid = {
      code: ErrorCode.INVALID_PARAMS,
      message: '请求参数校验失败',
      data: null,
      requestId,
    };
    expect(errorResponseSchema.safeParse(valid).success).toBe(true);

    for (const errors of [
      null,
      'username',
      [{}],
      [{ field: 'username' }],
      [{ message: 'Invalid input' }],
      [{ field: 'username', message: '' }],
      [{ field: 1, message: 'Invalid input' }],
    ]) {
      expect(errorResponseSchema.safeParse({ ...valid, errors }).success).toBe(
        false,
      );
    }
  });

  it('infers the error envelope type', () => {
    type ErrorBody = z.infer<typeof errorResponseSchema>;
    expectTypeOf<keyof ErrorBody>().toEqualTypeOf<
      'code' | 'message' | 'data' | 'requestId' | 'errors'
    >();
    expectTypeOf<ErrorBody['code']>().toEqualTypeOf<ErrorCode>();
    expectTypeOf<ErrorBody['message']>().toEqualTypeOf<string>();
    expectTypeOf<ErrorBody['data']>().toEqualTypeOf<null>();
    expectTypeOf<ErrorBody['requestId']>().toEqualTypeOf<string>();
    expectTypeOf<ErrorBody['errors']>().toEqualTypeOf<
      { field: string; message: string }[] | undefined
    >();

    const response: ErrorBody = {
      code: ErrorCode.INVALID_CREDENTIALS,
      message: '用户名或密码错误',
      data: null,
      requestId,
    };
    expectTypeOf(response.errors).toEqualTypeOf<
      { field: string; message: string }[] | undefined
    >();
  });

  it('exports supported codes and concrete fields to OpenAPI 3.0 JSON Schema', () => {
    const jsonSchema = z.toJSONSchema(errorResponseSchema, {
      target: 'openapi-3.0',
    });

    expect(jsonSchema).toMatchObject({
      type: 'object',
      required: ['code', 'message', 'data', 'requestId'],
      properties: {
        code: {
          type: 'number',
          enum: [
            10001, 10002, 10003, 10004, 10005, 90001, 20001, 20002, 20003,
            20004, 40001,
          ],
        },
        message: { type: 'string', minLength: 1 },
        data: { nullable: true, enum: [null] },
        requestId: { type: 'string', minLength: 1 },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            required: ['field', 'message'],
            properties: {
              field: { type: 'string' },
              message: { type: 'string', minLength: 1 },
            },
          },
        },
      },
    });
  });
});

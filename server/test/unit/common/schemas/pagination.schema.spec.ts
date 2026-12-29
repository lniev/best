import { pageDataSchema, successResponseSchema } from '@best/contracts';
import { expectTypeOf } from 'vitest';
import { z } from 'zod';

const itemSchema = z.object({
  id: z.int().positive(),
  title: z.string().min(1),
});
const pageSchema = pageDataSchema(itemSchema);
const validPage = {
  list: [
    { id: 1, title: 'first' },
    { id: 2, title: 'second' },
  ],
  total: 2,
  page: 1,
  pageSize: 10,
};

describe('pageDataSchema', () => {
  it('accepts a page whose items match the supplied schema', () => {
    expect(pageSchema.parse(validPage)).toEqual(validPage);
  });

  it('accepts an empty page', () => {
    const emptyPage = { list: [], total: 0, page: 1, pageSize: 20 };
    expect(pageSchema.parse(emptyPage)).toEqual(emptyPage);
  });

  it('rejects missing or invalid items', () => {
    for (const value of [
      { ...validPage, list: undefined },
      { ...validPage, list: 'not-a-list' },
      { ...validPage, list: [{}] },
      { ...validPage, list: [{ id: 1, title: '' }] },
      { ...validPage, list: [{ id: 0, title: 'x' }] },
      { ...validPage, list: [{ id: '1', title: 'x' }] },
    ]) {
      expect(pageSchema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects missing, negative or non-integer pagination bounds', () => {
    for (const value of [
      { ...validPage, total: undefined },
      { ...validPage, total: -1 },
      { ...validPage, total: 1.5 },
      { ...validPage, total: '2' },
      { ...validPage, page: undefined },
      { ...validPage, page: 0 },
      { ...validPage, page: -1 },
      { ...validPage, page: 1.5 },
      { ...validPage, pageSize: undefined },
      { ...validPage, pageSize: 0 },
      { ...validPage, pageSize: -10 },
      { ...validPage, pageSize: 2.5 },
    ]) {
      expect(pageSchema.safeParse(value).success).toBe(false);
    }
  });

  it('infers item types through the generic helper and success wrapper', () => {
    type Page = z.infer<typeof pageSchema>;
    expectTypeOf<Page>().toEqualTypeOf<{
      list: { id: number; title: string }[];
      total: number;
      page: number;
      pageSize: number;
    }>();

    const wrappedSchema = successResponseSchema(pageSchema);
    type Wrapped = z.infer<typeof wrappedSchema>;
    expectTypeOf<Wrapped>().toEqualTypeOf<{
      code: 0;
      message: string;
      data: {
        list: { id: number; title: string }[];
        total: number;
        page: number;
        pageSize: number;
      };
      requestId: string;
    }>();

    const wrappedPage = {
      code: 0 as const,
      message: 'success',
      data: validPage,
      requestId: 'req-1',
    };
    expect(wrappedSchema.parse(wrappedPage)).toEqual(wrappedPage);
    expect(
      wrappedSchema.safeParse({
        ...wrappedPage,
        data: { ...validPage, page: 0 },
      }).success,
    ).toBe(false);
  });

  it('exports concrete pagination fields to OpenAPI 3.0 JSON Schema', () => {
    const jsonSchema = z.toJSONSchema(pageSchema, {
      target: 'openapi-3.0',
    });

    expect(jsonSchema).toMatchObject({
      type: 'object',
      required: ['list', 'total', 'page', 'pageSize'],
      properties: {
        list: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'title'],
            properties: {
              id: { type: 'integer' },
              title: { type: 'string', minLength: 1 },
            },
          },
        },
        total: { type: 'integer', minimum: 0 },
        page: { type: 'integer' },
        pageSize: { type: 'integer' },
      },
    });
  });
});

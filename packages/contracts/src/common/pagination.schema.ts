import { z } from 'zod';

const totalSchema = z.int().nonnegative();
const pageSchema = z.int().positive();
const pageSizeSchema = z.int().positive();

export function pageDataSchema<TItem extends z.ZodType>(itemSchema: TItem) {
  return z.object({
    list: z.array(itemSchema),
    total: totalSchema,
    page: pageSchema,
    pageSize: pageSizeSchema,
  });
}

export type PageData<T> = z.infer<
  ReturnType<typeof pageDataSchema<z.ZodType<T>>>
>;

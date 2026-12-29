import { z } from 'zod';
import { RequestValidationPipe } from '../../../../src/common/pipes/request-validation.pipe.js';

describe('RequestValidationPipe', () => {
  const pipe = new RequestValidationPipe();

  it('keeps nested schema paths without exposing issue text or record keys', async () => {
    const schema = z.object({
      items: z.array(z.object({ name: z.string().min(2) })).optional(),
      options: z.record(z.string(), z.number()),
      note: z.string().refine(() => false, { error: 'private details' }),
    });
    const body = {
      items: [{ name: '' }],
      options: { privateKey: 'x' },
      note: '',
    };
    await expect(
      pipe.transform(body, { type: 'body', schema }),
    ).rejects.toMatchObject({
      errors: [
        { field: 'items.0.name', message: '字段值无效' },
        { field: 'options', message: '字段值无效' },
        { field: 'note', message: '字段值无效' },
      ],
    });
  });

  it('uses the decorated parameter name when a scalar has no issue path', async () => {
    await expect(
      pipe.transform('x', { type: 'param', data: 'id', schema: z.int() }),
    ).rejects.toMatchObject({
      errors: [{ field: 'id', message: '字段值无效' }],
    });
  });
});

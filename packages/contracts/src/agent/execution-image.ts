import { z } from 'zod';

export const executionImageVariantSchema = z.enum(['thumbnail', 'original']);
export type ExecutionImageVariant = z.infer<typeof executionImageVariantSchema>;

export const generatedImageActionSchema = z.strictObject({
  taskId: z.uuidv4(),
  imageId: z.uuidv4(),
  action: z.enum(['copy', 'download', 'save', 'reveal']),
});
export type GeneratedImageAction = z.infer<typeof generatedImageActionSchema>;

export const EXECUTION_IMAGE_MAX_DATA_URL_LENGTH = 12 * 1024 * 1024;

const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
const prefixes = [
  'data:image/png;base64,',
  'data:image/jpeg;base64,',
  'data:image/webp;base64,',
];

function isExecutionImageDataUrl(value: string) {
  if (value.length > EXECUTION_IMAGE_MAX_DATA_URL_LENGTH) return false;
  const prefix = prefixes.find((candidate) => value.startsWith(candidate));
  if (!prefix) return false;
  const payload = value.slice(prefix.length);
  return payload.length > 0 && payload.length % 4 === 0 && base64.test(payload);
}

export const executionImageSchema = z.strictObject({
  dataUrl: z
    .string()
    .refine(isExecutionImageDataUrl, 'Expected a PNG, JPEG or WebP base64 data URL'),
});
export type ExecutionImage = z.infer<typeof executionImageSchema>;

export const executionImageIdsSchema = z
  .array(z.uuidv4().lowercase())
  .min(1)
  .max(24)
  .refine((ids) => new Set(ids).size === ids.length, 'Expected unique image IDs');

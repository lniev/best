import { z } from 'zod';
import { cloudAttachmentSchema } from './message.js';
import { resourceCatalogSchema } from './resource-space.js';

export const cloudSpaceStateSchema = z.strictObject({
  catalog: resourceCatalogSchema,
  revision: z.number().int().nonnegative(),
  pages: z.array(
    z.strictObject({
      id: z.uuid(),
      fileId: z.uuid(),
      revision: z.number().int().nonnegative(),
    }),
  ),
});
export type CloudSpaceState = z.infer<typeof cloudSpaceStateSchema>;

export const cloudCatalogWriteSchema = z.strictObject({
  catalog: resourceCatalogSchema,
  revision: z.number().int().nonnegative(),
});
export type CloudCatalogWrite = z.infer<typeof cloudCatalogWriteSchema>;

export const cloudPageWriteSchema = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().nonnegative(),
  attachment: cloudAttachmentSchema,
});
export type CloudPageWrite = z.infer<typeof cloudPageWriteSchema>;

export const cloudPageRefSchema = z.strictObject({
  id: z.uuid(),
  fileId: z.uuid(),
  revision: z.number().int().nonnegative(),
});
export type CloudPageRef = z.infer<typeof cloudPageRefSchema>;

export const cloudFileRefSchema = z.strictObject({
  fileId: z.uuid(),
});
export type CloudFileRef = z.infer<typeof cloudFileRefSchema>;

export const cloudCatalogRevisionSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
});
export type CloudCatalogRevision = z.infer<typeof cloudCatalogRevisionSchema>;

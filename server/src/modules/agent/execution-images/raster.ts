import { createHash } from 'node:crypto';
import sharp from 'sharp';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_ORIGINAL_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_ORIGINAL_BYTES / 3);
const MAX_THUMBNAIL_BYTES = 512 * 1024;
const MAX_DIMENSION = 16384;
const MAX_PIXELS = 24_000_000;
const sharpOptions = { failOn: 'error' as const, limitInputPixels: MAX_PIXELS };

export async function prepareImage(image: {
  mimeType: string;
  data: string;
}): Promise<
  | {
      original: Buffer;
      thumbnail: Buffer;
      mime: string;
      digest: string;
      sizeBytes: number;
    }
  | undefined
> {
  try {
    const { mimeType, data } = image;
    if (!ALLOWED_MIMES.has(mimeType) || typeof data !== 'string')
      return undefined;
    if (data.length === 0 || data.length > MAX_BASE64_LENGTH) return undefined;
    const original = Buffer.from(data, 'base64');
    if (original.length === 0 || original.length > MAX_ORIGINAL_BYTES)
      return undefined;
    if (original.toString('base64') !== data) return undefined;

    const metadata = await sharp(original, sharpOptions).metadata();
    if (mimeType !== `image/${metadata.format}`) return undefined;
    if (metadata.pages !== undefined && metadata.pages > 1) return undefined;
    const { width, height } = metadata;
    if (
      width === undefined ||
      height === undefined ||
      width < 1 ||
      height < 1 ||
      width > MAX_DIMENSION ||
      height > MAX_DIMENSION ||
      width * height > MAX_PIXELS
    )
      return undefined;

    const thumbnail = await sharp(original, sharpOptions)
      .autoOrient()
      .resize({
        width: 480,
        height: 320,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer();
    if (thumbnail.length === 0 || thumbnail.length > MAX_THUMBNAIL_BYTES)
      return undefined;

    return {
      original,
      thumbnail,
      mime: mimeType,
      digest: createHash('sha256').update(original).digest('hex'),
      sizeBytes: original.length + thumbnail.length,
    };
  } catch {
    return undefined;
  }
}

import { check, PluginPackageError } from './files.js';

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

// Keep the file boundary exact. In particular, don't accept arbitrary text,
// embedded files, animation chunks or data appended after the final chunk.
export async function checkImage(bytes: Uint8Array, pixelsLeft: number) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  check(
    bytes.length >= 45 &&
      data.getUint32(0) === 0x89504e47 &&
      data.getUint32(4) === 0x0d0a1a0a,
    'image',
  );
  let pos = 8;
  const compressed: Uint8Array<ArrayBuffer>[] = [];
  let row = 0;
  let pixels = 0;
  let done = false;
  let palette = false;
  let chunks = 0;
  const width = data.getUint32(16);
  const height = data.getUint32(20);
  const depth = bytes[24];
  const color = bytes[25];
  while (pos < bytes.length) {
    check(++chunks <= 256 && bytes.length - pos >= 12 && !done, 'image');
    const size = data.getUint32(pos);
    const end = pos + 8 + size;
    check(
      end + 4 <= bytes.length &&
        crc32(bytes.subarray(pos + 4, end)) === data.getUint32(end),
      'image',
    );
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    if (pos === 8) {
      check(
        type === 'IHDR' &&
          size === 13 &&
          width > 0 &&
          width <= 2048 &&
          height > 0 &&
          height <= 2048 &&
          width * height <= pixelsLeft &&
          !bytes[26] &&
          !bytes[27] &&
          !bytes[28],
        'image',
      );
      pixels = width * height;
      const channels = [1, 0, 3, 1, 2, 0, 4][color];
      check(
        channels &&
          (depth === 8 ||
            ((color === 0 || color === 3) && [1, 2, 4].includes(depth))),
        'image',
      );
      row = 1 + Math.ceil((width * channels * depth) / 8);
    } else if (type === 'IDAT') {
      check(color !== 3 || palette, 'image');
      compressed.push(new Uint8Array(bytes.subarray(pos + 8, end)));
    } else if (type === 'IEND') {
      check(!size && compressed.length, 'image');
      done = true;
    } else {
      check(!compressed.length, 'image');
      if (type === 'PLTE') {
        check(
          !palette &&
            color !== 0 &&
            color !== 4 &&
            size > 0 &&
            size % 3 === 0 &&
            size <= 3 * 2 ** depth,
          'image',
        );
        palette = true;
      } else {
        check(
          (type === 'tRNS' &&
            ((color === 0 && size === 2) ||
              (color === 2 && size === 6) ||
              (color === 3 && palette && size <= 256))) ||
            (type === 'sRGB' && size === 1) ||
            (type === 'gAMA' && size === 4) ||
            (type === 'cHRM' && size === 32) ||
            (type === 'pHYs' && size === 9),
          'image',
        );
      }
    }
    pos = end + 4;
  }
  check(done, 'image');

  // Validate the zlib stream and count scanlines without decoding an image
  // or retaining expanded pixel data. Abort on the first excess byte.
  try {
    const reader = new Blob(compressed)
      .stream()
      .pipeThrough(new DecompressionStream('deflate'))
      .getReader();
    let offset = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        check(offset + part.value.length <= row * height, 'image');
        for (
          let i = (row - (offset % row)) % row;
          i < part.value.length;
          i += row
        )
          check(part.value[i] <= 4, 'image');
        offset += part.value.length;
      }
      check(offset === row * height, 'image');
    } finally {
      await reader.cancel();
    }
  } catch {
    throw new PluginPackageError('image');
  }
  return pixels;
}

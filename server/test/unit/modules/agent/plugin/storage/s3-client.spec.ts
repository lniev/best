import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPluginS3Client } from '../../../../../../src/modules/agent/plugin/storage/s3-client.js';

const config = {
  PLUGIN_S3_ENDPOINT: 'https://storage.example.invalid',
  PLUGIN_S3_REGION: 'us-east-1',
  PLUGIN_S3_BUCKET: 'private-test',
  PLUGIN_S3_ACCESS_KEY_ID: 'synthetic',
  PLUGIN_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
  PLUGIN_S3_FORCE_PATH_STYLE: 'true',
};

beforeEach(() => {
  for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createPluginS3Client', () => {
  it.each([
    ['ENDPOINT', 'http://storage.example.invalid'],
    ['ENDPOINT', 'http://127.0.0.1.evil.invalid'],
    ['ENDPOINT', 'http://127.1'],
    ['ENDPOINT', 'https://trusted.invalid@other.invalid'],
    ['ENDPOINT', 'https://a.invalid/../'],
    ['ENDPOINT', 'https://a.invalid?token=secret'],
    ['ENDPOINT', 'https://a.invalid#fragment'],
    ['ENDPOINT', 'https://a.invalid\\other'],
    ['ENDPOINT', 'https://host.invalid:99999'],
    ['BUCKET', '../other'],
    ['BUCKET', 'bucket--x-s3'],
    ['REGION', 'bad region'],
    ['ACCESS_KEY_ID', ''],
    ['SECRET_ACCESS_KEY', 'a\nb'],
    ['FORCE_PATH_STYLE', 'auto'],
  ])('rejects unsafe %s (case %#)', (key, value) => {
    vi.stubEnv('PLUGIN_S3_' + key, value);
    expect(createPluginS3Client()).toBeUndefined();
  });

  it('restricts loopback HTTP to path-style requests', () => {
    vi.stubEnv('PLUGIN_S3_ENDPOINT', 'http://127.0.0.1:9000');
    vi.stubEnv('PLUGIN_S3_FORCE_PATH_STYLE', 'false');
    expect(createPluginS3Client()).toBeUndefined();
    vi.stubEnv('PLUGIN_S3_FORCE_PATH_STYLE', undefined);
    const storage = createPluginS3Client();
    expect(storage?.client.config.forcePathStyle).toBe(true);
    storage?.client.destroy();
  });

  it('pins credentials, region, endpoint and a single request', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'ambient');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-secret');
    vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://other.invalid');
    vi.stubEnv('AWS_REGION', 'other-region');
    vi.stubEnv('AWS_MAX_ATTEMPTS', '10');
    const storage = createPluginS3Client()!;
    try {
      const options = storage.client.config;
      expect(await options.credentials()).toMatchObject({
        accessKeyId: config.PLUGIN_S3_ACCESS_KEY_ID,
        secretAccessKey: config.PLUGIN_S3_SECRET_ACCESS_KEY,
      });
      expect(await options.region()).toBe(config.PLUGIN_S3_REGION);
      expect((await options.endpoint?.())?.hostname).toBe(
        'storage.example.invalid',
      );
      expect(await options.maxAttempts()).toBe(1);
      expect(options.followRegionRedirects).toBe(false);
    } finally {
      storage.client.destroy();
    }
  });

  it('limits SDK-collected XML even when length is unknown', async () => {
    const storage = createPluginS3Client()!;
    const body = Readable.from([Buffer.alloc(65536), Buffer.alloc(1)]);
    try {
      await expect(
        storage.client.config.streamCollector(body),
      ).rejects.toThrow();
      expect(body.destroyed).toBe(true);
    } finally {
      storage.client.destroy();
    }
  });
});

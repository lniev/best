import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';

// The SDK collects error XML before it returns a service exception. Bound
// that path as well as the streaming GetObject success path.
async function collectResponse(body: unknown) {
  if (!(body instanceof Readable)) throw new Error('Invalid S3 response');
  const buffer = Buffer.alloc(64 * 1024);
  let offset = 0;
  for await (const chunk of body) {
    if (!(chunk instanceof Uint8Array) || offset + chunk.length > buffer.length)
      throw new Error('Invalid S3 response');
    buffer.set(chunk, offset);
    offset += chunk.length;
  }
  return buffer.subarray(0, offset);
}

export function createPluginS3Client() {
  const {
    PLUGIN_S3_ENDPOINT: endpoint,
    PLUGIN_S3_REGION: region,
    PLUGIN_S3_BUCKET: bucket,
    PLUGIN_S3_ACCESS_KEY_ID: accessKeyId,
    PLUGIN_S3_SECRET_ACCESS_KEY: secretAccessKey,
    PLUGIN_S3_FORCE_PATH_STYLE: pathStyle = 'true',
  } = process.env;
  if (
    !endpoint ||
    !/^https?:\/\/[^/\\@?#\s%]+\/?$/.test(endpoint) ||
    !region ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(region) ||
    !bucket ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket.includes('..') ||
    bucket.endsWith('--x-s3') ||
    !accessKeyId ||
    !secretAccessKey ||
    /[\s\p{Cc}]/u.test(accessKeyId + secretAccessKey) ||
    !['true', 'false'].includes(pathStyle)
  )
    return;
  const url = URL.parse(endpoint);
  if (
    !url ||
    (url.protocol !== 'https:' &&
      (!/^http:\/\/127\.0\.0\.1(?::\d+)?\/?$/.test(endpoint) ||
        pathStyle !== 'true'))
  )
    return;

  try {
    const client = new S3Client({
      endpoint: url.origin,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: pathStyle === 'true',
      followRegionRedirects: false,
      maxAttempts: 1,
      // A conditional rejection can leave a half-closed socket in the SDK
      // pool. Isolate the next request instead of replaying a failed write.
      requestHandler: {
        httpAgent: { keepAlive: false },
        httpsAgent: { keepAlive: false },
      },
      streamCollector: collectResponse,
      // Pin every profile-backed option. Never inherit SDK or skill credentials.
      defaultsMode: 'standard',
      retryMode: 'standard',
      authSchemePreference: ['sigv4'],
      userAgentAppId: 'best-plugins',
      useArnRegion: false,
      useDualstackEndpoint: false,
      useFipsEndpoint: false,
      disableClockSkewCorrection: true,
      disableS3ExpressSessionAuth: true,
      sigv4aSigningRegionSet: [region],
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
    return { client, bucket };
  } catch {
    return;
  }
}

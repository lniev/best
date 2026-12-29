import { S3Client } from '@aws-sdk/client-s3';

// Never create a client with an implicit AWS endpoint or credential chain.
export function createSkillS3Client() {
  const {
    SKILL_S3_ENDPOINT: endpoint,
    SKILL_S3_REGION: region,
    SKILL_S3_BUCKET: bucket,
    SKILL_S3_ACCESS_KEY_ID: accessKeyId,
    SKILL_S3_SECRET_ACCESS_KEY: secretAccessKey,
    SKILL_S3_FORCE_PATH_STYLE: pathStyle = 'true',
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
      (url.hostname !== '127.0.0.1' || pathStyle !== 'true'))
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
      // Pin SDK options that otherwise consult shared profiles on the host.
      defaultsMode: 'standard',
      retryMode: 'standard',
      authSchemePreference: ['sigv4'],
      userAgentAppId: 'best-skills',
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

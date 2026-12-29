import { randomUUID } from 'node:crypto';
import { Readable, addAbortSignal } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createSkillS3Client } from './s3-client.js';
import {
  parseManifest,
  prepareFiles,
  sha256,
  storagePrefix,
} from './skill-storage-manifest.js';
import {
  SkillStorageError,
  SkillStorageProvider,
  type SkillStorageFile,
  type SkillStorageManifest,
  type SkillStorageScope,
  type StagedSkill,
} from './skill-storage.provider.js';

type Storage = NonNullable<ReturnType<typeof createSkillS3Client>>;
type Entry = SkillStorageManifest['files'][number];

async function withDeadline<T>(
  milliseconds: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const combined = signal
    ? AbortSignal.any([deadline.signal, signal])
    : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), milliseconds);
  try {
    combined.throwIfAborted();
    const value = await run(combined);
    combined.throwIfAborted();
    return value;
  } catch (error) {
    if (signal?.aborted) throw new SkillStorageError('cancelled');
    if (deadline.signal.aborted) throw new SkillStorageError('timeout');
    if (error instanceof SkillStorageError) throw error;
    if (
      error instanceof NoSuchKey ||
      (error instanceof S3ServiceException &&
        error.$metadata.httpStatusCode === 404)
    )
      throw new SkillStorageError('missing');
    throw new SkillStorageError('unavailable');
  } finally {
    clearTimeout(timer);
  }
}

function location(bucket: string, prefix: string, entry: Entry) {
  return {
    Bucket: bucket,
    Key: prefix + sha256(entry.path),
    VersionId: entry.versionId,
  };
}

async function download(
  { client, bucket }: Storage,
  prefix: string,
  entry: Entry,
  signal: AbortSignal,
) {
  const response = await client.send(
    new GetObjectCommand(location(bucket, prefix, entry)),
    { abortSignal: signal },
  );
  const body = response.Body;
  if (!(body instanceof Readable)) throw new SkillStorageError('unavailable');
  try {
    if (
      response.ContentLength !== undefined &&
      response.ContentLength !== entry.bytes
    )
      throw new SkillStorageError('integrity');
    const bytes = Buffer.alloc(entry.bytes);
    let offset = 0;
    for await (const chunk of addAbortSignal(signal, body)) {
      if (
        !(chunk instanceof Uint8Array) ||
        offset + chunk.length > bytes.length
      )
        throw new SkillStorageError('integrity');
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (offset !== bytes.length || sha256(bytes) !== entry.sha256)
      throw new SkillStorageError('integrity');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } finally {
    body.destroy();
  }
}

// Only keys acknowledged by this attempt qualify. A lost PUT response may
// leave an orphan, but it can never make cleanup target another writer.
async function cleanup(
  { client, bucket }: Storage,
  prefix: string,
  uploaded: Entry[],
) {
  const abortSignal = AbortSignal.timeout(5_000);
  await Promise.allSettled(
    uploaded.map(async (entry) => {
      const remove = () =>
        client.send(new DeleteObjectCommand(location(bucket, prefix, entry)), {
          abortSignal,
        });
      try {
        await remove();
      } catch (error) {
        // A rejected conditional PUT can close the pooled socket just as
        // cleanup reuses it. Retry only this exact delete under the same deadline.
        if (
          !abortSignal.aborted &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'ECONNRESET'
        )
          await remove();
      }
    }),
  );
}

@Injectable()
export class S3SkillStorageProvider
  extends SkillStorageProvider
  implements OnModuleDestroy
{
  readonly #storage = createSkillS3Client();

  onModuleDestroy() {
    this.#storage?.client.destroy();
  }

  async stage(
    scope: SkillStorageScope,
    files: readonly SkillStorageFile[],
    signal?: AbortSignal,
  ): Promise<StagedSkill> {
    const storage = this.#storage;
    if (!storage) throw new SkillStorageError('unconfigured');
    const attempt = randomUUID();
    const prefix = storagePrefix(scope, attempt);
    const pending = prepareFiles(files, attempt);
    const uploaded: Entry[] = [];
    try {
      await withDeadline(30_000, signal, async (abortSignal) => {
        for (const { content, entry } of pending) {
          abortSignal.throwIfAborted();
          const { VersionId } = await storage.client.send(
            new PutObjectCommand({
              Bucket: storage.bucket,
              Key: prefix + sha256(entry.path),
              Body: Buffer.from(content),
              IfNoneMatch: '*',
              ContentType: 'text/plain; charset=utf-8',
            }),
            { abortSignal },
          );
          const saved = Object.freeze(
            VersionId === undefined
              ? entry
              : { ...entry, versionId: VersionId },
          );
          uploaded.push(saved);
          await download(storage, prefix, saved, abortSignal);
        }
      });
      const manifest = parseManifest({
        schemaVersion: 1,
        attempt,
        files: uploaded,
      });
      manifest.files.forEach(Object.freeze);
      Object.freeze(manifest.files);
      let pendingCommit = true;
      return {
        manifest: Object.freeze(manifest),
        commit() {
          pendingCommit = false;
        },
        async discard() {
          if (!pendingCommit) return;
          pendingCommit = false;
          await cleanup(storage, prefix, uploaded);
        },
      };
    } catch (error) {
      await cleanup(storage, prefix, uploaded);
      throw error;
    }
  }

  async read(
    scope: SkillStorageScope,
    manifest: unknown,
    path: string,
    signal?: AbortSignal,
  ) {
    const storage = this.#storage;
    if (!storage) throw new SkillStorageError('unconfigured');
    return withDeadline(5_000, signal, async (abortSignal) => {
      const { files, attempt } = parseManifest(manifest);
      const entry = files.find((file) => file.path === path);
      if (!entry) throw new SkillStorageError('invalid');
      return download(
        storage,
        storagePrefix(scope, attempt),
        entry,
        abortSignal,
      );
    });
  }
}

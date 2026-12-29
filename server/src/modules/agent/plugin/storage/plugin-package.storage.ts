import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import {
  PLUGIN_UPLOAD_JSON_BYTES,
  pluginParamsSchema,
  pluginReceiptSchema,
} from '@best/contracts';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { z } from 'zod';
import { createPluginS3Client } from './s3-client.js';

const scopeSchema = pluginParamsSchema.extend({
  userId: pluginReceiptSchema.shape.userId,
  revisionId: pluginParamsSchema.shape.installationId,
});
const versionId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[\x21-\x7e]+$/);
const versionSchema = z.object({ objectVersion: versionId.nullable() });
const evidenceSchema = versionSchema.extend({
  bytes: z.int().positive().max(PLUGIN_UPLOAD_JSON_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type PluginPackageScope = Readonly<z.infer<typeof scopeSchema>>;
export type PluginObjectVersion = Readonly<z.infer<typeof versionSchema>>;
export type PluginObjectEvidence = Readonly<z.infer<typeof evidenceSchema>>;
export type PluginStorageFailure =
  | 'not-written'
  | 'conflict'
  | 'uncertain'
  | 'unavailable'
  | 'missing'
  | 'corrupt'
  | 'cancelled';

export class PluginStorageError extends Error {
  constructor(readonly code: PluginStorageFailure) {
    super('Plugin storage: ' + code);
  }
}

function keyFor(scope: PluginPackageScope) {
  const { userId, installationId, revisionId } = scopeSchema.parse(scope);
  const owner = createHash('sha256')
    .update(JSON.stringify([userId, installationId]))
    .digest('hex');
  return `plugins/v1/${owner}/${revisionId}`;
}

function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function missingObject(error: unknown) {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404 &&
    (error.name === 'NoSuchKey' || error.name === 'NoSuchVersion')
  );
}

function writeFailure(error: unknown): PluginStorageFailure {
  if (error instanceof S3ServiceException) {
    const status = error.$metadata.httpStatusCode;
    if (status === 412) return 'conflict';
    if (
      status &&
      [400, 401, 403, 404, 405, 409, 411, 413, 415, 422].includes(status)
    )
      return 'not-written';
  }
  return 'uncertain';
}

@Injectable()
export class PluginPackageStorage implements OnModuleDestroy {
  readonly #storage = createPluginS3Client();

  onModuleDestroy() {
    this.#storage?.client.destroy();
  }

  async put(
    scope: PluginPackageScope,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<PluginObjectVersion> {
    const storage = this.#storage;
    if (
      !storage ||
      !(bytes instanceof Uint8Array) ||
      !bytes.length ||
      bytes.length > PLUGIN_UPLOAD_JSON_BYTES
    )
      throw new PluginStorageError('not-written');

    let sent = false;
    try {
      const command = new PutObjectCommand({
        Bucket: storage.bucket,
        Key: keyFor(scope),
        Body: Buffer.from(bytes),
        IfNoneMatch: '*',
        ContentType: 'application/octet-stream',
        CacheControl: 'private, no-store',
      });
      const abortSignal = deadline(signal);
      abortSignal.throwIfAborted();
      sent = true;
      const response = await storage.client.send(command, { abortSignal });
      // Return a definite acknowledgement even if the caller just cancelled.
      // The caller needs the exact version to compensate a failed commit.
      if (response.$metadata.httpStatusCode !== 200 || !response.ETag)
        throw new PluginStorageError('uncertain');
      return {
        objectVersion:
          response.VersionId === undefined
            ? null
            : versionId.parse(response.VersionId),
      };
    } catch (error) {
      throw new PluginStorageError(sent ? writeFailure(error) : 'not-written');
    }
  }

  async read(
    scope: PluginPackageScope,
    expected: PluginObjectEvidence,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const storage = this.#storage;
    if (!storage) throw new PluginStorageError('unavailable');
    const abortSignal = deadline(signal);
    try {
      const { objectVersion, bytes, sha256 } = evidenceSchema.parse(expected);
      const command = new GetObjectCommand({
        Bucket: storage.bucket,
        Key: keyFor(scope),
        // Explicitly select the null version even for originally unversioned
        // objects. Never fall through to the newest version after a transition.
        VersionId: objectVersion ?? 'null',
      });
      abortSignal.throwIfAborted();
      const response = await storage.client.send(command, { abortSignal });
      const body = response.Body;
      if (!(body instanceof Readable)) throw new PluginStorageError('corrupt');
      try {
        if (
          response.$metadata.httpStatusCode !== 200 ||
          response.DeleteMarker ||
          response.ContentRange !== undefined ||
          (response.VersionId ?? null) !== objectVersion ||
          (response.ContentLength !== undefined &&
            response.ContentLength !== bytes)
        )
          throw new PluginStorageError('corrupt');

        const data = Buffer.alloc(bytes);
        let offset = 0;
        for await (const chunk of addAbortSignal(abortSignal, body)) {
          if (!(chunk instanceof Uint8Array) || offset + chunk.length > bytes)
            throw new PluginStorageError('corrupt');
          data.set(chunk, offset);
          offset += chunk.length;
        }
        abortSignal.throwIfAborted();
        if (
          offset !== bytes ||
          createHash('sha256').update(data).digest('hex') !== sha256
        )
          throw new PluginStorageError('corrupt');
        return data;
      } finally {
        body.destroy();
      }
    } catch (error) {
      if (signal?.aborted) throw new PluginStorageError('cancelled');
      if (missingObject(error)) throw new PluginStorageError('missing');
      if (error instanceof z.ZodError || error instanceof PluginStorageError)
        throw new PluginStorageError('corrupt');
      throw new PluginStorageError('unavailable');
    }
  }

  async remove(
    scope: PluginPackageScope,
    version: PluginObjectVersion,
    signal?: AbortSignal,
  ): Promise<void> {
    const storage = this.#storage;
    if (!storage) throw new PluginStorageError('unavailable');
    const abortSignal = deadline(signal);
    try {
      // An unqualified DELETE could create a marker, obscuring other versions.
      const VersionId = versionSchema.parse(version).objectVersion ?? 'null';
      const command = new DeleteObjectCommand({
        Bucket: storage.bucket,
        Key: keyFor(scope),
        VersionId,
      });
      abortSignal.throwIfAborted();
      const response = await storage.client.send(command, { abortSignal });
      if (
        response.$metadata.httpStatusCode !== 204 ||
        response.DeleteMarker ||
        (response.VersionId !== undefined && response.VersionId !== VersionId)
      )
        throw new PluginStorageError('unavailable');
    } catch (error) {
      if (missingObject(error)) return;
      throw new PluginStorageError(
        signal?.aborted ? 'cancelled' : 'unavailable',
      );
    }
  }
}

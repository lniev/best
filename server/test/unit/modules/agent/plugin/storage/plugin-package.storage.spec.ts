import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { PLUGIN_UPLOAD_JSON_BYTES } from '@best/contracts';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PluginPackageStorage,
  PluginStorageError,
} from '../../../../../../src/modules/agent/plugin/storage/plugin-package.storage.js';

const scope = {
  userId: 7,
  installationId: randomUUID(),
  revisionId: randomUUID(),
};
const data = Buffer.from('synthetic package');
const proof = {
  bytes: data.length,
  sha256: createHash('sha256').update(data).digest('hex'),
  objectVersion: 'opaque+/=',
};
const ok = {
  ETag: '"test"',
  $metadata: { httpStatusCode: 200 },
  VersionId: proof.objectVersion,
};
const removed = {
  $metadata: { httpStatusCode: 204 },
  VersionId: proof.objectVersion,
};
const send = vi.fn();
const config = {
  PLUGIN_S3_ENDPOINT: 'https://storage.example.invalid',
  PLUGIN_S3_REGION: 'us-east-1',
  PLUGIN_S3_BUCKET: 'private-test',
  PLUGIN_S3_ACCESS_KEY_ID: 'synthetic',
  PLUGIN_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
  PLUGIN_S3_FORCE_PATH_STYLE: 'true',
};

function failure(status: number, name: string) {
  return new S3ServiceException({
    name,
    $metadata: { httpStatusCode: status },
    $fault: 'client',
    message: 'private body and key',
  });
}

let storage: PluginPackageStorage;
beforeEach(() => {
  for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(send);
  storage = new PluginPackageStorage();
});
afterEach(() => {
  storage.onModuleDestroy();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  send.mockReset();
});

describe('PluginPackageStorage', () => {
  it('boots without plugin credentials even with ambient and skill credentials', async () => {
    vi.stubEnv('PLUGIN_S3_ACCESS_KEY_ID', undefined);
    vi.stubEnv('SKILL_S3_ACCESS_KEY_ID', 'skill');
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'ambient');
    const module = await Test.createTestingModule({
      providers: [PluginPackageStorage],
    }).compile();
    try {
      const disabled = module.get(PluginPackageStorage);
      await expect(disabled.put(scope, data)).rejects.toMatchObject({
        code: 'not-written',
      });
      await expect(disabled.read(scope, proof)).rejects.toMatchObject({
        code: 'unavailable',
      });
      await expect(disabled.remove(scope, proof)).rejects.toMatchObject({
        code: 'unavailable',
      });
      expect(send).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it('rejects invalid scopes, versions and sizes before any request', async () => {
    for (const invalid of [
      { ...scope, userId: 0 },
      { ...scope, userId: 2147483648 },
      { ...scope, installationId: '../other' },
      { ...scope, revisionId: 'other' },
    ]) {
      await expect(storage.put(invalid, data)).rejects.toMatchObject({
        code: 'not-written',
      });
      await expect(storage.read(invalid, proof)).rejects.toMatchObject({
        code: 'corrupt',
      });
      await expect(storage.remove(invalid, proof)).rejects.toMatchObject({
        code: 'unavailable',
      });
    }
    for (const objectVersion of ['', 'v\n1', 'a'.repeat(1025), undefined]) {
      const invalid = { ...proof, objectVersion: objectVersion! };
      await expect(storage.remove(scope, invalid)).rejects.toMatchObject({
        code: 'unavailable',
      });
      await expect(storage.read(scope, invalid)).rejects.toMatchObject({
        code: 'corrupt',
      });
    }
    for (const bytes of [0, PLUGIN_UPLOAD_JSON_BYTES + 1]) {
      await expect(
        storage.put(scope, Buffer.alloc(bytes)),
      ).rejects.toMatchObject({ code: 'not-written' });
      await expect(
        storage.read(scope, { ...proof, bytes }),
      ).rejects.toMatchObject({ code: 'corrupt' });
    }
    await expect(
      storage.read(scope, { ...proof, sha256: 'wrong' }),
    ).rejects.toMatchObject({ code: 'corrupt' });
    expect(send).not.toHaveBeenCalled();
  });

  it('uses one conditional private object per owner, installation and revision', async () => {
    const owner = createHash('sha256')
      .update(JSON.stringify([scope.userId, scope.installationId]))
      .digest('hex');
    const key = 'plugins/v1/' + owner + '/' + scope.revisionId;
    send.mockResolvedValue(ok);
    const body = Buffer.from(data);
    const attempt = storage.put(scope, body);
    body.fill(0);
    await expect(attempt).resolves.toEqual({
      objectVersion: proof.objectVersion,
    });
    expect(send.mock.calls[0][0]).toBeInstanceOf(PutObjectCommand);
    expect(send.mock.calls[0][0].input).toEqual({
      Bucket: config.PLUGIN_S3_BUCKET,
      Key: key,
      Body: data,
      IfNoneMatch: '*',
      ContentType: 'application/octet-stream',
      CacheControl: 'private, no-store',
    });
    await storage.put({ ...scope, userId: 8 }, data);
    await storage.put({ ...scope, installationId: randomUUID() }, data);
    await storage.put({ ...scope, revisionId: randomUUID() }, data);
    expect(new Set(send.mock.calls.map(([cmd]) => cmd.input.Key)).size).toBe(4);
  });

  it.each([undefined, 'null', proof.objectVersion])(
    'uses the exact version for %s, including the null version',
    async (version) => {
      send
        .mockResolvedValueOnce({ ...ok, VersionId: version })
        .mockResolvedValueOnce({
          ...ok,
          VersionId: version,
          Body: Readable.from([data.subarray(0, 2), data.subarray(2)]),
        })
        .mockResolvedValueOnce({ ...removed, VersionId: version });
      const result = await storage.put(scope, data);
      expect(result).toEqual({ objectVersion: version ?? null });
      await expect(
        storage.read(scope, { ...proof, ...result }),
      ).resolves.toEqual(data);
      await storage.remove(scope, result);
      expect(send.mock.calls.map(([cmd]) => cmd.constructor)).toEqual([
        PutObjectCommand,
        GetObjectCommand,
        DeleteObjectCommand,
      ]);
      for (const [cmd] of send.mock.calls.slice(1))
        expect(cmd.input).toEqual({
          Key: send.mock.calls[0][0].input.Key,
          Bucket: config.PLUGIN_S3_BUCKET,
          VersionId: version ?? 'null',
        });
    },
  );

  it.each([
    [403, 'not-written'],
    [409, 'not-written'],
    [412, 'conflict'],
    [408, 'uncertain'],
    [500, 'uncertain'],
  ] as const)(
    'reports HTTP %i as %s without automatic retry or cleanup',
    async (status, code) => {
      send.mockRejectedValueOnce(failure(status, 'S3 rejection'));
      const error = await storage
        .put(scope, data)
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(PluginStorageError);
      expect(error).toMatchObject({ code });
      expect(String(error) + JSON.stringify(error)).not.toContain('private');
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it('quarantines lost responses and unusable version acknowledgements', async () => {
    send
      .mockRejectedValueOnce(new Error('private data'))
      .mockResolvedValueOnce({ ...ok, VersionId: '' })
      .mockResolvedValueOnce({ ...ok, VersionId: 'v\n1' })
      .mockResolvedValueOnce({ ...ok, ETag: undefined })
      .mockResolvedValueOnce({ ...ok, $metadata: { httpStatusCode: 202 } });
    for (let n = 0; n < 5; n++)
      await expect(
        storage.put({ ...scope, revisionId: randomUUID() }, data),
      ).rejects.toMatchObject({ code: 'uncertain' });
    expect(send).toHaveBeenCalledTimes(5);
    expect(
      send.mock.calls.every(([cmd]) => cmd instanceof PutObjectCommand),
    ).toBe(true);
  });

  it('distinguishes cancellation before send, during PUT and after acknowledgement', async () => {
    const aborted = AbortSignal.abort();
    await expect(storage.put(scope, data, aborted)).rejects.toMatchObject({
      code: 'not-written',
    });
    await expect(storage.read(scope, proof, aborted)).rejects.toMatchObject({
      code: 'cancelled',
    });
    await expect(storage.remove(scope, proof, aborted)).rejects.toMatchObject({
      code: 'cancelled',
    });
    expect(send).not.toHaveBeenCalled();
    const pending = new AbortController();
    send.mockImplementationOnce((_cmd, { abortSignal }) => {
      pending.abort();
      abortSignal.throwIfAborted();
    });
    await expect(
      storage.put(scope, data, pending.signal),
    ).rejects.toMatchObject({ code: 'uncertain' });
    const late = new AbortController();
    send.mockImplementationOnce(() => {
      late.abort();
      return ok;
    });
    await expect(storage.put(scope, data, late.signal)).resolves.toEqual({
      objectVersion: proof.objectVersion,
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('takes a snapshot of the expected evidence before awaiting the SDK', async () => {
    const expected = { ...proof };
    send.mockResolvedValueOnce({ ...ok, Body: Readable.from(data) });
    const pending = storage.read(scope, expected);
    expected.bytes = 0;
    expected.sha256 = '';
    expected.objectVersion = 'changed';
    await expect(pending).resolves.toEqual(data);
  });

  it('destroys wrong-version, oversized, partial and corrupt streams', async () => {
    for (const reply of [
      { VersionId: 'other' },
      { VersionId: undefined },
      { DeleteMarker: true },
      { ContentLength: data.length + 1 },
      { ContentRange: 'bytes 0-1/10' },
      { Body: Readable.from([data, Buffer.from('x')]) },
      { Body: Readable.from(data.subarray(1)) },
      { Body: Readable.from(Buffer.alloc(data.length)) },
      { Body: Readable.from(['string']) },
    ]) {
      const Body = reply.Body ?? Readable.from(data);
      send.mockResolvedValueOnce({ ...ok, ...reply, Body });
      await expect(storage.read(scope, proof)).rejects.toMatchObject({
        code: 'corrupt',
      });
      expect(Body.destroyed).toBe(true);
    }
  });

  it('cancels after GET headers, closes the stream and bounds a stalled read', async () => {
    for (const deadline of [false, true]) {
      const body = new PassThrough();
      send.mockResolvedValueOnce({ ...ok, Body: body });
      const controller = new AbortController();
      const timer = new AbortController();
      const spy = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timer.signal);
      const read = storage.read(scope, proof, controller.signal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(spy).toHaveBeenCalledWith(10_000);
      (deadline ? timer : controller).abort();
      await expect(read).rejects.toMatchObject({
        code: deadline ? 'unavailable' : 'cancelled',
      });
      expect(body.destroyed).toBe(true);
      spy.mockRestore();
    }
  });

  it('accepts only explicit missing-object errors as idempotent removal', async () => {
    for (const name of [
      'NoSuchKey',
      'NoSuchVersion',
      'NoSuchBucket',
      'NotFound',
    ]) {
      send.mockRejectedValue(failure(404, name));
      const missing = name === 'NoSuchKey' || name === 'NoSuchVersion';
      await expect(storage.read(scope, proof)).rejects.toMatchObject({
        code: missing ? 'missing' : 'unavailable',
      });
      if (missing)
        await expect(storage.remove(scope, proof)).resolves.toBeUndefined();
      else
        await expect(storage.remove(scope, proof)).rejects.toMatchObject({
          code: 'unavailable',
        });
    }
  });

  it('retains failed cleanup for explicit retry with identical scope and version', async () => {
    send
      .mockRejectedValueOnce(failure(403, 'AccessDenied'))
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce({ ...removed, VersionId: 'other' })
      .mockResolvedValueOnce({ ...removed, DeleteMarker: true })
      .mockResolvedValueOnce(removed);
    for (let n = 0; n < 4; n++)
      await expect(storage.remove(scope, proof)).rejects.toMatchObject({
        code: 'unavailable',
      });
    await storage.remove(scope, proof);
    expect(send).toHaveBeenCalledTimes(5);
    for (const [cmd] of send.mock.calls) {
      expect(cmd).toBeInstanceOf(DeleteObjectCommand);
      expect(cmd.input).toEqual(send.mock.calls[0][0].input);
    }
  });
});

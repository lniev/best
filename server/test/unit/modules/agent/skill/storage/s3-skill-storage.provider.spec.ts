import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SkillStorageError,
  SkillStorageProvider,
} from '../../../../../../src/modules/agent/skill/storage/skill-storage.provider.js';
import { S3SkillStorageProvider } from '../../../../../../src/modules/agent/skill/storage/s3-skill-storage.provider.js';

const scope = { userId: 7, skillId: randomUUID(), version: 3 };
const main = { path: 'SKILL.md', content: '中文' };
const reference = { path: 'references/a.md', content: '注解' };
const entry = {
  path: main.path,
  bytes: Buffer.byteLength(main.content),
  sha256: createHash('sha256').update(main.content).digest('hex'),
};
const manifest = { schemaVersion: 1, attempt: randomUUID(), files: [entry] };
const send = vi.fn();
const config = {
  SKILL_S3_ENDPOINT: 'https://storage.example.invalid',
  SKILL_S3_ACCESS_KEY_ID: 'synthetic',
  SKILL_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
  SKILL_S3_REGION: 'us-east-1',
  SKILL_S3_BUCKET: 'private-test',
  SKILL_S3_FORCE_PATH_STYLE: 'true',
};

beforeEach(() => {
  for (const [key, value] of Object.entries(config)) vi.stubEnv(key, value);
  vi.spyOn(S3Client.prototype, 'send').mockImplementation(send);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  send.mockReset();
});

describe('S3SkillStorageProvider', () => {
  it('boots without credentials and refuses ambient AWS credentials', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'ambient');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-secret');
    vi.stubEnv('SKILL_S3_ACCESS_KEY_ID', undefined);
    const module = await Test.createTestingModule({
      providers: [
        { provide: SkillStorageProvider, useClass: S3SkillStorageProvider },
      ],
    }).compile();
    try {
      const storage = module.get(SkillStorageProvider);
      await expect(storage.stage(scope, [main])).rejects.toMatchObject({
        code: 'unconfigured',
      });
      await expect(
        storage.read(scope, manifest, main.path),
      ).rejects.toMatchObject({ code: 'unconfigured' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  });

  it.each([
    '',
    'http://storage.example.invalid',
    'http://127.0.0.1.evil.invalid',
    'https://trusted.invalid@other.invalid',
    'https://a.invalid/../',
    'https://a.invalid?token=secret',
    'https://a.invalid#fragment',
  ])('rejects unsafe or empty endpoint %s', async (endpoint) => {
    vi.stubEnv('SKILL_S3_ENDPOINT', endpoint);
    await expect(
      new S3SkillStorageProvider().stage(scope, [main]),
    ).rejects.toMatchObject({ code: 'unconfigured' });
    expect(send).not.toHaveBeenCalled();
  });

  it('checks the entire input before any write, including UTF-8 budgets', async () => {
    const storage = new S3SkillStorageProvider();
    for (const files of [
      [],
      [reference],
      [main, main],
      [main, { path: 'references/../b.md', content: 'x' }],
      [main, { ...reference, content: '文'.repeat(2001) }],
      [main, { path: 'best.json', content: 'x'.repeat(4097) }],
      [main, { ...reference, content: '\0' }],
      [{ ...main, content: '\ud800' }],
      [{ ...main, content: '文'.repeat(65536) }, reference],
    ])
      await expect(storage.stage(scope, files)).rejects.toMatchObject({
        code: 'invalid',
      });
    await expect(
      storage.stage({ ...scope, skillId: '../other' }, [main]),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects malformed pointers and undeclared paths before sending GET', async () => {
    const storage = new S3SkillStorageProvider();
    for (const input of [
      null,
      { ...manifest, bucket: 'injected' },
      { ...manifest, attempt: '../other' },
      { ...manifest, files: [entry, entry] },
      { ...manifest, files: [{ ...entry, bytes: 1e9 }] },
      { ...manifest, files: [{ ...entry, versionId: 'a\nb' }] },
    ])
      await expect(storage.read(scope, input, main.path)).rejects.toMatchObject(
        { code: 'integrity' },
      );
    await expect(
      storage.read(scope, manifest, reference.path),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(send).not.toHaveBeenCalled();
  });

  it('snapshots inputs, verifies each PUT and seals the committed attempt', async () => {
    const files = [{ ...main }, { ...reference }];
    send
      .mockResolvedValueOnce({ VersionId: 'v1' })
      .mockResolvedValueOnce({ Body: Readable.from(Buffer.from(main.content)) })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Body: Readable.from(Buffer.from(reference.content)),
      });
    const pending = new S3SkillStorageProvider().stage(scope, files);
    files[1].content = 'changed';
    const stage = await pending;
    expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
      PutObjectCommand,
      GetObjectCommand,
      PutObjectCommand,
      GetObjectCommand,
    ]);
    expect(send.mock.calls[0][0].input).toMatchObject({
      IfNoneMatch: '*',
      Bucket: config.SKILL_S3_BUCKET,
    });
    expect(send.mock.calls[1][0].input).toMatchObject({
      VersionId: 'v1',
      Key: send.mock.calls[0][0].input.Key,
    });
    expect(stage.manifest.files[0]).toEqual({ ...entry, versionId: 'v1' });
    expect(Object.isFrozen(stage.manifest.files[0])).toBe(true);
    expect(Object.isFrozen(stage.manifest.files)).toBe(true);
    expect(Object.isFrozen(stage.manifest)).toBe(true);
    expect(JSON.stringify(stage.manifest)).not.toContain(
      config.SKILL_S3_SECRET_ACCESS_KEY,
    );
    stage.commit();
    await stage.discard();
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('cleans only confirmed writes, retries a reset once and redacts both errors', async () => {
    const fault = new Error('private file, secret endpoint and key');
    send
      .mockResolvedValueOnce({ VersionId: 'v1' })
      .mockResolvedValueOnce({ Body: Readable.from(Buffer.from(main.content)) })
      .mockRejectedValueOnce(fault)
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNRESET' }))
      .mockRejectedValueOnce(fault);
    const error = await new S3SkillStorageProvider()
      .stage(scope, [main, reference])
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillStorageError);
    expect(error).toMatchObject({ code: 'unavailable' });
    expect(String(error)).not.toContain(fault.message);
    expect(error).not.toHaveProperty('cause');
    expect(send).toHaveBeenCalledTimes(5);
    for (const [command, { abortSignal }] of send.mock.calls.slice(3)) {
      expect(command).toBeInstanceOf(DeleteObjectCommand);
      expect(command.input).toEqual(send.mock.calls[1][0].input);
      expect(abortSignal).toBe(send.mock.calls[3][1].abortSignal);
    }
  });

  it('rejects corrupt readback and discards the acknowledged object', async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({
      Body: Readable.from(Buffer.alloc(entry.bytes)),
    });
    await expect(
      new S3SkillStorageProvider().stage(scope, [main]),
    ).rejects.toMatchObject({ code: 'integrity' });
    expect(send.mock.calls[2][0]).toBeInstanceOf(DeleteObjectCommand);
  });

  it('cancels before sending and uses a separate deadline for rollback', async () => {
    const storage = new S3SkillStorageProvider();
    await expect(
      storage.stage(scope, [main], AbortSignal.abort('private reason')),
    ).rejects.toMatchObject({
      code: 'cancelled',
    });
    expect(send).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const body = new PassThrough();
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({ Body: body });
    const pending = expect(storage.stage(scope, [main])).rejects.toMatchObject({
      code: 'timeout',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await pending;
    expect(body.destroyed).toBe(true);
    expect(send.mock.calls[0][1].abortSignal.aborted).toBe(true);
    expect(send.mock.calls[2][0]).toBeInstanceOf(DeleteObjectCommand);
    expect(send.mock.calls[2][1].abortSignal.aborted).toBe(false);
  });

  it('bounds streamed GET even with absent or inconsistent Content-Length', async () => {
    for (const response of [
      { ContentLength: entry.bytes + 1, Body: new PassThrough() },
      { Body: Readable.from([Buffer.alloc(3), Buffer.alloc(4)]) },
      { Body: Readable.from(Buffer.alloc(5)) },
    ]) {
      send.mockResolvedValueOnce(response);
      await expect(
        new S3SkillStorageProvider().read(scope, manifest, main.path),
      ).rejects.toMatchObject({ code: 'integrity' });
      expect(response.Body.destroyed).toBe(true);
    }
  });

  it('ends a stalled stream at the read deadline and honors caller cancellation', async () => {
    vi.useFakeTimers();
    const storage = new S3SkillStorageProvider();
    for (const code of ['timeout', 'cancelled']) {
      const controller = new AbortController();
      const Body = new PassThrough();
      send.mockResolvedValueOnce({ Body });
      const pending = expect(
        storage.read(scope, manifest, main.path, controller.signal),
      ).rejects.toMatchObject({ code });
      await vi.advanceTimersByTimeAsync(0);
      if (code === 'cancelled') controller.abort(new Error('secret reason'));
      else await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(Body.destroyed).toBe(true);
    }
  });
});

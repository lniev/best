import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type { AuthLogin } from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import { ExecutionImageService } from '../../../../../src/modules/agent/execution-images/execution-image.service.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';

const identity = { userId: 7, conversationId: 'c1', assistantId: 'm1' };
const signal = new AbortController().signal;
const login: AuthLogin = {
  userId: 7,
  sessionId: '00000000-0000-4000-8000-000000000001',
};
const png = async () =>
  sharp({
    create: {
      width: 1200,
      height: 900,
      channels: 3,
      background: { r: 10, g: 120, b: 200 },
    },
  })
    .png()
    .toBuffer();

function makeTx(over: { existing?: { id: string }[]; usage?: unknown[] } = {}) {
  const tx = {
    $queryRaw: vi.fn(),
    executionImage: {
      create: vi
        .fn<
          (args: {
            data: {
              mime: string;
              original: Uint8Array;
              thumbnail: Uint8Array;
              sizeBytes: number;
            };
          }) => Promise<{ id: string }>
        >()
        .mockResolvedValue({ id: 'img-1' }),
    },
  };
  tx.$queryRaw
    .mockResolvedValueOnce([{ locked: 1 }])
    .mockResolvedValueOnce([{ id: 7 }])
    .mockResolvedValueOnce([{ conversationId: 'c1', messageId: 'm1' }])
    .mockResolvedValueOnce(over.existing ?? [])
    .mockResolvedValueOnce(
      over.usage ?? [{ count: 0, messageBytes: 0n, userBytes: 0n }],
    );
  return tx;
}

type ResolvedImage =
  'capture' | { kind: 'image'; name: string; data: string } | undefined;

function makeService(
  tx: ReturnType<typeof makeTx>,
  resolved: ResolvedImage = 'capture',
) {
  const db = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) =>
      fn(tx),
    ),
    executionImage: { findFirst: vi.fn() },
  };
  const conversations = {
    resolveExecutionImage: vi
      .fn<ConversationService['resolveExecutionImage']>()
      .mockResolvedValue(resolved),
  };
  const service = new ExecutionImageService(
    db as unknown as PrismaService,
    conversations as unknown as ConversationService,
  );
  return { service, db, conversations };
}

const image = async (mimeType = 'image/png') => ({
  mimeType,
  data: (await png()).toString('base64'),
});

describe('ExecutionImageService', () => {
  it('stores exact original bytes and a bounded WebP thumbnail, rejecting bad input', async () => {
    const original = await png();
    const tx = makeTx();
    const id = await makeService(tx).service.save(
      identity,
      { mimeType: 'image/png', data: original.toString('base64') },
      signal,
    );
    expect(id).toBe('img-1');
    const { data } = tx.executionImage.create.mock.calls[0]![0];
    expect(Buffer.from(data.original).equals(original)).toBe(true);
    expect(data.mime).toBe('image/png');
    expect(data.sizeBytes).toBe(data.original.length + data.thumbnail.length);
    const thumb = Buffer.from(data.thumbnail);
    expect(thumb.toString('ascii', 8, 12)).toBe('WEBP');
    const meta = await sharp(thumb).metadata();
    expect(meta.width! <= 480 && meta.height! <= 320).toBe(true);

    const { service: svc, db: forgedDb } = makeService(makeTx());
    const body = original.toString('base64');
    expect(
      await svc.save(identity, { mimeType: 'image/gif', data: body }, signal),
    ).toBeUndefined();
    expect(
      await svc.save(identity, { mimeType: 'image/jpeg', data: body }, signal),
    ).toBeUndefined();
    expect(
      await svc.save(
        identity,
        { mimeType: 'image/png', data: 'not-a-png' },
        signal,
      ),
    ).toBeUndefined();
    expect(forgedDb.$transaction).not.toHaveBeenCalled();
  });

  it('returns existing id for duplicates and skips insert when over limits', async () => {
    const dup = makeTx({ existing: [{ id: 'existing' }] });
    expect(
      await makeService(dup).service.save(identity, await image(), signal),
    ).toBe('existing');
    expect(dup.executionImage.create).not.toHaveBeenCalled();

    const limits = [
      { count: 24, messageBytes: 0n, userBytes: 0n },
      { count: 1, messageBytes: 48n * 1024n * 1024n, userBytes: 0n },
      { count: 0, messageBytes: 0n, userBytes: 1024n * 1024n * 1024n },
    ];
    for (const usage of limits) {
      const tx = makeTx({ usage: [usage] });
      expect(
        await makeService(tx).service.save(identity, await image(), signal),
      ).toBeUndefined();
      expect(tx.executionImage.create).not.toHaveBeenCalled();
    }
  });

  it('swallows database failures without throwing', async () => {
    const tx = makeTx();
    tx.executionImage.create.mockRejectedValue(new Error('db down'));
    expect(
      await makeService(tx).service.save(identity, await image(), signal),
    ).toBeUndefined();

    const db = {
      $transaction: vi.fn(async () => {
        throw new Error('tx fail');
      }),
    };
    const svc = new ExecutionImageService(
      db as unknown as PrismaService,
      {} as ConversationService,
    );
    expect(await svc.save(identity, await image(), signal)).toBeUndefined();
  });

  it('rejects unauthorized get before querying and selects only the requested variant', async () => {
    const original = await png();
    const tx = makeTx();
    const denied = makeService(tx);
    denied.conversations.resolveExecutionImage.mockResolvedValueOnce(undefined);
    await expect(
      denied.service.get(login, 'm1', 'img-1', 'original'),
    ).rejects.toThrow();
    expect(denied.db.executionImage.findFirst).not.toHaveBeenCalled();

    const allowed = makeService(tx, 'capture');
    const row = Buffer.from(original);
    const thumb = Buffer.from('thumb-bytes');
    allowed.db.executionImage.findFirst
      .mockResolvedValueOnce({ original: row, mime: 'image/png' })
      .mockResolvedValueOnce({ thumbnail: thumb });
    const orig = await allowed.service.get(login, 'm1', 'img-1', 'original');
    expect(orig.dataUrl).toBe(
      `data:image/png;base64,${row.toString('base64')}`,
    );
    expect(allowed.conversations.resolveExecutionImage).toHaveBeenCalledWith(
      login,
      'm1',
      'img-1',
    );
    const call = allowed.db.executionImage.findFirst.mock.calls[0]![0];
    expect(call.select).toEqual({ original: true, mime: true });
    expect(call.where).toEqual({
      id: 'img-1',
      messageId: 'm1',
      userId: 7,
      conversation: { deletedAt: null },
    });
    const thumbRes = await allowed.service.get(
      login,
      'm1',
      'img-1',
      'thumbnail',
    );
    expect(thumbRes.dataUrl).toBe(
      `data:image/webp;base64,${thumb.toString('base64')}`,
    );
    expect(
      allowed.db.executionImage.findFirst.mock.calls[1]![0].select,
    ).toEqual({ thumbnail: true });
  });

  it('serves source image attachments without touching the database', async () => {
    const data = `data:image/png;base64,${(await png()).toString('base64')}`;
    const tx = makeTx();
    const { service, db, conversations } = makeService(tx, {
      kind: 'image',
      name: 'a.png',
      data,
    });
    const orig = await service.get(login, 'm1', 'img-1', 'original');
    expect(orig.dataUrl).toBe(data);
    const thumbRes = await service.get(login, 'm1', 'img-1', 'thumbnail');
    expect(thumbRes.dataUrl.startsWith('data:image/webp;base64,')).toBe(true);
    const meta = await sharp(
      Buffer.from(thumbRes.dataUrl.split(',')[1]!, 'base64'),
    ).metadata();
    expect(meta.width! <= 480 && meta.height! <= 320).toBe(true);
    expect(db.executionImage.findFirst).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.executionImage.create).not.toHaveBeenCalled();
    expect(conversations.resolveExecutionImage).toHaveBeenCalledWith(
      login,
      'm1',
      'img-1',
    );
  });
});

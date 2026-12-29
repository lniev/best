import { createHash } from 'node:crypto';
import { ErrorCode, type CloudAttachment } from '@best/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type { Prisma } from '../../../../../src/generated/prisma/client.js';
import { CloudFileService } from '../../../../../src/modules/agent/files/cloud-file.service.js';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmv8AAAAASUVORK5CYII=';
const PNG = Buffer.from(PNG_BASE64, 'base64');

const TEXT: CloudAttachment = {
  kind: 'text',
  name: '说明.txt',
  text: '你好，世界 🌍\n',
};
const PNG_ITEM: CloudAttachment = {
  kind: 'image',
  name: '点.png',
  data: `data:image/png;base64,${PNG_BASE64}`,
};

const ID_1 = '00000000-0000-4000-8000-000000000001';
const ID_2 = '00000000-0000-4000-8000-000000000002';
const QUOTA_BYTES = 256 * 1024 * 1024;

const digestOf = (name: string, kind: string, mime: string, body: Uint8Array) =>
  createHash('sha256')
    .update(JSON.stringify([name, kind, mime]))
    .update(body)
    .digest('hex');

type StoredRow = {
  id: string;
  name: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  body: Uint8Array;
  digest: string;
};

const TEXT_BODY = Buffer.from(TEXT.text, 'utf8');
const TEXT_ROW: StoredRow = {
  id: ID_1,
  name: TEXT.name,
  kind: 'text',
  mime: 'text/plain',
  sizeBytes: TEXT_BODY.length,
  body: new Uint8Array(TEXT_BODY),
  digest: digestOf(TEXT.name, 'text', 'text/plain', TEXT_BODY),
};
const PNG_ROW: StoredRow = {
  id: ID_2,
  name: PNG_ITEM.name,
  kind: 'image',
  mime: 'image/png',
  sizeBytes: PNG.length,
  body: new Uint8Array(PNG),
  digest: digestOf(PNG_ITEM.name, 'image', 'image/png', PNG),
};

function fixture() {
  const queryRaw = vi.fn();
  const executeRaw = vi.fn();
  const raw = { $queryRaw: queryRaw, $executeRaw: executeRaw };
  const db = {
    $transaction: vi.fn(<T>(fn: (t: Prisma.TransactionClient) => Promise<T>) =>
      fn(raw as unknown as Prisma.TransactionClient),
    ),
  } as unknown as PrismaService;
  const tx = raw as unknown as Prisma.TransactionClient;
  return { service: new CloudFileService(db), tx, raw };
}

describe('CloudFileService', () => {
  it('空间已满时可复用同名同内容的文件，内容变化后需要额外空间', async () => {
    const { service, tx, raw } = fixture();

    raw.$queryRaw
      .mockResolvedValueOnce([{ locked: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ used: BigInt(QUOTA_BYTES) }])
      .mockResolvedValueOnce([TEXT_ROW]);
    raw.$executeRaw.mockResolvedValueOnce(1);

    await expect(service.save(tx, 1, [TEXT])).resolves.toEqual([ID_1]);
    expect(raw.$executeRaw).toHaveBeenCalledTimes(1);
    raw.$queryRaw
      .mockResolvedValueOnce([{ locked: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ used: BigInt(QUOTA_BYTES) }])
      .mockResolvedValueOnce([]);

    await expect(
      service.save(tx, 1, [{ kind: 'text', name: TEXT.name, text: '改了' }]),
    ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    expect(raw.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('按请求顺序返回文本和 PNG，保留重复引用', async () => {
    const { service, tx, raw } = fixture();

    raw.$queryRaw
      .mockResolvedValueOnce([{ locked: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([TEXT_ROW, PNG_ROW]);

    const loaded = await service.load(tx, 1, [ID_2, ID_1, ID_2]);
    expect(loaded).toEqual([PNG_ITEM, TEXT, PNG_ITEM]);
  });

  it('拒绝完整性校验失败的文件与图片格式不符的附件', async () => {
    const { service, tx, raw } = fixture();

    raw.$queryRaw
      .mockResolvedValueOnce([{ locked: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ ...TEXT_ROW, digest: 'f'.repeat(64) }]);
    await expect(service.load(tx, 1, [ID_1])).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    });

    const wrongMime: CloudAttachment = {
      ...PNG_ITEM,
      data: `data:image/jpeg;base64,${PNG_BASE64}`,
    };
    await expect(service.save(tx, 1, [wrongMime])).rejects.toMatchObject({
      code: ErrorCode.INVALID_PARAMS,
    });
  });

  it('文件仍在生成任务中使用时拒绝删除', async () => {
    const { service, raw } = fixture();

    raw.$queryRaw
      .mockResolvedValueOnce([{ locked: 1 }])
      .mockResolvedValueOnce([{ id: 1 }])
      .mockResolvedValueOnce([{ id: ID_1 }])
      .mockResolvedValueOnce([{ busy: true }]);

    await expect(service.remove(1, ID_1)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });
    expect(raw.$executeRaw).not.toHaveBeenCalled();
  });

  it('拒绝非法 group 查询与跨组游标', async () => {
    const { service, raw } = fixture();
    const conversationId = ID_1;
    const sourceCursor = Buffer.from(
      JSON.stringify(['group', 1, conversationId, 'source', 5, 0, ID_1]),
    ).toString('base64url');

    for (const query of [
      { group: 'source' as const },
      { group: 'source' as const, conversationId, q: 'a' },
      { group: 'source' as const, conversationId, origin: 'uploaded' as const },
      { group: 'artifact' as const, conversationId, cursor: sourceCursor },
    ]) {
      await expect(service.list(1, query)).rejects.toMatchObject({
        code: ErrorCode.INVALID_PARAMS,
      });
    }
    expect(raw.$queryRaw).not.toHaveBeenCalled();
  });
});

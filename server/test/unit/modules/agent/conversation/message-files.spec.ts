import { randomUUID } from 'node:crypto';
import { ErrorCode, type CloudAttachment } from '@best/contracts';
import { describe, expect, it } from 'vitest';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import { attachmentMeta } from '../../../../../src/modules/agent/conversation/attachments.js';
import {
  matchesAttachments,
  restoreMessageFiles,
  saveMessageFiles,
} from '../../../../../src/modules/agent/conversation/message-files.js';
import type { CloudFileService } from '../../../../../src/modules/agent/files/cloud-file.service.js';
import type { Prisma } from '../../../../../src/generated/prisma/client.js';

const tx = {} as Prisma.TransactionClient;

const text = (name: string, body: string): CloudAttachment => ({
  kind: 'text',
  name,
  text: body,
});

// Minimal in-memory stand-in for CloudFileService: content-addressed by value
// and addressed by UUID, like the real store.
function memoryStore(initial: Record<string, CloudAttachment> = {}) {
  const files = new Map(Object.entries(initial));
  const saves: CloudAttachment[][] = [];
  const store = {
    async load(_tx: unknown, _userId: number, ids: readonly string[]) {
      return ids.map((id) => {
        const file = files.get(id.toLowerCase());
        if (!file) throw new BusinessException(ErrorCode.NOT_FOUND);
        return { ...file };
      });
    },
    async save(_tx: unknown, _userId: number, items: readonly CloudAttachment[]) {
      saves.push([...items]);
      return items.map((item) => {
        for (const [id, file] of files)
          if (JSON.stringify(file) === JSON.stringify(item)) return id;
        const id = randomUUID();
        files.set(id, { ...item });
        return id;
      });
    },
  };
  return { store: store as unknown as CloudFileService, files, saves };
}

const rowsTx = (fileIds: string[]) =>
  ({
    messageFile: {
      findMany: async () =>
        fileIds.map((fileId, position) => ({ position, fileId })),
    },
  }) as unknown as Prisma.TransactionClient;

async function codeOf(action: () => Promise<unknown>) {
  const error = await action().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BusinessException);
  return (error as BusinessException).code;
}

describe('saveMessageFiles', () => {
  it('merges raw items and library refs in ascending index order', async () => {
    const libA = '00000000-0000-4000-8000-00000000000a';
    const libB = '00000000-0000-4000-8000-00000000000b';
    const { store, saves } = memoryStore({
      [libA]: text('lib-a.txt', 'A'),
      [libB]: text('lib-b.txt', 'B'),
    });
    const rawA = text('raw-a.txt', 'R1');
    const rawB = text('raw-b.txt', 'R2');
    const refs = [
      { fileId: libB, index: 3 },
      { fileId: libA, index: 1 },
    ];
    const result = await saveMessageFiles(
      store,
      tx,
      7,
      [rawA, rawB],
      refs,
      undefined,
    );
    expect(result.attachments).toEqual([
      rawA,
      text('lib-a.txt', 'A'),
      rawB,
      text('lib-b.txt', 'B'),
    ]);
    expect(result.meta.version).toBe(2);
    expect(result.meta.names).toEqual([
      'raw-a.txt',
      'lib-a.txt',
      'raw-b.txt',
      'lib-b.txt',
    ]);
    expect(result.meta.fileIds).toHaveLength(4);
    expect(result.meta.fileIds[1]).toBe(libA);
    expect(result.meta.fileIds[3]).toBe(libB);
    expect(result.meta.requestDigest).toBeTypeOf('string');
    // Raw items are persisted too; contents are sent once per distinct item.
    expect(saves).toHaveLength(1);
    expect(saves[0]).toHaveLength(4);
  });

  it('omits the request digest without library refs', async () => {
    const { store } = memoryStore();
    const raw = text('raw.txt', 'R');
    const result = await saveMessageFiles(store, tx, 7, [raw], undefined, undefined);
    expect(result.attachments).toEqual([raw]);
    expect(result.meta.requestDigest).toBeUndefined();
    const digest = attachmentMeta([raw]).digest;
    expect(matchesAttachments(result.meta, digest)).toBe(true);
    expect(matchesAttachments(result.meta, '0'.repeat(64))).toBe(false);
    expect(matchesAttachments(undefined, undefined)).toBe(true);
    expect(matchesAttachments(undefined, '0'.repeat(64))).toBe(false);
  });

  it('rejects invalid positions, missing and substituted files', async () => {
    const lib = randomUUID();
    const { store, saves } = memoryStore({ [lib]: text('lib.txt', 'L') });
    const add = (index: number, fileId: string) =>
      saveMessageFiles(store, tx, 7, undefined, [{ fileId, index }], undefined);
    expect(await codeOf(() => add(1, lib))).toBe(ErrorCode.INVALID_PARAMS);
    expect(await codeOf(() => add(0, randomUUID()))).toBe(ErrorCode.NOT_FOUND);
    expect(saves).toHaveLength(0);
    store.save = async () => [randomUUID()];
    expect(await codeOf(() => add(0, lib))).toBe(ErrorCode.INVALID_PARAMS);
  });

  it('validates the combined raw + refs size', async () => {
    const lib = '00000000-0000-4000-8000-000000000002';
    const { store } = memoryStore({ [lib]: text('lib.txt', 'x'.repeat(30000)) });
    // 30000 + 30001 chars exceeds the 60000-char combined text limit.
    expect(
      await codeOf(() =>
        saveMessageFiles(
          store,
          tx,
          7,
          [text('raw.txt', 'y'.repeat(30001))],
          [{ fileId: lib, index: 1 }],
          undefined,
        ),
      ),
    ).toBe(ErrorCode.INVALID_PARAMS);
    // Just under the combined limit still saves.
    const ok = await saveMessageFiles(
      store,
      tx,
      7,
      [text('raw.txt', 'y'.repeat(30000))],
      [{ fileId: lib, index: 1 }],
      undefined,
    );
    expect(ok.attachments).toHaveLength(2);
  });
});

describe('restoreMessageFiles', () => {
  const libA = '00000000-0000-4000-8000-000000000011';
  const libB = '00000000-0000-4000-8000-000000000012';

  async function savedMeta() {
    const { store, saves, files } = memoryStore({
      [libA]: text('a.txt', 'A'),
      [libB]: text('b.txt', 'B'),
    });
    const saved = await saveMessageFiles(
      store,
      tx,
      7,
      [text('raw.txt', 'R')],
      [
        { fileId: libB, index: 2 },
        { fileId: libA, index: 1 },
      ],
      undefined,
    );
    saves.length = 0;
    return { store, saves, files, meta: saved.meta, attachments: saved.attachments };
  }

  it('restores the historical snapshot without writing anything', async () => {
    const { store, saves, meta, attachments } = await savedMeta();
    await expect(
      restoreMessageFiles(store, rowsTx(meta.fileIds), 7, 'c1', 'm1', meta),
    ).resolves.toEqual(attachments);
    expect(saves).toHaveLength(0);
  });

  it('ignores missing metadata and rejects legacy v1 metadata', async () => {
    const { store } = memoryStore();
    await expect(
      restoreMessageFiles(store, rowsTx([]), 7, 'c1', 'm1', null),
    ).resolves.toBeUndefined();
    const v1 = attachmentMeta([text('raw.txt', 'R')]);
    expect(
      await codeOf(() => restoreMessageFiles(store, rowsTx([]), 7, 'c1', 'm1', v1)),
    ).toBe(ErrorCode.CONFLICT);
  });

  it('rejects missing files, reordered rows and replaced content', async () => {
    // Missing file.
    const missing = await savedMeta();
    missing.files.delete(libB);
    expect(
      await codeOf(() =>
        restoreMessageFiles(
          missing.store,
          rowsTx(missing.meta.fileIds),
          7,
          'c1',
          'm1',
          missing.meta,
        ),
      ),
    ).toBe(ErrorCode.NOT_FOUND);
    // Rows stored in a different order than the snapshot.
    const reordered = await savedMeta();
    expect(
      await codeOf(() =>
        restoreMessageFiles(
          reordered.store,
          rowsTx([...reordered.meta.fileIds].reverse()),
          7,
          'c1',
          'm1',
          reordered.meta,
        ),
      ),
    ).toBe(ErrorCode.CONFLICT);
    // Same file id now holds different content: the snapshot digest no longer matches.
    const replaced = await savedMeta();
    replaced.files.set(libA, text('a.txt', 'tampered'));
    expect(
      await codeOf(() =>
        restoreMessageFiles(
          replaced.store,
          rowsTx(replaced.meta.fileIds),
          7,
          'c1',
          'm1',
          replaced.meta,
        ),
      ),
    ).toBe(ErrorCode.CONFLICT);
  });
});

import { ErrorCode, type CloudAttachment } from '@best/contracts';
import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type { Prisma } from '../../../../../src/generated/prisma/client.js';
import type { CloudFileService } from '../../../../../src/modules/agent/files/cloud-file.service.js';
import { publishGeneratedFiles } from '../../../../../src/modules/agent/files/publish-files.js';

const USER_ID = 7;
const SESSION_ID = '00000000-0000-4000-8000-000000000010';
const CONVERSATION_ID = '00000000-0000-4000-8000-000000000020';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000030';
const FILE_A = '00000000-0000-4000-8000-000000000041';
const FILE_B = '00000000-0000-4000-8000-000000000042';
const signal = new AbortController().signal;

const owner = {
  userId: USER_ID,
  sessionId: SESSION_ID,
  conversationId: CONVERSATION_ID,
  assistantId: ASSISTANT_ID,
};

const output = (name: string, text: string): CloudAttachment => ({
  kind: 'text',
  name,
  text,
});

const outputs = [output('a.md', 'A'), output('b.md', 'B')];

// `session: 'revoked'` returns no auth_sessions row; otherwise the session
// and user lookup rows both match the owner.
function fixture(
  options: {
    session?: 'active' | 'revoked';
    saveResult?: string[];
    linkedCount?: number;
  } = {},
) {
  const queryRaw = vi
    .fn()
    .mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join(' ');
      if (sql.includes('FROM auth_sessions'))
        return options.session === 'revoked' ? [] : [{ id: SESSION_ID }];
      if (sql.includes('FROM users')) return [{ id: USER_ID }];
      throw new Error(`unexpected query: ${sql}`);
    });
  const createMany = vi.fn(
    async ({ data }: { data: { position: number; fileId: string }[] }) => ({
      count: options.linkedCount ?? data.length,
    }),
  );
  const tx = {
    $queryRaw: queryRaw,
    $executeRaw: vi.fn().mockResolvedValue(1),
    messageFile: { createMany },
  } as unknown as Prisma.TransactionClient;
  const transaction = vi.fn(
    <T>(fn: (client: Prisma.TransactionClient) => Promise<T>) => fn(tx),
  );
  const db = { $transaction: transaction } as unknown as PrismaService;
  const save = vi
    .fn()
    .mockResolvedValue(options.saveResult ?? [FILE_A, FILE_B]);
  const files = { save } as unknown as CloudFileService;
  return { db, transaction, files, tx, queryRaw, createMany, save };
}

async function codeOf(action: () => Promise<unknown>) {
  const error = await action().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BusinessException);
  return (error as BusinessException).code;
}

describe('publishGeneratedFiles', () => {
  it('publishes files and links them in position order inside one transaction', async () => {
    const { db, transaction, files, tx, queryRaw, createMany, save } =
      fixture();
    const commit = vi.fn(async () => true);

    await expect(
      publishGeneratedFiles(db, files, owner, outputs, commit, signal),
    ).resolves.toBe(true);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalledWith(
      expect.anything(),
      JSON.stringify(
        [FILE_A, FILE_B].map((fileId, i) => ({
          id: owner.assistantId + ':file:' + fileId,
          type: 'file',
          name: outputs[i].name,
          sizeBytes: 1,
          artifactId: fileId,
          generated: true,
        })),
      ),
      owner.assistantId,
      owner.conversationId,
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]).toEqual([
      expect.anything(),
      USER_ID,
      outputs,
      'generated',
    ]);
    expect(save.mock.calls[0]?.[0]).toBeDefined();
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: USER_ID,
          conversationId: CONVERSATION_ID,
          messageId: ASSISTANT_ID,
          fileId: FILE_A,
          position: 0,
        },
        {
          userId: USER_ID,
          conversationId: CONVERSATION_ID,
          messageId: ASSISTANT_ID,
          fileId: FILE_B,
          position: 1,
        },
      ],
    });
  });

  it('stops without saving when the CAS commit does not win', async () => {
    const { db, files, createMany, save } = fixture();
    const commit = vi.fn(async () => false);

    expect(
      await codeOf(() =>
        publishGeneratedFiles(db, files, owner, outputs, commit, signal),
      ),
    ).toBe(ErrorCode.CONFLICT);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('rejects a revoked session before committing or storing files', async () => {
    const { db, files, createMany, save } = fixture({ session: 'revoked' });
    const commit = vi.fn(async () => true);

    expect(
      await codeOf(() =>
        publishGeneratedFiles(db, files, owner, outputs, commit, signal),
      ),
    ).toBe(ErrorCode.UNAUTHORIZED);
    expect(commit).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('rejects invalid outputs without opening a transaction or storing files', async () => {
    const { db, transaction, files, createMany, save } = fixture();
    const commit = vi.fn(async () => true);
    const invalid: unknown[] = [
      [],
      [output('../a.md', 'A')],
      [output('a.md', 'A'), output('a.md', 'B')],
      [
        {
          kind: 'text',
          name: 'a.md',
          text: 'A',
          data: 'x',
        },
      ],
      [
        {
          kind: 'image',
          name: 'a.png',
          data: 'data:image/png;base64,AAAA',
        },
      ],
      [output('a.md', 'x'.repeat(32769))],
    ];

    for (const items of invalid)
      expect(
        await codeOf(() =>
          publishGeneratedFiles(
            db,
            files,
            owner,
            items as CloudAttachment[],
            commit,
            signal,
          ),
        ),
      ).toBe(ErrorCode.INVALID_PARAMS);

    expect(transaction).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('rejects inconsistent file ids and link counts from storage', async () => {
    const mismatched = fixture({ saveResult: [FILE_A] });
    expect(
      await codeOf(() =>
        publishGeneratedFiles(
          mismatched.db,
          mismatched.files,
          owner,
          outputs,
          async () => true,
          signal,
        ),
      ),
    ).toBe(ErrorCode.CONFLICT);
    expect(mismatched.createMany).not.toHaveBeenCalled();

    const duplicate = fixture({ saveResult: [FILE_A, FILE_A] });
    expect(
      await codeOf(() =>
        publishGeneratedFiles(
          duplicate.db,
          duplicate.files,
          owner,
          outputs,
          async () => true,
          signal,
        ),
      ),
    ).toBe(ErrorCode.CONFLICT);
    expect(duplicate.createMany).not.toHaveBeenCalled();

    const partial = fixture({ linkedCount: 1 });
    expect(
      await codeOf(() =>
        publishGeneratedFiles(
          partial.db,
          partial.files,
          owner,
          outputs,
          async () => true,
          signal,
        ),
      ),
    ).toBe(ErrorCode.CONFLICT);
  });
});

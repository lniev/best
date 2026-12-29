import { randomUUID } from 'node:crypto';
import type { ChatActivityEntry } from '@best/contracts';
import { createChatParts } from '../../../../../src/modules/agent/chat/chat-parts.js';
import { Prisma } from '../../../../../src/generated/prisma/client.js';
import {
  generationWriter,
  loadHistory,
  restoreHistory,
} from '../../../../../src/modules/agent/conversation/generation.js';

describe('generation persistence', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends only recent complete pairs that fit alongside the current question', async () => {
    const findMany = vi.fn().mockResolvedValue([
      { id: 'previous', parent: { content: 'second' }, content: 'answer 2' },
      { parent: { content: 'first' }, content: 'answer 1' },
      { parent: { content: 'too long' }, content: 'x'.repeat(300_000) },
      { parent: { content: 'older' }, content: 'discard' },
    ]);
    const tx = { message: { findMany } } as unknown as Prisma.TransactionClient;
    const result = await loadHistory(
      tx,
      42,
      { id: 'attempt', conversationId: 'conversation', sequence: 6 },
      {
        id: 'current',
        content: 'next',
      },
      'previous',
    );
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: {
        conversationId: 'conversation',
        conversation: {
          userId: 42,
          deletedAt: null,
          messages: { some: { id: 'attempt', status: 'generating' } },
        },
        sequence: { lt: 6 },
        role: 'assistant',
        status: 'completed',
        parentId: { not: 'current' },
        parent: { role: 'user', status: 'completed' },
      },
      orderBy: { sequence: 'desc' },
      take: 128,
    });
    expect(result).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer 1' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'answer 2' },
    ]);
  });

  it('keeps plain dialogue but excludes protected output from another model even for a legacy turn', async () => {
    const conversation = { creationModelId: 'first', modelId: 'latest' };
    const read = vi.fn().mockResolvedValue({ calls: [], sources: [] });
    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'old',
        modelId: null,
        conversation,
        parent: { content: 'source' },
        content: 'derived',
        toolHistory: { protected: true },
      },
      {
        id: 'other',
        modelId: 'second',
        conversation,
        parent: { content: 'source' },
        content: 'derived',
        mcpHistoryHash: 'x',
      },
      {
        id: 'public',
        modelId: null,
        conversation,
        parent: { content: 'previous' },
        content: 'plain',
      },
    ]);
    const db = { message: { findMany } } as unknown as Prisma.TransactionClient;
    const result = await restoreHistory(
      db,
      1,
      { id: 'next', modelId: 'latest', conversationId: 'c', sequence: 8 },
      { id: 'ask', content: 'more' },
      'old',
      {
        signal: new AbortController().signal,
        reader: { read },
        history: { inherit: vi.fn() },
      } as unknown as NonNullable<Parameters<typeof restoreHistory>[5]>,
    );
    expect(result).toEqual([
      {
        assistantId: 'public',
        question: 'previous',
        answer: 'plain',
        callIds: [],
      },
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('never substitutes older or foreign history when the admitted branch is gone', async () => {
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'other', parent: { content: 'other' }, content: 'unconfirmed' },
      ]);
    const db = { message: { findMany } } as unknown as Prisma.TransactionClient;
    const attempt = {
      id: 'attempt',
      conversationId: 'conversation',
      sequence: 6,
    };
    const question = { id: 'current', content: 'next' };
    expect(await loadHistory(db, 42, attempt, question, null)).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      await expect(
        loadHistory(db, 42, attempt, question, 'previous'),
      ).rejects.toThrow('Generation history changed');
    }
  });

  it('throttles partial writes per generation but always tries to persist the final text', async () => {
    const time = vi.spyOn(performance, 'now').mockReturnValue(0);
    const $executeRaw = vi.fn().mockResolvedValue(1);
    const db = { $executeRaw } as unknown as Prisma.TransactionClient;
    const writer = generationWriter(db, 1, 'answer');
    await writer.checkpoint('a');
    time.mockReturnValue(999);
    await writer.checkpoint('ab');
    await generationWriter(db, 2, 'other').checkpoint('other text');
    time.mockReturnValue(1000);
    await writer.checkpoint('abc');
    expect(await writer.finish('stopped', 'abcd')).toBe(true);
    expect($executeRaw.mock.calls.map(([, ...values]) => values)).toEqual([
      [
        'a',
        'generating',
        null,
        Prisma.empty,
        JSON.stringify([{ id: 'answer:text:0', type: 'markdown', text: 'a' }]),
        'answer',
        1,
        0,
        '',
        null,
        Prisma.empty,
      ],
      [
        'other text',
        'generating',
        null,
        Prisma.empty,
        JSON.stringify([
          { id: 'other:text:0', type: 'markdown', text: 'other text' },
        ]),
        'other',
        2,
        0,
        '',
        null,
        Prisma.empty,
      ],
      [
        'abc',
        'generating',
        null,
        Prisma.empty,
        JSON.stringify([
          { id: 'answer:text:0', type: 'markdown', text: 'abc' },
        ]),
        'answer',
        1,
        1,
        'a',
        null,
        Prisma.empty,
      ],
      [
        'abcd',
        'stopped',
        null,
        Prisma.empty,
        JSON.stringify([
          { id: 'answer:text:0', type: 'markdown', text: 'abcd' },
        ]),
        'answer',
        1,
        2,
        'abc',
        null,
        Prisma.empty,
      ],
    ]);
  });

  it('reports a lost generation when recovery or another terminal write won', async () => {
    const db = {
      $executeRaw: vi.fn().mockResolvedValue(0),
    } as unknown as Prisma.TransactionClient;
    const writer = generationWriter(db, 1, 'answer');
    expect(await writer.checkpoint('late')).toBe(false);
    expect(await writer.finish('completed', 'late')).toBe(false);
  });

  it('continues an existing text segment at its saved revision after a worker restart', async () => {
    const $executeRaw = vi.fn().mockResolvedValue(1);
    const db = { $executeRaw } as unknown as Prisma.TransactionClient;
    const id = randomUUID();
    const writer = generationWriter(db, 1, id, undefined, undefined, {
      initial: { content: '已保存', activities: [], revision: 8 },
    });
    expect(await writer.finish('completed', '已保存，继续')).toBe(true);
    const [sql, ...parameters] = $executeRaw.mock.calls[0];
    expect(sql.join('?')).toContain('m.revision = ?::int');
    expect(parameters).toContain(8);
    expect(JSON.parse(parameters[4])).toEqual([
      { id: id + ':text:0', type: 'markdown', text: '已保存，继续' },
    ]);
  });
});

describe('activity persistence', () => {
  const id = randomUUID();
  const part = {
    type: 'data-activity',
    id: randomUUID(),
    data: { kind: 'tool', status: 'running', name: '读取技能' },
  } as const;

  function setup() {
    const $executeRaw = vi.fn().mockResolvedValue(1);
    const db = { $executeRaw } as unknown as Prisma.TransactionClient;
    return { writer: generationWriter(db, 7, id), writes: $executeRaw };
  }

  it('serializes full snapshots, forces activity updates inside the throttle and fences late writes', async () => {
    const { writer, writes } = setup();
    let release!: (count: number) => void;
    writes.mockReturnValueOnce(
      new Promise<number>((resolve) => {
        release = resolve;
      }),
    );
    const parts = createChatParts(id);
    parts.text('😀');
    parts.activity(part);
    const first = parts.snapshot();
    const pending = writer.checkpoint(first.content, first.activities);
    first.activities![0].offset = 0;
    const second = { ...part, id: randomUUID() };
    parts.activity(second);
    parts.activity({
      ...second,
      data: { ...second.data, status: 'completed' },
    });
    const middle = parts.snapshot();
    const saving = writer.checkpoint(middle.content, middle.activities);
    parts.text('x');
    parts.activity({ ...part, data: { ...part.data, status: 'completed' } });
    parts.finish();
    const final = parts.snapshot();
    const finishing = writer.finish(
      'completed',
      final.content,
      final.activities,
    );
    const late = writer.checkpoint(final.content + 'late', final.activities);
    await Promise.resolve();
    expect(writes).toHaveBeenCalledTimes(1);
    release(1);
    expect(await Promise.all([pending, saving, finishing, late])).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(await writer.finish('failed', final.content, final.activities)).toBe(
      false,
    );
    expect(
      writes.mock.calls.map(([, text, status, value]) => [
        text,
        status,
        JSON.parse(value),
      ]),
    ).toEqual([
      ['😀', 'generating', [{ offset: 2, part }]],
      ['😀', 'generating', middle.activities],
      ['😀x', 'completed', final.activities],
    ]);
    expect(writes.mock.calls[2].slice(-3)).toEqual([
      '😀',
      JSON.stringify(middle.activities),
      Prisma.empty,
    ]);
  });

  it('refuses invalid, changed, deleted, reordered or reopened parts without a write', async () => {
    const { writer, writes } = setup();
    const entry = { offset: 2, part };
    const other = { offset: 2, part: { ...part, id: randomUUID() } };
    const privateEntry = {
      ...entry,
      part: { ...part, data: { ...part.data, args: 'hidden' } },
    };
    for (const invalid of [
      [{ offset: 1, part }],
      [{ offset: 3, part }],
      [entry, entry],
      [privateEntry],
      [{ offset: 2, part: { ...part, id } }],
      [entry, { ...other, offset: 0 }],
    ])
      expect(await writer.checkpoint('😀', invalid)).toBe(false);
    expect(writes).not.toHaveBeenCalled();
    expect(await writer.checkpoint('😀', [entry, other])).toBe(true);
    expect(await writer.checkpoint('changed', [entry, other])).toBe(false);
    expect(await writer.checkpoint('😀', [other, entry])).toBe(false);
    expect(
      await writer.checkpoint('😀', [{ ...entry, offset: 0 }, other]),
    ).toBe(false);
    expect(await writer.finish('completed', '😀', [entry, other])).toBe(false);
    expect(await writer.checkpoint('😀', [])).toBe(false);
    const done: ChatActivityEntry = {
      offset: 2,
      part: { ...part, data: { ...part.data, status: 'completed' } },
    };
    expect(await writer.checkpoint('😀', [done, other])).toBe(true);
    expect(await writer.checkpoint('😀', [entry, other])).toBe(false);
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it.each(['stopped', 'failed'] as const)(
    'closes active snapshots on %s and leaves earlier terminal entries intact',
    async (status) => {
      const { writer, writes } = setup();
      const running = { offset: 0, part };
      const done: ChatActivityEntry = {
        offset: 0,
        part: {
          ...part,
          id: randomUUID(),
          data: { ...part.data, status: 'completed' },
        },
      };
      const entries = [running, done];
      expect(await writer.checkpoint('', entries)).toBe(true);
      expect(await writer.finish(status, '', entries)).toBe(true);
      expect(JSON.parse(writes.mock.calls[1][3])).toMatchObject([
        {
          part: {
            data: { status: status === 'stopped' ? 'cancelled' : 'failed' },
          },
        },
        done,
      ]);
      expect(running.part.data.status).toBe('running');
    },
  );

  it('keeps plain SQL NULL and permits failure to retract an unsent delta after access loss', async () => {
    const { writer, writes } = setup();
    expect(await writer.checkpoint('seen pending', [])).toBe(true);
    expect(await writer.finish('failed', 'seen')).toBe(true);
    expect(writes.mock.calls.at(-1)?.slice(1)).toEqual([
      'seen',
      'failed',
      null,
      Prisma.empty,
      JSON.stringify([{ id: id + ':text:0', type: 'markdown', text: 'seen' }]),
      id,
      7,
      1,
      'seen pending',
      null,
      Prisma.empty,
    ]);
  });
});

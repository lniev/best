import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTurnFiles } from '../../../../../src/modules/agent/files/turn-files.js';
import { TurnCatalog } from '../../../../../src/modules/agent/files/turn-file-catalog.js';

const ids = [1, 2, 3, 4].map(
  (n) => `abcdef00-0000-4000-8000-${String(n).padStart(12, '0')}`,
);
const bytes = Buffer.from('PRIVATE-IMAGE-BYTES');
const data = `data:image/png;base64,${bytes.toString('base64')}`;
const signal = new AbortController().signal;

describe('createTurnFiles', () => {
  afterEach(() => vi.restoreAllMocks());

  it('attaches images only up to two and reports lowercase ids', async () => {
    const files = ids.map((id, i) => ({
      id,
      name: i ? `pic${i}.png` : 'notes.txt',
      kind: i ? ('image' as const) : ('text' as const),
      sizeBytes: i ? bytes.length : 5,
      source: 'uploaded' as const,
    }));
    vi.spyOn(TurnCatalog.prototype, 'page').mockResolvedValue({
      files,
      next: null,
    });
    vi.spyOn(TurnCatalog.prototype, 'check').mockResolvedValue({
      protected: false,
    });
    vi.spyOn(TurnCatalog.prototype, 'load').mockImplementation(async (id) =>
      id === ids[0]
        ? { kind: 'text', name: 'notes.txt', text: 'hello' }
        : { kind: 'image', name: `pic${ids.indexOf(id)}.png`, data },
    );
    const who = { userId: 1, conversationId: 'c', assistantId: 'a' };
    const turn = await createTurnFiles({} as never, {} as never, who, signal);
    const run = async (name: string, input: Record<string, unknown>) => {
      const finish = vi.fn();
      await turn.tools
        .find((t) => t.name === name)!
        .execute(
          input,
          who,
          signal,
          vi.fn(),
          async () => ({ id: randomUUID(), finish, running: async () => {} }),
          undefined,
          randomUUID(),
        );
      return finish.mock.calls[0][0];
    };
    const plain = [
      await run('list_chat_files', {}),
      await run('read_chat_file', { fileId: ids[0] }),
    ];
    for (const outcome of plain)
      expect(outcome).not.toHaveProperty('executionImageIds');
    const first = await run('read_chat_file', { fileId: ids[1].toUpperCase() });
    expect(first.executionImageIds).toEqual([ids[1]]);
    expect(Object.keys(first).sort()).toEqual([
      'executionImageIds',
      'resultBytes',
      'status',
    ]);
    expect(JSON.stringify(first)).not.toContain('pic1.png');
    expect(JSON.stringify(first)).not.toContain(bytes.toString('base64'));
    expect(
      (await run('read_chat_file', { fileId: ids[2] })).executionImageIds,
    ).toEqual([ids[2]]);
    expect(await run('read_chat_file', { fileId: ids[3] })).not.toHaveProperty(
      'executionImageIds',
    );
  });
});

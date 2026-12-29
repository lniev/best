import { Logger } from '@nestjs/common';
import {
  answer,
  call,
  fixture,
  alias,
  readSkill,
  readFile,
} from './read-session.fixture.js';

const request = call(alias, { sample: 'valid' });
describe('restore from the authorized completed branch', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('checks original IDs, merged pre-call text and paired JSON, then restores without replay or transient paths', async () => {
    const f = fixture(
      readSkill,
      readFile(),
      [{ type: 'text-delta', delta: 'partial ' }, ...request],
      answer('restricted'),
      answer('derived'),
      answer('last'),
    );
    expect((await f.run({ skills: f.auto })).at(-1)?.type).toBe('finish');
    const second = f.next();
    const first = {
      assistantId: f.input.assistantId,
      question: f.input.question,
      answer: 'partial restricted',
    };
    f.restore.mockResolvedValueOnce([{ ...first, callIds: ['q1'] }]);
    expect((await f.run(second)).at(-1)?.type).toBe('finish');
    const direct = f.recordCall.mock.calls[0][0];
    expect(f.restore.mock.calls[0][0]).toEqual([
      {
        ...first,
        calls: [
          {
            name: alias,
            callId: 'q1',
            args: { sample: 'valid' },
            result: direct.result,
          },
        ],
      },
    ]);
    const restored = f.streamStep.mock.calls[4][0].messages;
    expect(restored.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'user',
    ]);
    expect(restored[3].content).toBe('partial restricted');
    expect(f.messages(4)).not.toMatch(
      /SKILL\.md|private-instructions|private-resource|references\/|read_skill/,
    );
    expect(f.messages(4)).toContain('restricted-marker');
    expect(f.query).toHaveBeenCalledOnce();
    expect(f.recordCall).toHaveBeenCalledOnce();
    // The authority now withholds both the direct and the derived answer.
    f.restore.mockResolvedValueOnce([]);
    expect(
      (
        await f.run({ ...f.next(second.assistantId), question: 'unrelated' })
      ).at(-1)?.type,
    ).toBe('finish');
    expect(f.restore.mock.calls[1][0]?.map((t) => t.assistantId)).toEqual([
      first.assistantId,
      second.assistantId,
    ]);
    expect(f.restore.mock.calls[1][0]?.[1]).toMatchObject({
      answer: 'derived',
      calls: [],
    });
    expect(f.streamStep.mock.calls[5][0].messages).toEqual([
      { role: 'user', content: 'unrelated' },
    ]);
    expect(f.input.loadHistory).not.toHaveBeenCalled();
  });
  it('prunes only the rejected request/result pair in a mixed batch and leaves unaffected plain turns intact', async () => {
    const f = fixture(
      answer('public'),
      [call(alias, { sample: 'adjust' }, 'bad')[0], ...request],
      answer('approved'),
      answer(),
    );
    expect((await f.run({ skills: undefined })).at(-1)?.type).toBe('finish');
    const plain = {
      assistantId: f.input.assistantId,
      question: f.input.question,
      answer: 'public',
      callIds: [],
    };
    f.restore.mockResolvedValueOnce([plain]);
    const second = { ...f.next(), skills: f.input.skills };
    expect((await f.run(second)).at(-1)?.type).toBe('finish');
    f.restore.mockResolvedValueOnce([
      plain,
      {
        assistantId: second.assistantId!,
        question: 'follow up',
        answer: 'approved',
        callIds: ['q1'],
      },
    ]);
    expect((await f.run(f.next(second.assistantId))).at(-1)?.type).toBe(
      'finish',
    );
    expect(f.messages(3)).toContain('public');
    expect(f.messages(3)).toContain('approved');
    expect(f.messages(3)).toContain('restricted-marker');
    expect(f.messages(3)).not.toMatch(/adjust|invalid|"bad"/);
    expect(f.restore.mock.calls[1][0]?.[1].calls.map((c) => c.callId)).toEqual([
      'bad',
      'q1',
    ]);
    expect(f.query).toHaveBeenCalledTimes(2);
  });
  it('assigns SQL bootstrap pairs their original IDs and asks again for their permission next turn', async () => {
    const f = fixture(answer('direct'), answer('next'));
    const previous = {
      assistantId: crypto.randomUUID(),
      question: 'old question',
      answer: 'old answer',
      callIds: [],
    };
    f.restore.mockResolvedValueOnce([previous]);
    expect(
      (
        await f.run({
          previousAssistantId: previous.assistantId,
          skills: undefined,
        })
      ).at(-1)?.type,
    ).toBe('finish');
    expect(f.restore.mock.calls[0][0]).toBeUndefined();
    expect(f.messages(0)).toContain('old answer');
    const direct = {
      assistantId: f.input.assistantId,
      question: f.input.question,
      answer: 'direct',
      callIds: [],
    };
    f.restore.mockResolvedValueOnce([direct]);
    expect((await f.run(f.next())).at(-1)?.type).toBe('finish');
    expect(f.restore.mock.calls[1][0]?.map((t) => t.assistantId)).toEqual([
      previous.assistantId,
      direct.assistantId,
    ]);
    expect(f.messages(1)).toContain('direct');
    expect(f.messages(1)).not.toContain('old answer');
    expect(f.input.loadHistory).not.toHaveBeenCalled();
  });
  it('never reads another account’s branch even with identical conversation and previous assistant IDs', async () => {
    const f = fixture(request, answer('private answer'), answer());
    await f.run();
    expect((await f.run({ ...f.next(), userId: 88 })).at(-1)?.type).toBe(
      'finish',
    );
    expect(f.restore).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.any(AbortSignal),
    );
    expect(f.messages(2)).not.toMatch(
      /restricted-marker|private answer|first question/,
    );
    expect(f.query).toHaveBeenCalledOnce();
  });
  it.each(['restore', 'refresh', 'modified-text'])(
    'stops before any further model request on %s failure',
    async (mode) => {
      const f = fixture(answer('original'), answer());
      await f.run({ skills: undefined });
      if (mode === 'restore') f.restore.mockRejectedValueOnce(Error('private'));
      else if (mode === 'refresh')
        f.refresh.mockRejectedValueOnce(Error('private'));
      else
        f.restore.mockResolvedValueOnce([
          {
            assistantId: f.input.assistantId,
            question: f.input.question,
            answer: 'tampered',
            callIds: [],
          },
        ]);
      expect((await f.run(f.next())).at(-1)).toMatchObject({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(f.streamStep).toHaveBeenCalledOnce();
      expect(f.input.loadHistory).not.toHaveBeenCalled();
    },
  );
  it('does not wait for a non-cooperative restore after cancellation', async () => {
    const f = fixture(answer());
    f.restore.mockImplementationOnce(() => {
      f.controller.abort();
      return new Promise(() => {});
    });
    expect((await f.run(f.next())).at(-1)).toEqual({ type: 'abort' });
    expect(f.streamStep).not.toHaveBeenCalled();
  });
  it('does not use an incomplete checkpoint to replay a read from a failed generation', async () => {
    const f = fixture(request, [], answer());
    expect((await f.run()).at(-1)?.type).toBe('error');
    expect((await f.run(f.next())).at(-1)?.type).toBe('finish');
    expect(f.restore).toHaveBeenCalledExactlyOnceWith(
      undefined,
      expect.any(AbortSignal),
    );
    expect(f.query).toHaveBeenCalledOnce();
    expect(f.messages(2)).not.toContain('restricted-marker');
  });
});

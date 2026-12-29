import { Logger } from '@nestjs/common';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { emptyCheckpoint, MemorySaver } from '@langchain/langgraph-checkpoint';
import {
  prepareInput,
  questionId,
  type ConversationInput,
} from '../../../../../src/modules/agent/runtime/conversation-state.js';
import {
  createFrameworkTodos,
  WRITE_TODOS,
} from '../../../../../src/modules/agent/runtime/framework-todos.js';
import { ToolPolicy } from '../../../../../src/modules/agent/runtime/tool-policy.js';
import { recoverTurn } from '../../../../../src/modules/agent/runtime/turn-recovery.js';
import { checkpoints } from './checkpoints.js';
import {
  answer,
  call,
  fixture,
  alias,
  readSkill,
  readFile,
} from './read-session.fixture.js';

const request = call(alias, { sample: 'valid' });
describe('native TODO state on a verified checkpoint', () => {
  const todos = [{ content: '校验退款单', status: 'pending' }];
  it('reuses a framework summary across native TODO checks without replaying or re-summarizing the same history', async () => {
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      JSON.stringify({ 'synthetic/fake': 8192 }),
    );
    const f = fixture();
    f.restore.mockImplementation(async (turns) =>
      (turns ?? []).map((turn) => ({ ...turn, callIds: [] })),
    );
    let wrote = false;
    let summaries = 0;
    let long = 5;
    f.streamStep.mockImplementation(async function* (input) {
      if (input.tools.length === 0) {
        summaries++;
        yield* answer('归档说明');
      } else if (!wrote) {
        wrote = true;
        yield* call(WRITE_TODOS, { todos });
      } else if (long > 0) {
        yield* answer((long-- === 5 ? 'a' : 'b').repeat(5900));
      } else yield* answer('任务仍在进行');
    });
    try {
      let previousAssistantId: string | null = null;
      for (let i = 0; i < 8; i++) {
        const assistantId = crypto.randomUUID();
        const result = await f.run({
          assistantId,
          previousAssistantId,
          question: '第' + i + '次核验',
          skills: undefined,
          persistSummary: true,
          activities: true,
        });
        expect(result.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' });
        expect(
          result.filter((event) => event.type === 'tool-result'),
        ).toHaveLength(i === 0 ? 1 : 0);
        if (i)
          expect(f.messages(f.streamStep.mock.calls.length - 1)).toContain(
            '校验退款单',
          );
        previousAssistantId = assistantId;
      }
      expect(summaries).toBe(1);
      const last = f.messages(f.streamStep.mock.calls.length - 1);
      expect(last).toContain('归档说明');
      expect(last).not.toContain('a'.repeat(250));
    } finally {
      vi.unstubAllEnvs();
    }
  });
  async function saved() {
    const prior = {
      userId: 8,
      conversationId: 'room',
      assistantId: 'old',
      previousAssistantId: null,
    };
    const memory = new MemorySaver();
    const saved = await checkpoints(memory).open(prior);
    await saved.checkpointer.put(
      { configurable: { thread_id: saved.threadId, checkpoint_ns: '' } },
      emptyCheckpoint(),
      { source: 'loop', step: 2, parents: {} },
      {},
    );
    const history = {
      restore: vi
        .fn<ConversationInput['history']['restore']>()
        .mockResolvedValue([
          {
            assistantId: 'old',
            question: '问题',
            answer: '已更新',
            callIds: [],
          },
        ]),
      refresh: vi.fn(),
      recordCall: vi.fn(),
    };
    const old = {
      ...prior,
      question: '问题',
      loadHistory: vi.fn(),
      history,
    };
    const next = {
      ...old,
      assistantId: 'new',
      previousAssistantId: 'old',
      question: '还有什么？',
    };
    const values = {
      todos,
      messages: [
        new HumanMessage({ id: questionId('old'), content: '问题' }),
        new AIMessage({
          id: 'batch',
          content: '',
          response_metadata: { finish_reason: 'tool_calls' },
          tool_calls: [
            {
              id: 'update-1',
              name: WRITE_TODOS,
              args: { todos },
              type: 'tool_call',
            },
          ],
        }),
        new ToolMessage({
          id: 'result',
          name: WRITE_TODOS,
          tool_call_id: 'update-1',
          content: 'Updated todo list to ' + JSON.stringify(todos),
        }),
        new AIMessage({
          id: 'final',
          content: '已更新',
          response_metadata: { finish_reason: 'stop' },
        }),
      ],
    };
    const graph = {
      getState: vi.fn(async () => ({ values, next: [], tasks: [] })),
    };
    const native = createFrameworkTodos();
    return { old, next, saved, graph, native, values, memory };
  }

  it('keeps authorized TODOs across file cleanup but drops them on revocation or divergent state', async () => {
    const { next, graph, native, memory, values } = await saved();
    const saver = await checkpoints(memory).open(next);
    const keep = vi.spyOn(native.tool, 'invoke');
    const read = () =>
      prepareInput(
        graph,
        saver,
        next,
        new ToolPolicy([], next, undefined, undefined, undefined, native),
        new AbortController().signal,
      );
    expect(await read()).toMatchObject({ frameworkHistorySafe: true, todos });
    values.messages.splice(
      1,
      0,
      new AIMessage({
        id: 'read-file',
        content: '',
        tool_calls: [
          { id: 'file-1', name: 'read_chat_file', args: {}, type: 'tool_call' },
        ],
      }),
      new ToolMessage({
        id: 'redacted',
        name: 'read_chat_file',
        tool_call_id: 'file-1',
        content: '{"redacted":true}',
      }),
    );
    expect(await read()).toMatchObject({ frameworkHistorySafe: false, todos });
    next.history.restore.mockResolvedValueOnce([]);
    expect(await read()).toMatchObject({
      frameworkHistorySafe: false,
      todos: undefined,
    });
    const disabled = await prepareInput(
      graph,
      saver,
      next,
      new ToolPolicy([], next),
      new AbortController().signal,
    );
    expect(disabled).toMatchObject({
      frameworkHistorySafe: false,
      todos: undefined,
    });
    values.todos = [{ content: '不能恢复的旧记录', status: 'pending' }];
    const changed = await read();
    expect(changed.todos).toBeUndefined();
    expect(JSON.stringify(changed.messages)).not.toContain('不能恢复的旧记录');
    expect(keep).not.toHaveBeenCalled();
  });

  it('restores a confirmed native write once on resume and rejects altered channel state', async () => {
    const { old, graph, native, values, saved: saver } = await saved();
    const invoke = vi.spyOn(native.tool, 'invoke');
    const verifyResumeCalls = vi.fn().mockResolvedValue(undefined);
    const read = () =>
      recoverTurn(
        graph,
        saver,
        old,
        { calls: 1, content: '', verifyResumeCalls },
        new ToolPolicy([], old, undefined, undefined, undefined, native),
        new AbortController().signal,
      );
    expect(await read()).toMatchObject({
      complete: true,
      todos,
      text: '已更新',
    });
    expect(verifyResumeCalls).toHaveBeenCalledOnce();
    values.todos = [];
    await expect(read()).rejects.toThrow('tool-denied');
    expect(invoke).not.toHaveBeenCalled();
  });
});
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

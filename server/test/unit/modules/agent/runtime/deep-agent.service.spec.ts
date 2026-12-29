import { ContextOverflowError } from '@langchain/core/errors';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { Logger } from '@nestjs/common';
import type { CloudComputerAction, CloudComputerResult } from '@best/contracts';
import { z } from 'zod';
import {
  DeepAgentService,
  type AgentEvent,
  type AgentInput,
  type AgentTool,
} from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import {
  ModelError,
  TURN_TIMEOUT_MS,
  type ModelService,
  type ModelStepEvent,
} from '../../../../../src/modules/agent/model/model.service.js';
import { createTurnFiles } from '../../../../../src/modules/agent/files/turn-files.js';
import {
  TurnCatalog,
  type TurnFile,
} from '../../../../../src/modules/agent/files/turn-file-catalog.js';
import { REDACTED_TOOL_RESULT } from '../../../../../src/modules/agent/runtime/tool-policy.js';
import { createComputerTurn } from '../../../../../src/modules/agent/computer-use/turn.js';

import { checkpoints } from './checkpoints.js';
import { plainHistory } from './plain-history.js';

const stop = { type: 'finish', finishReason: 'stop' } as const;
const tools = { type: 'finish', finishReason: 'tool-calls' } as const;
const text = { type: 'text-delta', delta: 'public answer' } as const;

function call(id: string, input: unknown = { key: id }, toolName = 'lookup') {
  return { type: 'tool-call' as const, toolCallId: id, toolName, input };
}

async function collect(events: AsyncIterable<AgentEvent>) {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new ModelError('aborted'));
      },
      { once: true },
    );
  });
}

function setup(...steps: ModelStepEvent[][]) {
  const controller = new AbortController();
  const input: AgentInput = {
    history: plainHistory(() => input),
    userId: 42,
    conversationId: 'conversation',
    assistantId: 'attempt',
    reference: {
      id: 'model',
      modelKey: 'private model',
      providerId: 'provider',
      maxOutputTokens: 256,
    },
    question: 'private question',
    previousAssistantId: 'previous-attempt',
    loadHistory: async () => [
      { role: 'user', content: 'previous' },
      { role: 'assistant', content: 'answer' },
    ],
    signal: controller.signal,
  };
  const execute = vi
    .fn<AgentTool['execute']>()
    .mockImplementation(async ({ key }) => ({
      value: 'private result ' + String(key),
    }));
  const tool: AgentTool = {
    name: 'lookup',
    enabled: true,
    readOnly: true,
    description: 'Read one value',
    authorize: () => true,
    inputSchema: z.object({ key: z.string().min(1) }),
    execute,
  };
  const model = {
    streamStep: vi
      .fn<ModelService['streamStep']>()
      .mockImplementation(async function* ({ signal }) {
        const events = steps.shift();
        if (!events) throw new Error('Unexpected extra step');
        for (const event of events) {
          signal.throwIfAborted();
          yield event;
        }
      }),
  };
  const saver = new MemorySaver();
  const storage = checkpoints(saver);
  const run = (...catalog: AgentTool[]) =>
    collect(new DeepAgentService(model, catalog, storage).run(input));
  return { input, controller, model, tool, execute, run, saver };
}

describe('DeepAgentService', () => {
  const log = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    log.mockClear();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(log);
  });

  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('uses the Deep Agents summary on a long authorized branch without exposing the helper stream', async () => {
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      JSON.stringify({ 'provider/private model': 8192 }),
    );
    const { input, run, model } = setup(
      [{ type: 'text-delta', delta: '早期承诺：保留标识' }, stop],
      [text, stop],
      [text, stop],
      [text, stop],
    );
    input.persistSummary = true;
    input.loadHistory = async () =>
      Array.from({ length: 10 }, (_, index) => [
        {
          role: 'user' as const,
          content: index === 0 ? '必须保留标识' : '问题' + index,
        },
        {
          role: 'assistant' as const,
          content: index < 5 ? 'a'.repeat(5900) : '历史回答' + index,
        },
      ]).flat();
    try {
      const first = await run();
      expect(first.at(-1)).toEqual(stop);
      expect(first.filter((e) => e.type === 'text-delta')).toEqual([text]);
      expect(model.streamStep).toHaveBeenCalledTimes(2);
      const [helper, answer] = model.streamStep.mock.calls.map(
        ([request]) => request,
      );
      expect(helper.tools).toEqual([]);
      expect(JSON.stringify(helper.messages)).toContain('必须保留标识');
      expect(JSON.stringify(helper.messages)).not.toContain('private question');
      expect(JSON.stringify(answer.messages)).toContain('早期承诺');
      expect(JSON.stringify(answer.messages)).not.toContain('a'.repeat(250));
      input.previousAssistantId = input.assistantId;
      input.assistantId = 'second';
      input.question = '继续';
      expect((await run()).at(-1)).toEqual(stop);
      expect(model.streamStep).toHaveBeenCalledTimes(3);
      expect(
        JSON.stringify(model.streamStep.mock.calls[2][0].messages),
      ).toContain('早期承诺');
      // Revocation changes the active prefix. A stale numeric cutoff must
      // never reintroduce the summary of the first turn.
      const restore = input.history.restore.bind(input.history);
      input.history.restore = async (turns, signal) =>
        (await restore(turns, signal)).slice(-2);
      input.previousAssistantId = input.assistantId;
      input.assistantId = 'third';
      input.question = '只允许使用最近两轮';
      expect((await run()).at(-1)).toEqual(stop);
      expect(model.streamStep).toHaveBeenCalledTimes(4);
      expect(
        JSON.stringify(model.streamStep.mock.calls[3][0].messages),
      ).not.toMatch(/早期承诺|必须保留标识/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the native overflow handler once before publication and keeps the current question', async () => {
    const { input, model, run } = setup(
      [{ type: 'text-delta', delta: 'early constraints' }, stop],
      [text, stop],
    );
    input.persistSummary = true;
    input.loadHistory = async () =>
      Array.from({ length: 6 }, (_, i) => [
        { role: 'user' as const, content: 'old instruction ' + i },
        { role: 'assistant' as const, content: 'detail '.repeat(80) },
      ]).flat();
    model.streamStep.mockImplementationOnce(() => {
      throw new ContextOverflowError();
    });
    const result = await run();
    expect(result.at(-1)).toEqual(stop);
    expect(result.filter((e) => e.type === 'text-delta')).toEqual([text]);
    expect(model.streamStep).toHaveBeenCalledTimes(3);
    const [, helper, final] = model.streamStep.mock.calls.map(
      ([s]) => s.messages,
    );
    expect(JSON.stringify(helper)).toContain('old instruction 0');
    expect(JSON.stringify(final)).toContain('early constraints');
    expect(final.at(-1)).toEqual({ role: 'user', content: input.question });
  });

  it('never retries identical requests when the live question cannot be compacted', async () => {
    const { input, model, run } = setup();
    input.persistSummary = true;
    input.previousAssistantId = null;
    model.streamStep.mockImplementationOnce(() => {
      throw new ContextOverflowError();
    });
    expect((await run()).at(-1)).toMatchObject({
      type: 'error',
      reason: 'context-limit',
    });
    expect(model.streamStep).toHaveBeenCalledTimes(1);
  });

  it('clears stale tool output in model input while keeping original calls and the newest results', async () => {
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      JSON.stringify({ 'provider/private model': 8192 }),
    );
    const { input, model, run, tool, execute } = setup(
      [call('a'), tools],
      [call('b'), tools],
      [call('c'), tools],
      [call('d'), tools],
      [text, stop],
    );
    input.persistSummary = true;
    execute.mockImplementation(async ({ key }) => ({
      result: String(key).repeat(6800),
    }));
    try {
      const result = await run(tool);
      expect(result.at(-1)).toEqual(stop);
      expect(execute).toHaveBeenCalledTimes(4);
      const requests = model.streamStep.mock.calls.map(([step]) =>
        JSON.stringify(step.messages),
      );
      expect(requests).toHaveLength(5);
      expect(requests[1]).toContain('a'.repeat(6400));
      expect(requests[4]).not.toContain('a'.repeat(6400));
      expect(requests[4]).toContain('cleared');
      expect(requests[4]).toContain('d'.repeat(6400));
      expect(requests[4]).toContain('"toolCallId":"a"');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('restores native todos on the confirmed branch without running the tool a second time', async () => {
    const todos = [
      { content: '校验租约', status: 'in_progress' },
      { content: '记录检查结果', status: 'pending' },
    ];
    const { input, run, model } = setup(
      [call('todo-one', { todos }, 'write_todos'), tools],
      [text, stop],
      [text, stop],
    );
    input.persistSummary = true;
    input.activities = true;
    const first = await run();
    expect(first.at(-1)).toEqual(stop);
    for (const event of first)
      if (event.type === 'activity')
        await expect(
          event.refresh(new AbortController().signal),
        ).resolves.toBeUndefined();
    expect(
      first.some(
        (e) =>
          e.type === 'activity' &&
          e.part.data.kind === 'todo-list' &&
          e.part.data.status === 'completed',
      ),
    ).toBe(true);
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'next';
    input.question = '进度如何';
    const second = await run();
    expect(second.at(-1)).toEqual(stop);
    expect(second.filter((e) => e.type === 'tool-result')).toEqual([]);
    expect(
      JSON.stringify(model.streamStep.mock.calls[2][0].messages),
    ).toContain('校验租约');
  });

  it('bootstraps once, then restores a new graph from the committed branch with paired corrections', async () => {
    const { input, run, execute, model, tool } = setup(
      [call('bad'), tools],
      [call('corrected'), tools],
      [text, stop],
      [text, stop],
      [text, stop],
    );
    execute.mockResolvedValueOnce({
      found: false,
      suggestion: 'try corrected',
    });
    const history = await input.loadHistory();
    input.loadHistory = vi
      .fn()
      .mockResolvedValueOnce(history)
      .mockRejectedValue(new Error('Unexpected recovery'));
    for (const id of ['first', 'second', 'third']) {
      input.assistantId = id;
      input.question = id;
      expect((await run(tool)).at(-1)).toEqual(stop);
      input.previousAssistantId = id;
    }
    expect(input.loadHistory).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(model.streamStep).toHaveBeenCalledTimes(5);
    expect(model.streamStep.mock.calls[4][0].messages).toEqual([
      ...history,
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [call('bad')] },
      {
        role: 'tool',
        content: [
          expect.objectContaining({
            toolCallId: 'bad',
            output: {
              type: 'text',
              value: JSON.stringify({
                found: false,
                suggestion: 'try corrected',
              }),
            },
          }),
        ],
      },
      { role: 'assistant', content: [call('corrected')] },
      {
        role: 'tool',
        content: [
          expect.objectContaining({
            toolCallId: 'corrected',
            output: {
              type: 'text',
              value: JSON.stringify({ value: 'private result corrected' }),
            },
          }),
        ],
      },
      { role: 'assistant', content: text.delta },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: text.delta },
      { role: 'user', content: 'third' },
    ]);
  });

  it('drops only revoked calls from a mixed batch while retaining all visible text', async () => {
    const { input, run, tool, execute, model } = setup(
      [
        { type: 'text-delta', delta: 'Checking. ' },
        call('a'),
        call('b', { key: 'b' }, 'other'),
        tools,
      ],
      [text, stop],
      [text, stop],
      [text, stop],
    );
    const other = {
      ...tool,
      name: 'other',
      authorize: () => input.assistantId === 'attempt',
    };
    input.previousAssistantId = null;
    expect((await run(tool, other)).at(-1)).toEqual(stop);
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'next';
    input.question = 'more';
    expect((await run(tool, other)).at(-1)).toEqual(stop);
    expect(model.streamStep.mock.calls[2][0].messages).toMatchObject([
      { role: 'user', content: 'private question' },
      { role: 'assistant', content: [call('a')] },
      { role: 'tool', content: [{ toolCallId: 'a' }] },
      { role: 'assistant', content: 'Checking. public answer' },
      { role: 'user', content: 'more' },
    ]);
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'last';
    input.question = 'again';
    tool.inputSchema = z.strictObject({ value: z.string() });
    expect((await run(tool, other)).at(-1)).toEqual(stop);
    expect(
      model.streamStep.mock.calls[3][0].messages.map((m) => m.content),
    ).toEqual([
      'private question',
      'Checking. public answer',
      'more',
      text.delta,
      'again',
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(['unfinished', 'uncommitted', 'cancelled'])(
    'branches before an %s attempt and never replays its tool',
    async (mode) => {
      const { input, run, tool, execute, model, controller } = setup(
        [text, stop],
        [call('stale'), tools],
        [
          { type: 'text-delta', delta: 'discard me' },
          ...(mode === 'unfinished' ? [] : [stop]),
        ],
        [text, stop],
      );
      input.previousAssistantId = null;
      input.loadHistory = vi
        .fn()
        .mockRejectedValue(new Error('Unexpected recovery'));
      expect((await run(tool)).at(-1)).toEqual(stop);
      input.previousAssistantId = input.assistantId;
      input.assistantId = 'abandoned';
      input.question = 'retry';
      if (mode === 'cancelled')
        execute.mockImplementationOnce(async () => {
          controller.abort(new Error('private reason'));
          return 'late';
        });
      expect((await run(tool)).at(-1)?.type).toBe(
        mode === 'cancelled'
          ? 'abort'
          : mode === 'unfinished'
            ? 'error'
            : 'finish',
      );
      input.assistantId = 'replacement';
      input.signal = new AbortController().signal;
      if (mode === 'cancelled')
        model.streamStep.mockImplementationOnce(async function* () {
          yield text;
          yield stop;
        });
      expect((await run(tool)).at(-1)).toEqual(stop);
      expect(model.streamStep.mock.calls.at(-1)?.[0].messages).toEqual([
        { role: 'user', content: 'private question' },
        { role: 'assistant', content: text.delta },
        { role: 'user', content: 'retry' },
      ]);
      expect(execute).toHaveBeenCalledOnce();
      expect(input.loadHistory).not.toHaveBeenCalled();
    },
  );

  it('restores bootstrap history and recent complete turns without the old fixed pair limits', async () => {
    const { input, run, tool, model } = setup(
      [call('a'), tools],
      [text, stop],
      [text, stop],
      [text, stop],
    );
    input.loadHistory = async () =>
      Array.from({ length: 12 }, (_, i) => [
        { role: 'user' as const, content: 'q' + i },
        { role: 'assistant' as const, content: 'a' + i },
      ]).flat();
    expect((await run(tool)).at(-1)).toEqual(stop);
    expect(model.streamStep.mock.calls[0][0].messages).toHaveLength(25);
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'next';
    input.question = 'x'.repeat(17000);
    expect((await run(tool)).at(-1)).toEqual(stop);
    const second = model.streamStep.mock.calls[2][0].messages;
    expect(second[0]).toEqual({ role: 'user', content: 'q0' });
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'end';
    input.question = 'y'.repeat(17000);
    expect((await run(tool)).at(-1)).toEqual(stop);
    const messages = model.streamStep.mock.calls[3][0].messages;
    const toolResult = messages.find((m) => m.role === 'tool');
    expect(toolResult).toBeDefined();
    expect(toolResult?.content).toEqual([
      expect.objectContaining({ toolCallId: 'a' }),
    ]);
    const contents = messages.map((m) => m.content);
    expect(contents).toContain('q0');
    expect(contents).toContain('q11');
    expect(contents).toContain('x'.repeat(17000));
    expect(contents).toContain('y'.repeat(17000));
    expect(
      messages
        .filter((m) => typeof m.content === 'string')
        .slice(-5)
        .map((m) => m.content),
    ).toEqual([
      'private question',
      text.delta,
      'x'.repeat(17000),
      text.delta,
      input.question,
    ]);
    expect(messages.reduce((n, m) => n + m.content.length, 0)).toBeGreaterThan(
      32000,
    );
  });

  it.each(['write', 'readback'])(
    'does not report success after checkpoint %s failure',
    async (phase) => {
      const { run, input, saver, model } = setup([text, stop]);
      input.previousAssistantId = null;
      if (phase === 'write')
        vi.spyOn(saver, 'put').mockRejectedValueOnce(
          new Error('private storage'),
        );
      else
        vi.spyOn(saver, 'getDeltaChannelHistory').mockResolvedValueOnce({
          messages: { writes: [] },
        });
      const events = await run();
      expect(events.at(-1)).toEqual({ type: 'error', reason: 'upstream' });
      expect(model.streamStep).toHaveBeenCalledTimes(phase === 'write' ? 0 : 1);
      expect(JSON.stringify([events, log.mock.calls])).not.toContain(
        'private storage',
      );
    },
  );

  it.each(['args', 'result', 'exception'])(
    'keeps private tool %s out of graph writes and model history',
    async (mode) => {
      const secret = 'synthetic-private-value';
      const args = mode === 'args' ? { authorization: secret } : { key: 'a' };
      const { run, tool, execute, saver, model } = setup([
        call('a', args),
        tools,
      ]);
      if (mode === 'args')
        tool.inputSchema = z.strictObject({ authorization: z.string() });
      if (mode === 'result')
        execute.mockResolvedValue({ items: [{ api_key: secret }] });
      if (mode === 'exception') execute.mockRejectedValue(new Error(secret));
      const events = await run(tool);
      expect(events.at(-1)).toMatchObject({
        type: 'error',
        reason: mode === 'args' ? 'tool-invalid' : 'tool-failed',
      });
      expect(execute).toHaveBeenCalledTimes(mode === 'args' ? 0 : 1);
      expect(model.streamStep).toHaveBeenCalledOnce();
      const stored = [];
      for await (const tuple of saver.list({})) stored.push(tuple);
      expect(stored.length).toBeGreaterThan(0);
      expect(JSON.stringify([stored, events, log.mock.calls])).not.toContain(
        secret,
      );
    },
  );

  it('repairs an incomplete graph from verified plain history without resuming tools', async () => {
    const { run, model, tool, input, execute } = setup(
      [call('old'), tools],
      [],
      [text, stop],
    );
    input.previousAssistantId = null;
    expect((await run(tool)).at(-1)?.type).toBe('error');
    // Simulate a missing tail after an earlier business commit.
    input.previousAssistantId = input.assistantId;
    input.assistantId = 'new';
    input.question = 'next';
    input.loadHistory = vi.fn().mockResolvedValue([
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'committed' },
    ]);
    expect((await run(tool)).at(-1)).toEqual(stop);
    expect(input.loadHistory).toHaveBeenCalledOnce();
    expect(
      model.streamStep.mock.calls.at(-1)?.[0].messages.map((m) => m.content),
    ).toEqual(['old', 'committed', 'next']);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('streams the admitted context exactly once and cancels on early return', async () => {
    const { model, input } = setup([
      { type: 'text-delta', delta: 'first' },
      { type: 'text-delta', delta: 'second' },
      stop,
    ]);
    const stream = new DeepAgentService(model, [], checkpoints()).run(input);
    expect((await stream.next()).value).toEqual({ type: 'start' });
    expect((await stream.next()).value).toEqual({
      type: 'step-start',
      step: 1,
    });
    expect((await stream.next()).value).toEqual({
      type: 'text-delta',
      delta: 'first',
    });
    expect(model.streamStep).toHaveBeenCalledOnce();
    const [{ messages, signal, reference, tools }] =
      model.streamStep.mock.calls[0];
    expect(tools).toEqual([]);
    expect(messages).toEqual([
      ...(await input.loadHistory()),
      { role: 'user', content: input.question },
    ]);
    expect(reference).toEqual(input.reference);
    expect(signal.aborted).toBe(false);
    await stream.return();
    expect(signal.aborted).toBe(true);
  });

  it('rejects injected roles and incomplete history before a request', async () => {
    const { input, model, run } = setup();
    input.loadHistory = async () => [
      { role: 'system' as 'user', content: 'private' },
      { role: 'assistant', content: 'answer' },
    ];
    expect((await run()).at(-1)).toMatchObject({ type: 'error' });
    input.loadHistory = async () => [{ role: 'user', content: 'orphan' }];
    expect((await run()).at(-1)).toMatchObject({ type: 'error' });
    expect(model.streamStep).not.toHaveBeenCalled();
  });

  it('records a deadline even when the consumer closes a suspended stream', async () => {
    const { model, input } = setup([
      { type: 'text-delta', delta: 'first' },
      { type: 'text-delta', delta: 'second' },
      stop,
    ]);
    const stream = new DeepAgentService(model, [], checkpoints()).run(input);
    for await (const event of stream) {
      if (event.type !== 'text-delta') continue;
      await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
      expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
      break;
    }
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'timeout' }),
    );
  });

  it('discards calls if the model fails after a candidate finish', async () => {
    const { model, run, tool, execute } = setup();
    model.streamStep.mockImplementation(async function* () {
      yield call('a');
      yield tools;
      throw new Error('private provider response');
    });
    const events = await run(tool);
    expect(events.at(-1)).toEqual({ type: 'error', reason: 'upstream' });
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.stringify([events, log.mock.calls])).not.toContain('private');
  });

  it('waits for a complete step, executes in order and returns only matched structured results', async () => {
    const first = call('a', { key: 'private input' });
    const second = call('b');
    const { model, input, run, tool, execute } = setup([text, stop]);
    model.streamStep.mockImplementationOnce(async function* ({ signal }) {
      yield first;
      yield second;
      yield tools;
      await delay(25, signal);
    });
    execute.mockImplementationOnce(async (_, identity, signal) => {
      await delay(5, signal);
      return { value: 'private result', user: identity.userId };
    });
    const result = run(tool);
    await vi.advanceTimersByTimeAsync(24);
    expect(execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(execute).toHaveBeenCalledOnce();
    expect(model.streamStep).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5);
    const events = await result;
    expect(events).toEqual([
      { type: 'start' },
      { type: 'step-start', step: 1 },
      { type: 'tool-result', step: 1 },
      { type: 'tool-result', step: 1 },
      { type: 'step-start', step: 2 },
      text,
      stop,
    ]);
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    const [[one], [two]] = model.streamStep.mock.calls;
    expect(one.tools).toEqual([
      {
        name: tool.name,
        description: tool.description,
        inputSchema: expect.any(z.ZodObject),
      },
    ]);
    expect(one.reference).toEqual(input.reference);
    expect(two.reference).toEqual(input.reference);
    expect(one.messages).toEqual([
      ...(await input.loadHistory()),
      { role: 'user', content: input.question },
    ]);
    expect(two.messages).toEqual([
      ...one.messages,
      { role: 'assistant', content: [first, second] },
      ...[first, second].map(({ toolCallId, toolName }) => ({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolName,
            toolCallId,
            output: {
              type: 'text',
              value: JSON.stringify({
                value:
                  toolCallId === 'a' ? 'private result' : 'private result b',
                user: toolCallId === 'a' ? 42 : undefined,
              }),
            },
          },
        ],
      })),
    ]);
    expect(log).toHaveBeenCalledExactlyOnceWith({
      assistantId: 'attempt',
      steps: 2,
      stepMs: 25,
      toolMs: 5,
      durationMs: 30,
      reason: 'stop',
    });
  });

  it.each([
    ['partial call', [call('a')]],
    ['no answer', [stop]],
    ['blank answer', [{ type: 'text-delta', delta: ' ' }, stop]],
    ['missing finish', [text]],
    ['no calls', [text, tools]],
    ['wrong finish', [call('a'), stop]],
    ['extra event', [call('a'), tools, text]],
    ['duplicate finish', [text, stop, stop]],
  ] as [string, ModelStepEvent[]][])('fails safely on %s', async (_, parts) => {
    const { model, tool, run, execute } = setup(parts);
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'upstream',
    });
    expect(execute).not.toHaveBeenCalled();
    expect(model.streamStep).toHaveBeenCalledOnce();
  });

  it.each([
    ['unknown', call('b', {}, 'unknown'), 'tool-denied'],
    ['disabled', call('b', {}, 'disabled'), 'tool-denied'],
    ['unauthorized', call('b', {}, 'forbidden'), 'tool-denied'],
    ['write', call('b', {}, 'write'), 'tool-denied'],
    ['blank ID', call(' ', { key: 'b' }), 'tool-invalid'],
    ['long ID', call('b'.repeat(129)), 'tool-invalid'],
    ['missing argument', call('b', {}), 'tool-invalid'],
    ['extra argument', call('b', { key: 'b', admin: true }), 'tool-invalid'],
    ['wrong type', call('b', { key: 1 }), 'tool-invalid'],
    ['raw argument fragment', call('b', '{"key":'), 'upstream'],
    ['oversize UTF-8', call('b', { key: '中'.repeat(1400) }), 'tool-limit'],
    ['duplicate ID', call('a', { key: 'b' }), 'tool-duplicate'],
    ['duplicate input', call('b', { key: 'a' }), 'tool-duplicate'],
  ] as const)(
    'rejects the entire batch before execution on %s',
    async (_, next, reason) => {
      const { model, run, tool, execute } = setup([call('a'), next, tools]);
      const result = await run(
        tool,
        { ...tool, name: 'disabled', enabled: false },
        { ...tool, name: 'forbidden', authorize: () => false },
        { ...tool, name: 'write', readOnly: false as true },
      );
      expect(result.at(-1)).toEqual({ type: 'error', reason });
      expect(
        model.streamStep.mock.calls[0][0].tools.map((t) => t.name),
      ).toEqual(['lookup']);
      expect(execute).not.toHaveBeenCalled();
      expect(model.streamStep).toHaveBeenCalledOnce();
    },
  );

  it('runs without tools or system instructions if no tool is authorized', async () => {
    const { model, tool, run } = setup([text, stop]);
    expect((await run({ ...tool, authorize: () => false })).at(-1)).toEqual(
      stop,
    );
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(model.streamStep.mock.calls[0][0].tools).toEqual([]);
    expect(
      model.streamStep.mock.calls[0][0].messages.map((m) => m.role),
    ).toEqual(['user', 'assistant', 'user']);
  });

  it('rechecks authorization immediately before execution', async () => {
    const { run, tool, model, execute } = setup();
    model.streamStep.mockImplementation(async function* () {
      yield call('a');
      yield tools;
      tool.enabled = false;
    });
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-denied',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects replay on a later step of the same run', async () => {
    const { run, tool, execute } = setup(
      [call('a'), tools],
      [call('a'), tools],
    );
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-duplicate',
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('rejects calls after a no-progress budget has requested a final answer', async () => {
    const { run, model, tool, execute } = setup(
      ...['a', 'b', 'c', 'd'].map((id) => [call(id, { key: 'poll' }), tools]),
    );
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'step-limit',
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(model.streamStep).toHaveBeenCalledTimes(4);
    expect(model.streamStep.mock.calls[3][0].tools).toEqual([]);
  });

  it('closes a repeated batch with no progress even if completion order changes', async () => {
    const { run, model, tool, execute } = setup(
      ...['first', 'second', 'third'].map((id, index) => {
        const calls = [
          call(id + 'a', { key: 'a' }),
          call(id + 'b', { key: 'b' }),
        ];
        return [...(index === 1 ? calls.reverse() : calls), tools];
      }),
      [text, stop],
    );
    expect((await run(tool)).at(-1)).toEqual(stop);
    expect(execute).toHaveBeenCalledTimes(6);
    expect(model.streamStep.mock.calls[3][0].tools).toEqual([]);
  });

  it('polls with identical input while results make progress for twelve steps', async () => {
    const { run, model, tool, execute } = setup(
      ...Array.from({ length: 12 }, (_, i) => [
        call(`id-${i}`, { key: 'poll' }),
        tools,
      ]),
      [text, stop],
    );
    let progress = 0;
    execute.mockImplementation(async () => ({ value: 'v' + ++progress }));
    const events = await run(tool);
    expect(events.at(-2)).toEqual(text);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: 'finish', finishReason: 'stop' }),
    );
    expect(model.streamStep).toHaveBeenCalledTimes(13);
    expect(execute).toHaveBeenCalledTimes(12);
  });

  it('runs independent read-only tools in parallel and returns results by id', async () => {
    const { run, model, tool } = setup(
      [
        call('a', { key: 'a' }, 'lookup'),
        call('b', { key: 'b' }, 'second'),
        tools,
      ],
      [text, stop],
    );
    const second: AgentTool = {
      ...tool,
      name: 'second',
    };
    const starts: string[] = [];
    const lookup = vi.fn<AgentTool['execute']>();
    lookup.mockImplementation(async ({ key }, __, signal) => {
      starts.push('start:' + key);
      await delay(key === 'a' ? 20 : 5, signal);
      starts.push('end:' + key);
      return { value: 'result:' + key };
    });
    second.execute = lookup;
    tool.execute = lookup;
    const result = run(tool, second);
    await vi.advanceTimersByTimeAsync(20);
    const events = await result;
    expect(starts).toEqual(['start:a', 'start:b', 'end:b', 'end:a']);
    const lastTools = model.streamStep.mock.calls[1][0].messages;
    expect(JSON.stringify(lastTools)).toContain('result:a');
    expect(JSON.stringify(lastTools)).toContain('result:b');
    expect(JSON.stringify(lastTools).indexOf('result:a')).toBeLessThan(
      JSON.stringify(lastTools).indexOf('result:b'),
    );
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: 'finish', finishReason: 'stop' }),
    );
  });

  it('reserves a tool-free final answer when model tokens reach the budget', async () => {
    const { run, model, tool, execute, input } = setup([text, stop]);
    const usage = vi.fn();
    input.report = { usage, imagesUnsupported: vi.fn() };
    model.streamStep.mockImplementationOnce(async function* ({ report }) {
      report?.usage({ input: 512 * 1024, output: 1, total: 512 * 1024 + 1 });
      yield call('a');
      yield tools;
    });
    const events = await run(tool);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: 'finish', finishReason: 'stop' }),
    );
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    expect(model.streamStep.mock.calls[1][0].tools).toEqual([]);
    expect(usage).toHaveBeenCalledWith({
      input: 512 * 1024,
      output: 1,
      total: 512 * 1024 + 1,
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('checks the call budget across steps before starting a batch', async () => {
    const { run, tool, execute } = setup(
      [...Array.from('abcde', (id) => call(id)), tools],
      [...Array.from({ length: 124 }, (_, i) => call(`x${i}`)), tools],
    );
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-limit',
    });
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it('bounds accumulated tool data even for individual results below the limit', async () => {
    const { run, tool, model, execute } = setup(
      [
        ...Array.from({ length: 32 }, (_, i) =>
          call(`t${i}`, { key: `k${i}` }),
        ),
        tools,
      ],
      [text, stop],
    );
    execute.mockResolvedValue('a'.repeat(16382));
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-limit',
    });
    expect(execute).toHaveBeenCalledTimes(32);
    expect(model.streamStep).toHaveBeenCalledOnce();
  });

  it.each(['throw', 'blank', 'null', 'nonfinite'])(
    'never forwards a bad tool result (%s)',
    async (mode) => {
      const { model, run, tool, execute } = setup([call('a'), tools]);
      if (mode === 'throw')
        execute.mockRejectedValue(new Error('private failure'));
      if (mode === 'blank') execute.mockResolvedValue(' ');
      if (mode === 'null') execute.mockResolvedValue(null);
      if (mode === 'nonfinite') execute.mockResolvedValue(Infinity);
      const events = await run(tool);
      expect(events.at(-1)).toEqual({
        type: 'error',
        reason: 'tool-failed',
      });
      expect(JSON.stringify([events, log.mock.calls])).not.toContain('private');
      expect(model.streamStep).toHaveBeenCalledOnce();
    },
  );

  it('truncates an oversized result and allows a continuation with read_tool_page', async () => {
    const { model, run, tool, execute } = setup([text, stop]);
    model.streamStep
      .mockImplementationOnce(async function* () {
        yield call('a');
        yield tools;
      })
      .mockImplementationOnce(async function* ({ messages }) {
        const part = messages.at(-1);
        if (part?.role !== 'tool') throw Error('missing tool result');
        if (part.content[0].type !== 'tool-result') throw Error('missing pair');
        const output = part.content[0].output;
        if (output.type !== 'text') throw Error('missing page');
        const page = JSON.parse(output.value) as {
          data: { nextOffset: number };
        };
        yield call(
          'page',
          { callId: 'a', offset: page.data.nextOffset },
          'read_tool_page',
        );
        yield tools;
      });
    const huge = '文'.repeat(12000);
    execute.mockResolvedValue(huge);
    const events = await run(tool);
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: 'finish', finishReason: 'stop' }),
    );
    expect(model.streamStep).toHaveBeenCalledTimes(3);
    const firstTools = model.streamStep.mock.calls[0][0].tools;
    const secondTools = model.streamStep.mock.calls[1][0].tools;
    expect(JSON.stringify(firstTools)).not.toContain('read_tool_page');
    expect(JSON.stringify(secondTools)).toContain('read_tool_page');
    const visible = JSON.stringify(model.streamStep.mock.calls[1][0].messages);
    expect(visible).toContain('truncated');
    expect(visible).not.toContain(huge);
    expect(execute).toHaveBeenCalledOnce();
    const t3 = model.streamStep.mock.calls[2][0].messages;
    expect(JSON.stringify(t3.at(-1))).toContain('"toolCallId":"page"');
  });

  it('cancels a slow tool at its own deadline even when it ignores the signal', async () => {
    const { model, run, tool, execute } = setup([call('a'), tools]);
    execute.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 61_000));
      return 'late';
    });
    const result = run(tool);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await result).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-timeout',
    });
    expect(execute.mock.calls[0][2].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(model.streamStep).toHaveBeenCalledOnce();
  });

  it('shares the original deadline across model and tool work', async () => {
    const { model, run, tool, execute } = setup();
    model.streamStep
      .mockImplementationOnce(async function* ({ signal }) {
        await delay(TURN_TIMEOUT_MS - 5000, signal);
        yield call('a');
        yield tools;
      })
      .mockImplementationOnce(async function* ({ signal }) {
        await delay(4_000, signal);
        yield text;
        yield stop;
      });
    execute.mockImplementation(async (_, __, signal) => {
      await delay(3_000, signal);
      return 'result';
    });
    const result = run(tool);
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    expect((await result).at(-1)).toEqual({ type: 'error', reason: 'timeout' });
    expect(model.streamStep).toHaveBeenCalledTimes(2);
    expect(model.streamStep.mock.calls[1][0].signal.aborted).toBe(true);
  });

  it.each(['before', 'model', 'tool', 'after-tool'])(
    'does not request another step on cancellation (%s)',
    async (when) => {
      const { controller, model, input, tool, execute } = setup([
        call('a'),
        tools,
      ]);
      if (when === 'before') controller.abort();
      if (when === 'model')
        model.streamStep.mockImplementation(async function* ({ signal }) {
          await delay(1000, signal);
          yield text;
          yield stop;
        });
      if (when === 'tool')
        execute.mockImplementation(async (_, __, signal) => {
          await delay(1000, signal);
          return 'late';
        });
      const consume = async () => {
        const events: AgentEvent[] = [];
        for await (const event of new DeepAgentService(
          model,
          [tool],
          checkpoints(),
        ).run(input)) {
          events.push(event);
          if (when === 'after-tool' && event.type === 'tool-result')
            controller.abort();
        }
        return events;
      };
      const result = consume();
      await vi.advanceTimersByTimeAsync(1);
      controller.abort(new Error('private'));
      expect((await result).at(-1)).toEqual({ type: 'abort' });
      expect(model.streamStep).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(execute).toHaveBeenCalledTimes(
        when === 'tool' || when === 'after-tool' ? 1 : 0,
      );
    },
  );

  it('isolates overlapping users, model bindings, call IDs and results on one service', async () => {
    const { model, input, tool, execute } = setup();
    const other = {
      ...input,
      userId: 7,
      assistantId: 'another attempt',
      conversationId: 'other',
      question: 'other question',
      previousAssistantId: null,
      loadHistory: async () => [],
      reference: {
        ...input.reference,
        id: 'other-model',
        providerId: 'other-provider',
      },
      signal: new AbortController().signal,
    };
    model.streamStep.mockImplementation(async function* ({
      messages,
      reference,
    }) {
      if (messages.at(-1)?.role === 'user') {
        yield call('shared');
        yield tools;
      } else {
        yield { type: 'text-delta', delta: reference.id };
        yield stop;
      }
    });
    execute.mockImplementation(async (_, identity, signal) => {
      await delay(identity.userId, signal);
      return identity.conversationId;
    });
    const service = new DeepAgentService(model, [tool], checkpoints());
    const results = Promise.all([
      collect(service.run(input)),
      collect(service.run(other)),
    ]);
    await vi.advanceTimersByTimeAsync(42);
    const [a, b] = await results;
    expect(a.at(-2)).toMatchObject({ delta: input.reference.id });
    expect(b.at(-2)).toMatchObject({ delta: other.reference.id });
    for (const request of [input, other]) {
      const calls = model.streamStep.mock.calls.filter(
        ([step]) => step.reference.id === request.reference.id,
      );
      expect(calls).toHaveLength(2);
      const messages = calls[1][0].messages;
      expect(messages.slice(0, -2)).toEqual([
        ...(await request.loadHistory()),
        { role: 'user', content: request.question },
      ]);
      expect(messages.at(-1)).toMatchObject({
        role: 'tool',
        content: [
          { output: { value: JSON.stringify(request.conversationId) } },
        ],
      });
    }
  });

  it.each([
    'ls',
    'read_file',
    'write_file',
    'edit_file',
    'delete',
    'execute',
    'task',
    'write_todos',
    'web_search',
    'mcp',
    'glob',
    'grep',
    'skill',
  ])('rejects any hidden or undeclared %s call', async (name) => {
    const { model, tool, execute, run } = setup([
      call('forbidden', {}, name),
      tools,
    ]);
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-denied',
    });
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('stops the rest of a batch if its first execution fails', async () => {
    const { model, tool, execute, run } = setup([call('a'), call('b'), tools]);
    execute.mockRejectedValueOnce(new Error('private'));
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-failed',
    });
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not send results to another model step after revocation', async () => {
    const { model, tool, execute, run } = setup([call('a'), tools]);
    execute.mockImplementationOnce(async () => {
      tool.enabled = false;
      return 'private';
    });
    expect((await run(tool)).at(-1)).toEqual({
      type: 'error',
      reason: 'tool-denied',
    });
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps a custom abort reason out of events and logs after the first token', async () => {
    const { model, input, controller, execute, tool } = setup();
    model.streamStep.mockImplementationOnce(async function* ({ signal }) {
      yield text;
      await delay(1000, signal);
      yield call('late');
      yield tools;
    });
    const events: AgentEvent[] = [];
    for await (const event of new DeepAgentService(
      model,
      [tool],
      checkpoints(),
    ).run(input)) {
      events.push(event);
      if (event.type === 'text-delta')
        controller.abort(new Error('private disconnect detail'));
    }
    expect(events).toEqual([
      { type: 'start' },
      { type: 'step-start', step: 1 },
      text,
      { type: 'abort' },
    ]);
    expect(model.streamStep).toHaveBeenCalledOnce();
    expect(model.streamStep.mock.calls[0][0].signal.aborted).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: 'abort' }),
    );
    expect(JSON.stringify([events, log.mock.calls])).not.toContain('private');
  });

  it.each([
    'LANGCHAIN_VERBOSE',
    'LANGSMITH_TRACING',
    'LANGSMITH_TRACING_V2',
    'LANGCHAIN_TRACING',
    'LANGCHAIN_TRACING_V2',
  ])('fails closed when %s would disclose data', async (key) => {
    const { model, run } = setup([text, stop]);
    vi.stubEnv(key, 'true');
    try {
      expect((await run()).at(-1)).toEqual({
        type: 'error',
        reason: 'unavailable',
      });
      expect(model.streamStep).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('recovery', () => {
    const prefix = { type: 'text-delta', delta: 'prefix ' } as const;
    const suffix = { type: 'text-delta', delta: 'suffix' } as const;

    function recovery(calls = 0, content: string = prefix.delta) {
      return {
        beforeModel: vi.fn().mockResolvedValue(undefined),
        beforeTools: vi.fn().mockResolvedValue(undefined),
        resume: {
          content,
          calls,
          verifyResumeCalls: vi.fn().mockResolvedValue(undefined),
        },
      };
    }

    it('starts from the original question if no graph work has been dispatched', async () => {
      const { input, run, model } = setup([text, stop]);
      input.recovery = recovery(0, '');
      expect((await run()).at(-1)).toEqual(stop);
      expect(model.streamStep).toHaveBeenCalledOnce();
      expect(input.recovery.resume!.verifyResumeCalls).toHaveBeenCalledWith(
        [],
        expect.any(AbortSignal),
      );
    });

    it.each(
      [
        [suffix],
        [
          { ...prefix, delta: 'pre' },
          { ...prefix, delta: 'fix suffix' },
        ],
      ].map((chunks) => ({ chunks })),
    )(
      'publishes only the missing suffix and skips a finished graph ($chunks)',
      async ({ chunks }) => {
        const { input, run, model } = setup([prefix], [...chunks, stop]);
        const partial = await run();
        expect(partial.at(-1)).toEqual({ type: 'error', reason: 'upstream' });
        expect(partial.filter((e) => e.type === 'text-delta')).toEqual([
          prefix,
        ]);
        for (const expectedModelCalls of [1, 0]) {
          input.recovery = recovery();
          const events = await run();
          expect(events.filter((e) => e.type === 'text-delta')).toEqual([
            suffix,
          ]);
          expect(events.at(-1)).toEqual(stop);
          expect(input.recovery.beforeModel).toHaveBeenCalledTimes(
            expectedModelCalls,
          );
          expect(input.recovery.beforeTools).not.toHaveBeenCalled();
        }
        expect(model.streamStep).toHaveBeenCalledTimes(2);
        expect(model.streamStep.mock.calls[1][0].messages).toContainEqual({
          role: 'assistant',
          content: prefix.delta,
        });
      },
    );

    it('resumes a multi-step turn after a tool without dispatching it again', async () => {
      const { input, run, model, tool, execute, saver } = setup(
        [call('first'), tools],
        [prefix],
      );
      const streamed = model.streamStep.getMockImplementation()!;
      input.report = { usage: vi.fn(), imagesUnsupported: vi.fn() };
      model.streamStep.mockImplementation(async function* (step) {
        step.report?.usage({ input: 10, output: 5, total: 15 });
        yield* streamed(step);
      });
      const calls: number[] = [];
      const recorded: { tokens: number; bytes: number }[] = [];
      const beforeModel = vi.fn(
        async (count: number, usage: { tokens: number; bytes: number }) => {
          calls.push(count);
          recorded.push({ ...usage });
        },
      );
      input.recovery = {
        beforeModel,
        beforeTools: vi.fn(async () => {}),
      };
      const first = await run(tool);
      expect(first.at(-1)).toEqual({ type: 'error', reason: 'upstream' });
      expect(execute).toHaveBeenCalledOnce();
      expect(calls).toEqual([0, 1]);
      expect(recorded[0]).toEqual({ tokens: 0, bytes: 0 });
      expect(recorded[1].tokens).toBe(15);
      expect(recorded[1].bytes).toBeGreaterThan(0);
      expect(input.recovery.beforeTools).toHaveBeenCalledOnce();

      const verifyResumeCalls = vi.fn(
        async (_calls: readonly unknown[], _signal: AbortSignal) => {},
      );
      input.recovery = {
        beforeModel,
        beforeTools: vi.fn(async () => {}),
        resume: {
          content: 'prefix ',
          calls: 1,
          budget: recorded[1],
          verifyResumeCalls,
        },
      };
      model.streamStep.mockImplementationOnce(async function* () {
        yield suffix;
        yield stop;
      });
      const events = await collect(
        new DeepAgentService(model, [tool], checkpoints(saver)).run(input),
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(verifyResumeCalls).toHaveBeenCalledOnce();
      expect(recorded[2]).toEqual(recorded[1]);
      expect(verifyResumeCalls.mock.calls[0][0]).toEqual([
        {
          name: 'lookup',
          callId: 'first',
          args: { key: 'first' },
          result: JSON.stringify({ value: 'private result first' }),
        },
      ]);
      expect(verifyResumeCalls.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
      expect(events.filter((e) => e.type === 'text-delta')).toEqual([suffix]);
      expect(events.at(-1)).toEqual(stop);
    });

    it('does not dispatch a batch when the durable tool fence fails', async () => {
      const { input, run, model, tool, execute } = setup([call('a'), tools]);
      input.recovery = {
        beforeModel: vi.fn().mockResolvedValue(undefined),
        beforeTools: vi.fn().mockRejectedValue(new Error('rejected')),
      };
      const events = await run(tool);
      expect(events.at(-1)).toMatchObject({ type: 'error' });
      expect(execute).not.toHaveBeenCalled();
      expect(model.streamStep).toHaveBeenCalledOnce();
    });

    it('keeps the verified first excerpt but discards unverified cached pages after restart', async () => {
      const { input, run, tool, model, execute } = setup(
        [call('large'), tools],
        [call('page', { callId: 'large', offset: 0 }, 'read_tool_page'), tools],
        [],
        [text, stop],
      );
      execute.mockResolvedValue('a'.repeat(20_000));
      expect((await run(tool)).at(-1)?.type).toBe('error');
      input.recovery = recovery(2, '');
      expect((await run(tool)).at(-1)).toEqual(stop);
      const request = model.streamStep.mock.calls[3][0];
      expect(request.tools.map((t) => t.name)).not.toContain('read_tool_page');
      expect(JSON.stringify(request.messages)).toContain('a'.repeat(128));
      expect(JSON.stringify(request.messages.at(-1))).toContain(
        'cache expired',
      );
      expect(JSON.stringify(request.messages.at(-1))).not.toContain(
        'a'.repeat(128),
      );
      expect(execute).toHaveBeenCalledOnce();
    });

    it.each(['revoked', 'wrong-count', 'wrong-prefix', 'wrong-question'])(
      'does not call the model after an invalid recovery (%s)',
      async (failure) => {
        const { input, run, model, tool, execute } = setup(
          [{ ...prefix, delta: 'start' }, call('first'), tools],
          [prefix],
        );
        expect((await run(tool)).at(-1)?.type).toBe('error');
        const hooks = recovery(
          failure === 'wrong-count' ? 0 : 1,
          failure === 'wrong-prefix' ? 'wrong' : 'start' + prefix.delta,
        );
        if (failure === 'revoked')
          hooks.resume.verifyResumeCalls.mockRejectedValue(new Error('denied'));
        if (failure === 'wrong-question') input.question = 'other';
        model.streamStep.mockClear();
        input.recovery = hooks;
        const events = await run(tool);
        expect(events.at(-1)).toEqual({ type: 'error', reason: 'tool-denied' });
        expect(model.streamStep).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledOnce();
        if (failure === 'revoked')
          expect(hooks.resume.verifyResumeCalls).toHaveBeenCalledOnce();
      },
    );
  });

  describe('turn files', () => {
    const textId = '00000000-0000-4000-8000-000000000001';
    const imageId = '00000000-0000-4000-8000-000000000002';
    const textBody = 'PRIVATE-TEXT-BODY';
    const imagePng = Buffer.from('fake-png');
    const fileCalls = [
      {
        name: 'read_chat_file',
        callId: 'read-text',
        args: { fileId: textId },
        result: REDACTED_TOOL_RESULT,
      },
      {
        name: 'create_chat_file',
        callId: 'draft',
        args: { name: 'draft.txt', content: 'PRIVATE-CONTENT' },
        result: REDACTED_TOOL_RESULT,
      },
    ];
    beforeEach(() => {
      const files: TurnFile[] = [
        {
          id: textId,
          name: 'notes.txt',
          kind: 'text',
          sizeBytes: textBody.length,
          source: 'uploaded',
        },
        {
          id: imageId,
          name: 'photo.png',
          kind: 'image',
          sizeBytes: imagePng.length,
          source: 'uploaded',
        },
      ];
      vi.spyOn(TurnCatalog.prototype, 'page').mockResolvedValue({
        files,
        next: null,
      });
      vi.spyOn(TurnCatalog.prototype, 'check').mockResolvedValue({
        protected: false,
      });
      vi.spyOn(TurnCatalog.prototype, 'load').mockImplementation(
        async (fileId) =>
          fileId === textId
            ? { kind: 'text', name: 'notes.txt', text: textBody }
            : {
                kind: 'image',
                name: 'photo.png',
                data: `data:image/png;base64,${imagePng.toString('base64')}`,
              },
      );
    });
    const filesFor = (signal: AbortSignal) =>
      createTurnFiles(
        {} as Parameters<typeof createTurnFiles>[0],
        {} as Parameters<typeof createTurnFiles>[1],
        { userId: 42, conversationId: 'conversation', assistantId: 'attempt' },
        signal,
      );
    const stored = async (saver: MemorySaver) => {
      const tuples = [];
      for await (const tuple of saver.list({})) tuples.push(tuple);
      return JSON.stringify(tuples);
    };

    it('keeps file text and computer results in one turn', async () => {
      const { input, run, model } = setup(
        [call('read-text', { fileId: textId }, 'read_chat_file'), tools],
        [
          call('window', { app: 'Demo', action: 'windows' }, 'computer_use'),
          tools,
        ],
        [text, stop],
      );
      input.activities = true;
      input.files = await filesFor(input.signal);
      input.computer = createComputerTurn(input, async () => ({
        ok: true,
        text: 'window result',
      }));
      expect((await run()).at(-1)).toEqual(stop);
      const messages = JSON.stringify(
        model.streamStep.mock.calls[2][0].messages,
      );
      expect(messages).toContain(textBody);
      expect(messages).toContain('window result');
      expect(messages).not.toContain('REDACTED_TOOL_RESULT');
    });

    it('augments only the current message and keeps file output out of checkpoints', async () => {
      const { input, run, model, saver } = setup(
        [
          call('read-text', { fileId: textId }, 'read_chat_file'),
          call('read-image', { fileId: imageId }, 'read_chat_file'),
          tools,
        ],
        [text, stop],
        [text, stop],
      );
      input.activities = true;
      input.files = await filesFor(input.signal);
      expect((await run()).at(-1)).toEqual(stop);
      const firstMessages = model.streamStep.mock.calls[0][0].messages;
      const firstText = JSON.stringify(firstMessages);
      expect(firstText).toContain('notes.txt');
      expect(firstText).toContain('photo.png');
      expect(firstText).not.toContain(textBody);
      expect(firstMessages.at(-1)?.role).toBe('user');
      expect(typeof firstMessages.at(-1)?.content).toBe('string');
      const secondMessages = model.streamStep.mock.calls[1][0].messages;
      const secondText = JSON.stringify(secondMessages);
      expect(secondMessages.at(-1)).toMatchObject({
        role: 'user',
        content: [
          { type: 'text' },
          { type: 'image', mediaType: 'image/png', image: imagePng },
        ],
      });
      expect(secondText).toContain(textBody);
      const checkpoints = await stored(saver);
      expect(checkpoints).toContain('redacted');
      expect(checkpoints).not.toContain(textBody);
      expect(checkpoints).not.toContain('notes.txt');
      expect(checkpoints).not.toContain('photo.png');
      expect(checkpoints).not.toContain(JSON.stringify(imagePng));
      input.previousAssistantId = input.assistantId;
      input.assistantId = 'next';
      input.files = undefined;
      expect((await run()).at(-1)).toEqual(stop);
      const later = model.streamStep.mock.calls[2][0];
      expect(later.tools.map((t) => t.name)).toEqual([]);
      const laterText = JSON.stringify(later.messages);
      expect(laterText).not.toContain('read_chat_file');
      expect(laterText).not.toContain(textBody);
      expect(laterText).not.toContain('notes.txt');
    });

    it('rejects a workspace from a different conversation before revealing its catalog', async () => {
      const { input, run, model } = setup([text, stop]);
      input.files = await filesFor(input.signal);
      input.conversationId = 'other';
      expect((await run()).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(model.streamStep).not.toHaveBeenCalled();
    });

    it('accepts a file-only stop after an actual draft, never after an empty response alone', async () => {
      const { input, run, model, saver } = setup(
        [
          call(
            'file',
            { name: 'export.csv', content: 'id,title' },
            'create_chat_file',
          ),
          tools,
        ],
        [stop],
      );
      input.files = await filesFor(input.signal);
      expect((await run()).at(-1)).toEqual(stop);
      expect(
        model.streamStep.mock.calls[0][0].hasGeneratedFile,
      ).toBeUndefined();
      expect(model.streamStep.mock.calls[1][0].hasGeneratedFile).toBe(true);
      expect(input.files.drafts()).toMatchObject([{ name: 'export.csv' }]);
      expect(await stored(saver)).toContain('artifactOnly');
      const blank = setup([stop]);
      blank.input.files = await filesFor(blank.input.signal);
      expect((await blank.run()).at(-1)).toMatchObject({ type: 'error' });
    });

    it('only runs a trusted create tool for large input while keeping 4KiB for others', async () => {
      const large = { name: 'big.txt', content: 'a'.repeat(5000) };
      const { input, run, model } = setup(
        [call('big', large, 'create_chat_file'), tools],
        [text, stop],
      );
      input.files = await filesFor(input.signal);
      expect((await run()).at(-1)).toEqual(stop);
      expect(model.streamStep).toHaveBeenCalledTimes(2);
      expect(input.files.drafts()).toEqual([
        { kind: 'text', name: 'big.txt', text: 'a'.repeat(5000) },
      ]);

      const forged = input.files.tools.find(
        (t) => t.name === 'create_chat_file',
      )!;
      const next = setup([call('forged', large, 'create_chat_file'), tools]);
      expect((await next.run(forged)).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(next.model.streamStep).not.toHaveBeenCalled();

      const small = setup([
        call('r1', { fileId: 'x'.repeat(5000) }, 'read_chat_file'),
        tools,
      ]);
      small.input.files = await filesFor(small.input.signal);
      expect((await small.run()).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-limit',
      });
    });

    it('restores only verified file calls and their redaction after interruption', async () => {
      const initial = setup(
        [
          { type: 'text-delta', delta: 'prefix ' },
          ...fileCalls.map(({ callId, args, name }) =>
            call(callId, args, name),
          ),
          tools,
        ],
        [],
      );
      initial.input.activities = true;
      const first = await filesFor(initial.input.signal);
      initial.input.files = first;
      expect((await initial.run()).at(-1)?.type).toBe('error');
      expect(first.drafts()).toEqual([
        { kind: 'text', name: 'draft.txt', text: 'PRIVATE-CONTENT' },
      ]);
      const restored = await filesFor(initial.input.signal);
      const restore = vi.spyOn(restored, 'restore');
      const execute = restored.tools.map((tool) => vi.spyOn(tool, 'execute'));
      const verifyResumeCalls = vi.fn(async () => {});
      initial.model.streamStep.mockImplementationOnce(async function* () {
        yield { type: 'text-delta', delta: 'suffix' };
        yield stop;
      });
      initial.input.files = restored;
      initial.input.recovery = {
        beforeModel: vi.fn().mockResolvedValue(undefined),
        beforeTools: vi.fn().mockResolvedValue(undefined),
        resume: { content: 'prefix ', calls: 2, verifyResumeCalls },
      };
      const events = await initial.run();
      expect(events.at(-1)).toEqual(stop);
      expect(restore).toHaveBeenCalledOnce();
      expect(verifyResumeCalls).toHaveBeenCalledOnce();
      expect(verifyResumeCalls).toHaveBeenCalledBefore(restore);
      expect(restore.mock.calls[0][0]).toEqual(fileCalls);
      for (const spy of execute) expect(spy).not.toHaveBeenCalled();
      expect(restored.drafts()).toEqual([
        { kind: 'text', name: 'draft.txt', text: 'PRIVATE-CONTENT' },
      ]);
    });
  });

  it('runs two native subagents concurrently on the parent graph and publishes only the parent summary', async () => {
    const { input, run, model } = setup();
    Object.assign(input, { persistSummary: true, activities: true, subagents: true });
    vi.useRealTimers();
    const realSetTimeout = setTimeout;
    const children: unknown[] = [];
    let active = 0;
    let maxActive = 0;
    let phase = 0;
    let parent = '';
    try {
      model.streamStep.mockImplementation(async function* ({ tools: decl, messages }) {
        if (decl.length === 0) {
          children.push(messages);
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => realSetTimeout(resolve, 25));
          active--;
          const last = (messages.at(-1) as { content?: unknown } | undefined)?.content;
          yield {
            type: 'text-delta' as const,
            delta: last === '检查数量' ? 'BLUE-7' : 'GREEN-8',
          };
          yield stop;
          return;
        }
        if (phase++ === 0) {
          yield call(
            'childA',
            { description: '检查数量', subagent_type: 'analyst' },
            'task',
          );
          yield call(
            'childB',
            { description: '复核结果', subagent_type: 'reviewer' },
            'task',
          );
          yield tools;
          return;
        }
        parent = JSON.stringify(messages);
        yield { type: 'text-delta', delta: '已汇总' };
        yield stop;
      });
      const events = await run();
      expect(events.at(-1)).toEqual(stop);
      expect(events.filter((e) => e.type === 'text-delta')).toEqual([
        { type: 'text-delta', delta: '已汇总' },
      ]);
      expect(children).toHaveLength(2);
      for (const child of children) {
        const childText = JSON.stringify(child);
        expect(childText).not.toMatch(/private question|previous|answer/);
      }
      expect(maxActive).toBe(2);
      expect(parent).toContain('BLUE-7');
      expect(parent).toContain('GREEN-8');
      const activities = events.filter(
        (e): e is Extract<AgentEvent, { type: 'activity' }> =>
          e.type === 'activity' && e.part.data.kind === 'subagent',
      );
      const ids = new Set(activities.map((e) => e.part.id));
      expect(ids.size).toBe(2);
      for (const id of ids) {
        const mine = activities
          .filter((e) => e.part.id === id)
          .map((e) => e.part.data);
        expect(mine.map((d) => d.status)).toEqual(['running', 'completed']);
        const done = mine[1];
        if (done?.kind !== 'subagent') throw new Error('unexpected activity');
        expect({ [done.agent]: done.result }).toEqual(
          done.agent === 'analyst' ? { analyst: 'BLUE-7' } : { reviewer: 'GREEN-8' },
        );
      }
    } finally {
      vi.useFakeTimers();
    }
  });

  describe('computer use', () => {
    const png = 'iVBORw0KGgo=';
    const action = (id: string, input: unknown) =>
      call(id, input, 'computer_use');
    const secrets = [
      'SecretApp',
      'windowId',
      'w1',
      'private window title',
      'private screenshot caption',
      png,
    ];

    it('shows only a public activity and transient screenshot, never checkpoints or later turns', async () => {
      const { input, run, model, saver } = setup(
        [action('windows', { action: 'windows', app: 'SecretApp' }), tools],
        [
          action('shot', {
            action: 'screenshot',
            app: 'SecretApp',
            windowId: 'w1',
          }),
          tools,
        ],
        [text, stop],
        [text, stop],
      );
      input.activities = true;
      const invoke = vi
        .fn<
          (
            action: CloudComputerAction,
            signal: AbortSignal,
          ) => Promise<CloudComputerResult>
        >()
        .mockResolvedValue({ ok: false, text: '' })
        .mockResolvedValueOnce({ ok: true, text: 'private window title' })
        .mockResolvedValueOnce({
          ok: true,
          text: 'private screenshot caption',
          image: { mimeType: 'image/png', data: png },
        });
      input.computer = createComputerTurn(input, invoke);
      const events = await run();
      expect(events.at(-1)).toEqual(stop);
      expect(invoke.mock.calls.map(([a]) => a.action)).toEqual([
        'windows',
        'screenshot',
      ]);
      const activities = events.filter(
        (e): e is Extract<AgentEvent, { type: 'activity' }> =>
          e.type === 'activity',
      );
      expect(
        activities.map((e) => [
          e.part.data.kind,
          'name' in e.part.data ? e.part.data.name : undefined,
          e.part.data.status,
        ]),
      ).toEqual([
        ['tool', '操作电脑', 'running'],
        ['tool', '操作电脑', 'completed'],
        ['tool', '操作电脑', 'running'],
        ['tool', '操作电脑', 'completed'],
      ]);
      for (const { part } of activities)
        expect(JSON.stringify(part)).not.toMatch(
          /SecretApp|windowId|w1|private|iVBOR/,
        );
      const publicEvents = JSON.stringify(
        events.filter((e) => e.type !== 'activity'),
      );
      for (const secret of secrets) expect(publicEvents).not.toContain(secret);
      const second = JSON.stringify(model.streamStep.mock.calls[1][0].messages);
      expect(second).toContain('private window title');
      expect(second).toContain('SecretApp');
      const third = model.streamStep.mock.calls[2][0].messages;
      const thirdText = JSON.stringify(third);
      expect(thirdText).toContain('private window title');
      expect(thirdText).toContain('private screenshot caption');
      expect(thirdText).toContain('w1');
      expect(third.at(-1)).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: expect.any(String) },
          {
            type: 'image',
            mediaType: 'image/png',
            image: Buffer.from(png, 'base64'),
          },
        ],
      });
      expect(thirdText).not.toContain(png);
      expect(
        await saver
          .list({ configurable: { thread_id: 'best:42:conversation' } })
          .next(),
      ).toMatchObject({ done: true });
      input.computer = undefined;
      input.assistantId = 'next';
      input.previousAssistantId = 'attempt';
      input.question = 'next question';
      input.signal = new AbortController().signal;
      input.loadHistory = vi.fn<AgentInput['loadHistory']>().mockResolvedValue([
        { role: 'user', content: 'private question' },
        { role: 'assistant', content: text.delta },
      ]);
      expect((await run()).at(-1)).toEqual(stop);
      expect(input.loadHistory).toHaveBeenCalledOnce();
      const next = model.streamStep.mock.calls[3][0].messages;
      expect(next).toEqual([
        { role: 'user', content: 'private question' },
        { role: 'assistant', content: text.delta },
        { role: 'user', content: 'next question' },
      ]);
      const nextText = JSON.stringify(next);
      expect(nextText).not.toContain('tool-call');
      for (const secret of ['computer_use', 'tool-result', ...secrets])
        expect(nextText).not.toContain(secret);
    });

    it('refuses forged tools, missing activity mode, and mismatched identity', async () => {
      const forged = setup([text, stop]);
      const execute = vi.fn<AgentTool['execute']>();
      const fake: AgentTool = { ...forged.tool, name: 'computer_use', execute };
      forged.input.activities = true;
      forged.input.computer = createComputerTurn(forged.input, vi.fn());
      expect((await forged.run(fake)).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(execute).not.toHaveBeenCalled();
      expect(forged.model.streamStep).not.toHaveBeenCalled();

      const inactive = setup([text, stop]);
      const invoke = vi.fn();
      inactive.input.computer = createComputerTurn(inactive.input, invoke);
      expect((await inactive.run()).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(inactive.model.streamStep).not.toHaveBeenCalled();

      const other = setup([text, stop]);
      other.input.activities = true;
      other.input.computer = createComputerTurn(
        { ...other.input, userId: 7 },
        invoke,
      );
      expect((await other.run()).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-denied',
      });
      expect(other.model.streamStep).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('rejects an invalid action before invoking the computer', async () => {
      const { input, run, model } = setup([
        action('shot', { action: 'screenshot', app: 'SecretApp' }),
        tools,
      ]);
      input.activities = true;
      const invoke = vi.fn();
      input.computer = createComputerTurn(input, invoke);
      expect((await run()).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-invalid',
      });
      expect(invoke).not.toHaveBeenCalled();
      expect(model.streamStep).toHaveBeenCalledOnce();
    });

    it('times out a computer action after 90 seconds', async () => {
      const { input, run, model } = setup([
        action('slow', { action: 'windows', app: 'Demo' }),
        tools,
      ]);
      input.activities = true;
      const invoke = vi.fn(
        async (_args: CloudComputerAction, signal: AbortSignal) => {
          await delay(91_000, signal);
          return { ok: true, text: 'late' };
        },
      );
      input.computer = createComputerTurn(input, invoke);
      const result = run();
      await vi.advanceTimersByTimeAsync(89_999);
      expect(invoke.mock.calls[0][1].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect((await result).at(-1)).toEqual({
        type: 'error',
        reason: 'tool-timeout',
      });
      expect(invoke.mock.calls[0][1].aborted).toBe(true);
      expect(model.streamStep).toHaveBeenCalledOnce();
    });

    it('aborts the computer action when the signal is aborted', async () => {
      const { input, run, model, controller } = setup([
        action('x', { action: 'windows', app: 'Demo' }),
        tools,
      ]);
      const invoke = vi.fn(
        async (_args: CloudComputerAction, _signal: AbortSignal) => {
          controller.abort();
          return { ok: true, text: 'should not arrive' };
        },
      );
      input.activities = true;
      input.computer = createComputerTurn(input, invoke);
      const result = await run();
      expect(result.at(-1)).toEqual({ type: 'abort' });
      expect(invoke).toHaveBeenCalledOnce();
      expect(invoke.mock.calls[0][1].aborted).toBe(true);
      expect(model.streamStep).toHaveBeenCalledOnce();
    });
  });
});

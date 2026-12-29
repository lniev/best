import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { text } from 'node:stream/consumers';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { ModelMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { BoundChatModel } from '../../../../../src/modules/agent/model/bound-chat-model.js';
import {
  sourceStamp,
  SummaryStore,
} from '../../../../../src/modules/agent/model/summary-store.js';
import type { RestoredTurn } from '../../../../../src/modules/agent/runtime/conversation-state.js';
import {
  fitModelContext,
  historyTokenBudget,
} from '../../../../../src/modules/agent/model/context-window.js';
import {
  ModelError,
  ModelService,
} from '../../../../../src/modules/agent/model/model.service.js';

const binding = {
  id: '00000000-0000-4000-8000-000000000001',
  modelKey: 'synthetic-bind',
  providerId: 'deepseek',
  maxOutputTokens: 96,
};
const lookup = {
  name: 'read_internal',
  description: 'Synthetic read only',
  inputSchema: z.strictObject({ query: z.string() }),
};
const key = 'synthetic-local-token';
const question = new HumanMessage('baseline question 基线问题');
const headers = { 'Content-Type': 'text/event-stream' };
const done = 'data: [DONE]\n\n';

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  const choices = [{ index: 0, delta, finish_reason: finish }];
  return 'data: ' + JSON.stringify({ choices }) + '\n\n';
}
function args(input: string, id?: string, index = 0) {
  return chunk({
    tool_calls: [
      {
        index,
        id,
        type: 'function',
        function: { name: id ? lookup.name : undefined, arguments: input },
      },
    ],
  });
}
const stop = chunk({}, 'stop');
const finishCalls = chunk({}, 'tool_calls');
const call = args('{"query":"test"}', 'c1');
const answer = chunk({ content: 'visible' });

describe('BoundChatModel', () => {
  let server: ReturnType<typeof createServer>;
  let run: AbortController;
  let requests: number;
  let maxRequests: number;
  let service: ModelService;
  let model: BoundChatModel;
  beforeEach(async () => {
    requests = 0;
    maxRequests = 1;
    run = new AbortController();
    server = createServer(() => {
      requests++;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    vi.stubEnv(
      'DEEPSEEK_BASE_URL',
      'http://127.0.0.1:' + address.port + '/local/v1/',
    );
    vi.stubEnv('DEEPSEEK_API_KEY', key);
    vi.stubEnv('MODEL_PROVIDERS_JSON', undefined);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    service = new ModelService();
    model = new BoundChatModel(service, binding, [lookup], run.signal);
  });

  afterEach(async () => {
    run.abort();
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    vi.unstubAllEnvs();
    const logs =
      vi.mocked(console.warn).mock.calls.length +
      vi.mocked(console.error).mock.calls.length;
    vi.restoreAllMocks();
    expect(logs).toBe(0);
    expect(requests).toBeLessThanOrEqual(maxRequests);
  });

  async function receive(modelKey = binding.modelKey) {
    const [req, res] = (await once(server, 'request')) as [
      IncomingMessage,
      ServerResponse,
    ];
    const closed = once(res, 'close');
    expect(req.url).toBe('/local/v1/chat/completions');
    expect(req.method).toBe('POST');
    expect(req.headers.authorization === 'Bearer ' + key).toBe(true);
    const body = JSON.parse(await text(req));
    expect(body).toMatchObject({
      model: modelKey,
      max_tokens: 96,
      stream: true,
    });
    return { body, res, closed };
  }

  it('keeps the summary stream private and sends the middle decision to the next model request', async () => {
    maxRequests = 2;
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      JSON.stringify({ 'deepseek/synthetic-bind': 4096 }),
    );
    const refresh = vi.fn(async () => {});
    const bound = new BoundChatModel(service, binding, [lookup], run.signal, {
      questionId: 'current',
      refreshHistory: refresh,
    });
    const first = receive();
    const result = bound.invoke([
      new HumanMessage('x'.repeat(2800) + '只准 PostgreSQL' + 'y'.repeat(2800)),
      new AIMessage('收到'),
      new HumanMessage({
        id: 'current',
        content: '最新问题' + 'z'.repeat(5200),
      }),
    ]);
    const aux = await first;
    expect(aux.body.tools).toBeUndefined();
    expect(aux.body.thinking).toEqual({ type: 'disabled' });
    expect(aux.body.messages[1].content).toContain('只准 PostgreSQL');
    expect(aux.body.messages[1].content).not.toContain('最新问题');
    const second = receive();
    aux.res.writeHead(200, headers).end(
      chunk({
        content: JSON.stringify({
          goal: '',
          decisions: '',
          constraints: '只准 PostgreSQL',
          progress: '',
          pending: '',
        }),
      }) +
        stop +
        done,
    );
    const main = await second;
    expect(main.body.tools).toHaveLength(1);
    expect(main.body.messages[0].role).toBe('user');
    expect(main.body.messages[0].content).toContain(
      '约束与禁止项：只准 PostgreSQL',
    );
    expect(main.body.messages[1].content).toContain('最新问题');
    expect(refresh).toHaveBeenCalledTimes(2);
    main.res.writeHead(200, headers).end(answer + stop + done);
    expect((await result).content).toBe('visible');
  });

  it('preserves the binding, roles and first public delta before EOF without tools', async () => {
    const reference = { ...binding };
    const bound = new BoundChatModel(service, reference, [], run.signal);
    reference.modelKey = 'another-model';
    const arrived = receive();
    const stream = bound.stream([
      new SystemMessage('S'),
      new HumanMessage('u1'),
      new AIMessage('a1'),
      question,
    ]);
    const { body, res } = await arrived;
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body.messages).toEqual([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: question.content },
    ]);
    res
      .writeHead(200, headers)
      .write(chunk({ reasoning_content: 'private' }) + answer);
    const iterator = await stream;
    expect((await iterator.next()).value.content).toBe('visible');
    expect(res.writableEnded).toBe(false);
    res.end(stop + done);
    expect((await iterator.next()).value).toMatchObject({
      content: '',
      response_metadata: { finish_reason: 'stop' },
    });
    expect((await iterator.next()).done).toBe(true);
  });

  it('binds only original declarations and forwards complete interleaved calls and correlated JSON results', async () => {
    maxRequests = 2;
    const bound = model.bindTools([
      { name: lookup.name, description: 'ignore', schema: z.object({}) },
    ]);
    const first = receive();
    const response = bound.invoke([question]);
    const { body, res } = await first;
    expect(body.tools).toMatchObject([
      {
        type: 'function',
        function: {
          name: lookup.name,
          description: lookup.description,
          parameters: {
            properties: { query: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
    ]);
    res
      .writeHead(200, headers)
      .write(
        chunk({ reasoning: 'private' }) +
          args('{"query":"inter', 'c1') +
          args('{"query":', 'c2', 1),
      );
    res.end(
      args('"b"}', undefined, 1) + args('nal_arg_1"}') + finishCalls + done,
    );
    const message = await response;
    expect(message.content).toBe('');
    expect(message.tool_calls).toEqual([
      {
        type: 'tool_call',
        name: lookup.name,
        id: 'c1',
        args: { query: 'internal_arg_1' },
      },
      { type: 'tool_call', name: lookup.name, id: 'c2', args: { query: 'b' } },
    ]);
    expect(message.response_metadata.finish_reason).toBe('tool_calls');
    expect(requests).toBe(1);
    const second = receive();
    const results = ['c2', 'c1'].map(
      (id) =>
        new ToolMessage({
          tool_call_id: id,
          name: lookup.name,
          content: JSON.stringify({ id, record: 'non-public' }),
        }),
    );
    const final = bound.stream([question, message, ...results]);
    const next = await second;
    expect(next.body.messages).toEqual([
      { role: 'user', content: question.content },
      {
        role: 'assistant',
        content: null,
        tool_calls: message.tool_calls?.map(({ id, name, args }) => ({
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        })),
      },
      ...results.map(({ tool_call_id, content }) => ({
        role: 'tool',
        tool_call_id,
        content,
      })),
    ]);
    next.res
      .writeHead(200, headers)
      .write(chunk({ reasoning: 'private' }) + answer);
    const iterator = await final;
    expect((await iterator.next()).value.content).toBe('visible');
    next.res.end(stop + done);
    expect((await iterator.next()).value.response_metadata.finish_reason).toBe(
      'stop',
    );
    expect((await iterator.next()).done).toBe(true);
    expect(requests).toBe(2);
  });

  it('rejects undeclared bindings, missing or mismatched results and failed tools before sending', async () => {
    expect(() => model.bindTools([{ name: 'write_file' }])).toThrow(ModelError);
    expect(() =>
      model.bindTools([{ name: lookup.name }, { name: lookup.name }]),
    ).toThrow(ModelError);
    const msg = new AIMessage({
      content: '',
      tool_calls: [{ id: 'c1', name: lookup.name, args: { query: 'a' } }],
    });
    for (const results of [
      [],
      [new ToolMessage('{}', 'c2')],
      [new ToolMessage('{}', 'c1', 'write_file')],
      [
        new ToolMessage({
          tool_call_id: 'c1',
          status: 'error',
          content: 'private',
        }),
      ],
    ]) {
      await expect(
        model.invoke([question, msg, ...results]),
      ).rejects.toMatchObject({ kind: 'upstream' });
    }
    expect(requests).toBe(0);
  });

  it.each([
    ['missing DONE', call + finishCalls],
    ['non-finite value', args('{"query":1e999}', 'c1') + finishCalls + done],
    [
      'error alongside choices',
      call +
        'data: {"error":{"message":"private"},"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n' +
        done,
    ],
    ['unexpected DONE', call + done + finishCalls + done],
    ['missing finish', call + done],
    ['incomplete input', args('{"query":"x', 'c1') + finishCalls + done],
    ['incomplete batch', call + args('{', 'c2', 1) + finishCalls + done],
    ['invalid finish', call + stop + done],
    [
      'error frame',
      call + 'data: {"error":{"message":"private"}}\n\n' + finishCalls + done,
    ],
    ['length', call + chunk({}, 'length') + done],
  ])('never exposes tool calls on %s', async (_, data) => {
    const arrived = receive();
    const response = model.stream([question]);
    const { res } = await arrived;
    res.writeHead(200, headers).end(data);
    await expect(response).rejects.toMatchObject({
      kind: 'upstream',
      message: 'Model generation failed',
    });
  });

  it.each([
    ['duplicate finish', answer + stop + stop + done],
    ['late text', answer + stop + answer + done],
    ['premature DONE', answer + done + stop + done],
    [
      'legacy function',
      answer +
        chunk({ function_call: { name: 'execute', arguments: '{}' } }) +
        stop +
        done,
    ],
    ['unexpected tool', answer + call + stop + done],
  ])('rejects invalid plain output on %s', async (_, data) => {
    const arrived = receive();
    const response = model.bindTools([]).invoke([question]);
    const { res } = await arrived;
    res.writeHead(200, headers).end(data);
    await expect(response).rejects.toMatchObject({ kind: 'upstream' });
  });

  it.each(['run', 'native'])(
    'closes the socket without emitting unfinished calls on %s cancellation',
    async (source) => {
      const native = new AbortController();
      const arrived = receive();
      const response = model.stream([question], { signal: native.signal });
      const { res, closed } = await arrived;
      res.writeHead(200, headers).write(answer + call + finishCalls);
      const iterator = await response;
      expect((await iterator.next()).value.content).toBe('visible');
      const pending = iterator.next();
      if (source === 'run') {
        run.abort(new Error(key));
        await expect(pending).rejects.toMatchObject({
          kind: 'aborted',
          message: 'Model generation failed',
        });
      } else {
        // LangChain races the iterator against its own signal and surfaces
        // the caller's reason before the transport can finish cancelling.
        native.abort();
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      }
      await closed;
      expect(requests).toBe(1);
    },
  );

  it('rejects unknown providers and already-cancelled runs before sending', async () => {
    const missing = new BoundChatModel(
      service,
      { ...binding, providerId: 'unknown' },
      [],
      run.signal,
    );
    await expect(missing.invoke([question])).rejects.toMatchObject({
      kind: 'unavailable',
    });
    run.abort(new Error(key));
    await expect(model.invoke([question])).rejects.toMatchObject({
      kind: 'aborted',
      message: 'Model generation failed',
    });
    expect(requests).toBe(0);
  });

  it('closes a request waiting for headers on native invoke cancellation', async () => {
    const native = new AbortController();
    const arrived = receive();
    const response = model.invoke([question], { signal: native.signal });
    const { closed } = await arrived;
    native.abort(new Error(key));
    await expect(response).rejects.toMatchObject({
      kind: 'aborted',
      message: 'Model generation failed',
    });
    await closed;
    expect(requests).toBe(1);
  });

  it('sanitizes provider errors without a retry', async () => {
    const arrived = receive();
    const response = model.invoke([question]);
    const { res } = await arrived;
    res.writeHead(503).end(key);
    await expect(response).rejects.toMatchObject({
      kind: 'upstream',
      message: 'Model generation failed',
    });
    await expect(response).rejects.not.toHaveProperty('cause');
  });

  it('replays streamed reasoning_content only to the matching assistant tool_calls record of the next step', async () => {
    maxRequests = 2;
    const bound = new BoundChatModel(
      service,
      { ...binding, modelKey: 'deepseek-flash', reasoningEffort: 'high' },
      [lookup],
      run.signal,
    ).bindTools([
      {
        name: lookup.name,
        description: lookup.description,
        schema: lookup.inputSchema,
      },
    ]);
    const first = receive('deepseek-flash');
    const response = bound.invoke([question]);
    const { body, res } = await first;
    expect(body).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });
    expect(body.tools).toHaveLength(1);
    res.writeHead(200, headers).write(
      chunk({ reasoning_content: 'pri' }) +
        chunk({
          reasoning_content: 'vate',
          tool_calls: [
            {
              index: 0,
              id: 'c1',
              type: 'function',
              function: { name: lookup.name, arguments: '{"query":"re' },
            },
          ],
        }),
    );
    res.end(
      args('ason"}') + chunk({ reasoning_content: '-x' }) + finishCalls + done,
    );
    const message = await response;
    expect(message.tool_calls).toEqual([
      {
        type: 'tool_call',
        name: lookup.name,
        id: 'c1',
        args: { query: 'reason' },
      },
    ]);
    expect(JSON.stringify(message)).not.toContain('private');
    expect(message.additional_kwargs).toEqual({});
    const result = new ToolMessage({
      tool_call_id: 'c1',
      name: lookup.name,
      content: JSON.stringify({ record: 'non-public' }),
    });
    const second = receive('deepseek-flash');
    const final = bound.invoke([question, message, result]);
    const next = await second;
    expect(next.body).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    });
    expect(
      (next.body.messages as { role?: string; content?: unknown }[]).map(
        ({ role, content }) => [role, content],
      ),
    ).toEqual([
      ['user', question.content],
      ['assistant', null],
      ['tool', result.content],
    ]);
    expect(next.body.messages).toEqual([
      { role: 'user', content: question.content },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'private-x',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: lookup.name, arguments: '{"query":"reason"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: result.content },
    ]);
    next.res.writeHead(200, headers).end(answer + stop + done);
    const finalMessage = await final;
    expect(finalMessage.content).toBe('visible');
    expect(finalMessage.response_metadata).toMatchObject({
      finish_reason: 'stop',
    });
    expect(
      JSON.stringify([finalMessage.content, finalMessage.additional_kwargs]),
    ).not.toContain('private');
    expect(requests).toBe(2);
  });
});

describe('model context window', () => {
  it('uses the built-in DeepSeek window unless explicitly overridden', () => {
    const flash = {
      providerId: 'deepseek',
      modelKey: 'deepseek-flash',
      maxOutputTokens: 1024,
    };
    const prompt = [{ role: 'user' as const, content: '中文'.repeat(16_000) }];
    vi.stubEnv('BEST_MODEL_CONTEXT_WINDOWS_JSON', '');
    expect(fitModelContext(prompt, 0, flash, [])).toBe(prompt);
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      '{"deepseek/deepseek-flash":8192}',
    );
    expect(() => fitModelContext(prompt, 0, flash, [])).toThrow(
      'context-limit',
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const WINDOWS = 'BEST_MODEL_CONTEXT_WINDOWS_JSON',
    windowKey = `${binding.providerId}/${binding.modelKey}`,
    configured = { ...binding },
    limit = expect.objectContaining({ reason: 'context-limit' });
  function batch(ids: string[], result: string): ModelMessage[] {
    return [
      {
        role: 'assistant',
        content: ids.map((id) => ({
          type: 'tool-call' as const,
          toolCallId: id,
          toolName: lookup.name,
          input: { query: `PARAM-${id}` },
        })),
      },
      ...ids.map((id) => ({
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: id,
            toolName: lookup.name,
            output: { type: 'text' as const, value: result },
          },
        ],
      })),
    ] as const;
  }
  it('compresses old history into a low-privilege summary while keeping the current question and skill', () => {
    vi.stubEnv(WINDOWS, JSON.stringify({ [windowKey]: 4096 }));
    const messages: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'old history question' },
      ...batch(['old-call'], 'SECRET_RESULT' + 'x'.repeat(15000)),
      { role: 'assistant', content: 'old history answer' },
      { role: 'user', content: 'recent question' },
      { role: 'assistant', content: 'recent answer' },
      { role: 'user', content: 'current question' },
      { role: 'user', content: 'skill instruction tail' },
    ];
    const snapshot = structuredClone(messages);
    const currentIndex = messages.findIndex(
      (m) => m.content === 'current question',
    );
    const fitted = fitModelContext(messages, currentIndex, configured, [
      lookup,
    ]);
    expect(messages).toEqual(snapshot);
    expect(fitted[0]).toEqual(messages[0]);
    const excerpt = fitted[1];
    expect(excerpt).toMatchObject({ role: 'user' });
    expect(excerpt.content).toContain('old history question');
    expect(excerpt.content).toContain('old history answer');
    expect(JSON.stringify(fitted)).not.toMatch(/old-call|SECRET_RESULT/);
    expect(fitted.slice(-4)).toEqual(messages.slice(-4));
    expect(
      fitModelContext(
        messages,
        currentIndex,
        { ...binding, modelKey: 'other' },
        [lookup],
      ),
    ).toBe(messages);
  });
  it('drops older tool batches after the current question and keeps the newest complete batch', () => {
    vi.stubEnv(WINDOWS, JSON.stringify({ [windowKey]: 4096 }));
    const messages: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'current question' },
      ...batch(['first-call'], 'x'.repeat(15000)),
      ...batch(['second-a', 'second-b'], '{"redacted":true}'),
      { role: 'user', content: 'skill instruction tail' },
    ];
    const fitted = fitModelContext(messages, 1, configured, [lookup]);
    expect(fitted[0]).toEqual(messages[0]);
    expect(fitted.slice(-4)).toEqual(messages.slice(-4));
    expect(JSON.stringify(fitted)).not.toContain('first-call');
    expect(JSON.stringify(fitted)).not.toContain('PARAM-first-call');
  });
  it('throws context-limit instead of truncating an oversized question, tool output, or image budget', () => {
    vi.stubEnv(WINDOWS, JSON.stringify({ [windowKey]: 4096 }));
    const oversizedQuestion: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'x'.repeat(20000) },
    ];
    expect(() =>
      fitModelContext(oversizedQuestion, 1, configured, [lookup]),
    ).toThrow(limit);
    const oversizedLatestTool: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'current question' },
      ...batch(['latest-call'], 'x'.repeat(20000)),
    ];
    expect(() =>
      fitModelContext(oversizedLatestTool, 1, configured, [lookup]),
    ).toThrow(limit);
    const image = {
      type: 'image' as const,
      image: 'data:image/png;base64,AAAA',
    };
    const imageMessages: ModelMessage[] = [
      { role: 'system', content: 'system prompt' },
      {
        role: 'user',
        content: [{ type: 'text', text: 'describe image' }, image, image],
      },
    ];
    expect(() =>
      fitModelContext(imageMessages, 1, configured, [lookup]),
    ).toThrow(limit);
  });
  it('falls back safely for non-numeric or malformed window configuration', () => {
    vi.stubEnv(WINDOWS, JSON.stringify({ [windowKey]: 'not-a-number' }));
    expect(historyTokenBudget(binding)).toBe(65536);
    vi.stubEnv(WINDOWS, '{malformed json');
    expect(historyTokenBudget(binding)).toBe(65536);
    vi.stubEnv(WINDOWS, JSON.stringify({ [windowKey]: 4096 }));
    expect(historyTokenBudget(binding)).toBe(8192);
  });
});

describe('BoundChatModel semantic summary', () => {
  const summary = JSON.stringify({
    goal: '报表',
    decisions: 'PostgreSQL',
    constraints: '禁止 MySQL',
    progress: '已建表',
    pending: '验证',
  });
  const history = () => [
    new SystemMessage('SYSTEM-PROMPT'),
    new HumanMessage('password=CREDENTIAL-TEXT'),
    new AIMessage('不应再传'),
    new HumanMessage(
      '报表' +
        '旧'.repeat(580) +
        '选择 PostgreSQL，禁止 MySQL' +
        '旧'.repeat(580),
    ),
    new AIMessage('已建表，等待验证'),
    new HumanMessage('最近问题' + '新'.repeat(860)),
    new AIMessage('最近回答'),
    new HumanMessage({ id: 'current', content: '当前问题' }),
  ];
  const steps = vi.fn<ModelService['streamStep']>();
  const build = (
    options: {
      signal?: AbortSignal;
      refreshHistory?: false | (() => Promise<void>);
      report?: boolean;
    } = {},
  ) => {
    const controller = new AbortController();
    const report = { usage: vi.fn(), imagesUnsupported: vi.fn() };
    const model = new BoundChatModel(
      { streamStep: steps },
      { ...binding, maxOutputTokens: 512 },
      [lookup],
      options.signal ?? controller.signal,
      {
        questionId: 'current',
        refreshHistory:
          options.refreshHistory === false
            ? undefined
            : (options.refreshHistory ?? (async () => {})),
        attachments: [
          { kind: 'text', name: 'attachment', text: 'ARTIFACT-SECRET' },
        ],
        ...(options.report && { report }),
      },
    );
    return { invoke: () => model.invoke(history()), model, report };
  };
  beforeEach(() => {
    steps.mockReset();
    vi.stubEnv(
      'BEST_MODEL_CONTEXT_WINDOWS_JSON',
      JSON.stringify({ 'deepseek/synthetic-bind': 4096 }),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('summarizes old history through the same model without tools and aggregates usage', async () => {
    steps.mockImplementation(async function* (input) {
      if (input.messages[0].role === 'system' && input.tools.length === 0) {
        input.report?.usage({ input: 10, output: 5, total: 15 });
        yield { type: 'text-delta', delta: summary.slice(0, 20) };
        yield { type: 'text-delta', delta: summary.slice(20) };
        yield { type: 'finish', finishReason: 'stop' };
        return;
      }
      input.report?.usage({ input: 7, output: 3, total: 10 });
      yield { type: 'text-delta', delta: 'visible' };
      yield { type: 'finish', finishReason: 'stop' };
    });
    const { invoke, model, report } = build({ report: true });
    expect((await invoke()).content).toBe('visible');
    expect(steps).toHaveBeenCalledTimes(2);
    const [[aux], [main]] = steps.mock.calls;
    expect(aux).toMatchObject({
      reference: { ...binding, maxOutputTokens: expect.any(Number) },
      tools: [],
    });
    expect(JSON.stringify(aux.messages)).toContain(
      '选择 PostgreSQL，禁止 MySQL',
    );
    expect(JSON.stringify(aux.messages)).not.toMatch(
      /SYSTEM-PROMPT|当前问题|最近问题|CREDENTIAL-TEXT|ARTIFACT-SECRET/,
    );
    expect(main.reference).toEqual({ ...binding, maxOutputTokens: 512 });
    expect(main.tools).toEqual([lookup]);
    const sent = JSON.stringify(main.messages);
    expect(sent).toMatch(
      /较早对话语义摘要[\s\S]*报表[\s\S]*PostgreSQL[\s\S]*禁止 MySQL[\s\S]*已建表[\s\S]*验证/,
    );
    expect(sent).toContain('当前问题');
    expect(sent).not.toContain('CREDENTIAL-TEXT');
    expect(sent).toContain('ARTIFACT-SECRET');
    expect(report.usage).toHaveBeenCalledWith({
      input: 17,
      output: 8,
      total: 25,
      used: 7,
    });
    const tools = [{ name: lookup.name }];
    await model.bindTools(tools).invoke(history());
    expect(steps).toHaveBeenCalledTimes(3);
  });

  it('keeps private delivery on the single authorized model request', async () => {
    steps.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: 'visible' };
      yield { type: 'finish', finishReason: 'stop' };
    });
    await build({ refreshHistory: false }).invoke();
    expect(steps).toHaveBeenCalledOnce();
    expect(steps.mock.calls[0][0].tools).toEqual([lookup]);
  });

  it('rolls long material into a bounded summary and reuses its prefix for new turns', async () => {
    steps.mockImplementation(async function* ({ tools }) {
      yield { type: 'text-delta', delta: tools.length ? 'visible' : summary };
      yield { type: 'finish', finishReason: 'stop' };
    });
    const { model } = build();
    const first = history();
    first.splice(
      1,
      0,
      new HumanMessage('扩展内容' + '😀'.repeat(800)),
      new AIMessage('收到'),
    );
    await model.invoke(first);
    const count = steps.mock.calls.length;
    expect(count).toBeGreaterThan(2);
    const second = JSON.stringify(steps.mock.calls[1][0].messages);
    expect(second).toContain('上一步摘要');
    expect(second).toContain('PostgreSQL');
    expect(second).not.toContain('扩展内容');
    const next = [...first];
    next.splice(
      -1,
      0,
      new HumanMessage('更新问题' + '增'.repeat(1050)),
      new AIMessage('更新结果'),
    );
    await model.invoke(next);
    expect(steps.mock.calls).toHaveLength(count + 2);
    const appended = JSON.stringify(steps.mock.calls[count][0].messages);
    expect(appended).toContain('上一步摘要');
    expect(appended).toContain('最近问题');
    expect(appended).not.toContain('扩展内容');
  });

  it('reuses only a verified durable prefix across runs and reprojects visible facts', async () => {
    const scope = {
      userId: 7,
      conversationId: 'conversation',
      modelId: binding.id,
    };
    let row: Record<string, unknown> | undefined;
    const db = {
      conversationSummary: {
        findUnique: vi.fn(({ where }) => {
          expect(where.userId_conversationId_modelId).toEqual(scope);
          return Promise.resolve(row);
        }),
        create: vi.fn(({ data }) => {
          row = data;
          return Promise.resolve(data);
        }),
        updateMany: vi.fn(({ data }) => {
          row = data;
          return Promise.resolve({ count: 1 });
        }),
      },
    };
    const turns: RestoredTurn[] = [1, 2].map((i) => ({
      assistantId: '00000000-0000-4000-8000-00000000000' + i,
      question: 'decision-' + i + '-' + '旧'.repeat(960),
      answer: 'confirmed-' + i,
      callIds: [],
    }));
    turns[0].parts = [
      { id: 'a', type: 'image', name: 'plan.png', artifactId: 'secret-id' },
      { id: 'b', type: 'file', name: 'report.csv', generated: true },
      { id: 'c', type: 'reasoning', text: 'private reasoning' },
      {
        id: 'd',
        type: 'tool',
        title: 'private command',
        action: 'command',
        status: 'failed',
      },
      {
        id: 'e',
        type: 'approval',
        title: 'private grant',
        approvalId: 'r',
        status: 'denied',
      },
    ];
    const invoke = (size: number) => {
      const rows = turns.slice(0, size);
      const messages = rows.flatMap((turn) => [
        new HumanMessage({ id: turn.assistantId, content: turn.question }),
        new AIMessage(turn.answer),
      ]);
      const model = new BoundChatModel(
        { streamStep: steps },
        { ...binding, maxOutputTokens: 512 },
        [lookup],
        new AbortController().signal,
        {
          questionId: 'current',
          authorized: new Map(rows.map((turn) => [turn.assistantId, turn])),
          refreshHistory: async () => {},
          summaryStore: new SummaryStore(
            db as unknown as ConstructorParameters<typeof SummaryStore>[0],
            scope,
          ),
        },
      );
      return model.invoke([
        ...messages,
        new HumanMessage({ id: 'current', content: '新'.repeat(1050) }),
      ]);
    };
    steps.mockImplementation(async function* ({ tools }) {
      yield { type: 'text-delta', delta: tools.length ? 'visible' : summary };
      yield { type: 'finish', finishReason: 'stop' };
    });
    await invoke(1);
    expect(db.conversationSummary.create).toHaveBeenCalledTimes(1);
    const [aux, reply] = steps.mock.calls;
    expect(JSON.stringify(aux[0].messages)).not.toMatch(
      /report.csv|private|plan.png|secret-id/,
    );
    expect(JSON.stringify(row)).not.toMatch(
      /decision-1|private|report.csv|plan.png|secret-id/,
    );
    const sent = JSON.stringify(reply[0].messages);
    expect(sent).toContain('report.csv');
    expect(sent).toContain('plan.png');
    expect(sent).toContain('failed');
    expect(sent).not.toMatch(/private|secret-id/);
    turns[0].parts = [];
    await invoke(1);
    expect(steps).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(steps.mock.calls[2][0].messages)).not.toContain(
      'report.csv',
    );
    await invoke(2);
    expect(steps).toHaveBeenCalledTimes(5);
    const incremental = JSON.stringify(steps.mock.calls[3][0].messages);
    expect(incremental).toContain('PostgreSQL');
    expect(incremental).toContain('decision-2');
    expect(incremental).not.toContain('decision-1');
    expect(db.conversationSummary.updateMany).toHaveBeenCalledTimes(1);
    turns[0].question = turns[0].question.replace('decision', 'changed');
    await invoke(2);
    expect(JSON.stringify(steps.mock.calls[5][0].messages)).toContain(
      'changed-1',
    );
    expect(JSON.stringify(steps.mock.calls[5][0].messages)).not.toContain(
      '上一步摘要',
    );
  });

  it('propagates revoked authorization rather than answering from a fallback', async () => {
    steps.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: summary };
      yield { type: 'finish', finishReason: 'stop' };
    });
    const refreshHistory = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new Error('withdrawn'));
    await expect(build({ refreshHistory }).invoke()).rejects.toThrow(
      'withdrawn',
    );
    expect(steps).toHaveBeenCalledOnce();
  });

  it('only crosses the SQL history window with independently revalidated plain turns', async () => {
    const stamps = [1, 2, 3].map((n) =>
      sourceStamp('00000000-0000-4000-8000-00000000000' + n, 'q' + n, 'a' + n),
    );
    const loaded = {
      coverage: stamps.slice(0, 2),
      summary: JSON.parse(summary) as unknown,
      updatedAt: new Date(),
      version: 1,
    };
    const db = {
      conversationSummary: {
        findUnique: vi.fn(async () => loaded),
        updateMany: vi.fn(),
      },
      $queryRaw: vi.fn(async () => [stamps[0]]),
    };
    const store = new SummaryStore(
      db as unknown as ConstructorParameters<typeof SummaryStore>[0],
      { userId: 1, conversationId: 'c', modelId: 'm' },
    );
    expect(await store.prefix(stamps.slice(1))).toMatchObject({
      older: [stamps[0]],
      count: 1,
      summary: loaded.summary,
    });
    db.$queryRaw.mockResolvedValueOnce([]);
    expect(await store.prefix(stamps.slice(1))).toBeUndefined();
    db.$queryRaw.mockResolvedValueOnce([{ ...stamps[0], digest: 'different' }]);
    expect(await store.prefix(stamps.slice(1))).toBeUndefined();
    expect(await store.prefix([stamps[0]])).toBeUndefined();
    await store.save([stamps[0]], { goal: 'shorter answer' });
    expect(db.conversationSummary.updateMany).not.toHaveBeenCalled();
  });

  it('stops a stalled summary without starting a normal answer', async () => {
    const cancel = new AbortController();
    steps.mockImplementationOnce(async function* () {
      yield { type: 'text-delta', delta: summary };
      await new Promise(() => {});
    });
    const result = build({ signal: cancel.signal }).invoke();
    await vi.waitFor(() => expect(steps).toHaveBeenCalledOnce());
    cancel.abort(new Error('cancelled-by-test'));
    await expect(result).rejects.toThrow('cancelled-by-test');
    expect(steps).toHaveBeenCalledOnce();
  });

  it('falls back to the safe excerpt when the summary is invalid', async () => {
    steps.mockImplementation(async function* (input) {
      if (input.tools.length === 0) {
        yield { type: 'text-delta', delta: '{not json}' };
        yield { type: 'finish', finishReason: 'stop' };
        return;
      }
      yield { type: 'text-delta', delta: 'visible' };
      yield { type: 'finish', finishReason: 'stop' };
    });
    expect((await build().invoke()).content).toBe('visible');
    expect(steps).toHaveBeenCalledTimes(2);
    const sent = JSON.stringify(steps.mock.calls[1][0].messages);
    expect(sent).toContain('较早对话摘录');
    expect(sent).toContain('最近问题');
    expect(sent).toContain('当前问题');
    expect(sent).not.toContain('CREDENTIAL-TEXT');
    expect(sent).toContain('ARTIFACT-SECRET');
  });
});

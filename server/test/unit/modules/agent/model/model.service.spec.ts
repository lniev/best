import { once } from 'node:events';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { text } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import { ContextOverflowError } from '@langchain/core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ModelError,
  ModelService,
  type ModelMessage,
  type ModelReference,
  type ModelStepInput,
} from '../../../../../src/modules/agent/model/model.service.js';

const binding: ModelReference = {
  id: '0dee9a4c-342d-4184-b906-f0e74aebb6e5',
  providerId: 'deepseek',
  modelKey: 'deepseek-flash',
  maxOutputTokens: null,
};
const context: ModelMessage[] = [
  { role: 'user', content: 'u1' },
  { role: 'assistant', content: 'a1' },
  { role: 'user', content: 'u2' },
];
const key = 'synthetic-local-token';
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const done = 'data: [DONE]\n\n';

function chunk(delta: Record<string, unknown>, finish: string | null = null) {
  const choices = [{ index: 0, delta, finish_reason: finish }];
  return 'data: ' + JSON.stringify({ choices }) + '\n\n';
}

const answer = chunk({ content: 'A' });
const stop = chunk({}, 'stop');
const toolFinish = chunk({}, 'tool_calls');
const tools = [
  {
    name: 'lookup',
    description: 'Read a local record',
    inputSchema: z.strictObject({ query: z.string() }),
  },
];

function toolDelta(
  args: string,
  id?: string,
  index = 0,
  name = id === undefined ? undefined : 'lookup',
) {
  return chunk({
    tool_calls: [
      { index, id, type: 'function', function: { name, arguments: args } },
    ],
  });
}

const lookup = toolDelta('{"query":"test"}', 'call_1');

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return 'http://127.0.0.1:' + address.port;
}

async function close(server: ReturnType<typeof createServer>) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}

async function receive(server: ReturnType<typeof createServer>) {
  const [request, response] = (await once(server, 'request')) as [
    IncomingMessage,
    ServerResponse,
  ];
  const closed = once(response, 'close');
  const body = JSON.parse(await text(request)) as {
    model: string;
    messages: unknown;
    stream: boolean;
    thinking: unknown;
    max_tokens?: number;
    reasoning_effort?: string;
  };
  return { request, response, body, closed };
}

describe('ModelService', () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let calls: number;
  let maxRequests: number;
  let controller: AbortController;

  beforeEach(async () => {
    calls = 0;
    maxRequests = 1;
    controller = new AbortController();
    server = createServer(() => {
      calls++;
    });
    origin = await listen(server);
    vi.stubEnv('DEEPSEEK_API_KEY', key);
    vi.stubEnv('DEEPSEEK_BASE_URL', origin);
    vi.stubEnv('DEEPSEEK_MODEL', undefined);
    vi.stubEnv('MODEL_PROVIDERS_JSON', undefined);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    controller.abort();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await close(server);
    const logged =
      vi.mocked(console.error).mock.calls.length +
      vi.mocked(console.warn).mock.calls.length;
    vi.restoreAllMocks();
    expect(logged).toBe(0);
    expect(calls).toBeLessThanOrEqual(maxRequests);
  });

  function plainInput(reference: ModelReference): ModelStepInput {
    return {
      reference,
      messages: context,
      tools: [],
      signal: controller.signal,
    };
  }

  async function expectStop(stream: ReturnType<ModelService['streamStep']>) {
    expect((await stream.next()).value).toEqual({
      type: 'finish',
      finishReason: 'stop',
    });
    expect((await stream.next()).done).toBe(true);
  }

  async function start(
    step = plainInput(binding),
    service = new ModelService(),
    target = server,
  ) {
    const arrived = receive(target);
    const stream = service.streamStep(step);
    const first = stream.next();
    return { stream, first, ...(await arrived) };
  }

  describe('single model delivery', () => {
    function barrier() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { resolve, promise };
    }
    it('commits synchronously at the last fetch boundary for the exact encoded request', async () => {
      const order: string[] = [];
      const real = globalThis.fetch;
      const outbound = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation((input, init) => {
          order.push('fetch');
          return real(input, init);
        });
      const sent = await start({
        ...plainInput(binding),
        beforeSend: async (reference, messages, signal) => {
          expect(reference).toEqual(binding);
          expect(messages).toEqual(context);
          expect(signal.aborted).toBe(false);
          await Promise.resolve();
          order.push('verified');
          return () => {
            order.push('consume');
            queueMicrotask(() => order.push('later'));
          };
        },
      });
      sent.response.writeHead(200, headers).end(answer + stop + done);
      await sent.first;
      await expectStop(sent.stream);
      expect(order).toEqual(['verified', 'consume', 'fetch', 'later']);
      expect(outbound).toHaveBeenCalledTimes(1);
      expect(outbound.mock.calls[0][1]?.redirect).toBe('error');
    });
    it('drops a late permission when the caller disconnects during final revalidation', async () => {
      const outbound = vi.spyOn(globalThis, 'fetch');
      const consume = vi.fn();
      const gate = barrier();
      const entered = barrier();
      const stream = new ModelService().streamStep({
        ...plainInput(binding),
        beforeSend: async () => {
          entered.resolve();
          await gate.promise;
          return consume;
        },
      });
      const first = stream.next();
      await entered.promise;
      controller.abort();
      gate.resolve();
      await expect(first).rejects.toThrow(ModelError);
      expect(consume).not.toHaveBeenCalled();
      expect(outbound).not.toHaveBeenCalled();
    });
    it('never sends on a refused synchronous consume or changed target', async () => {
      const outbound = vi.spyOn(globalThis, 'fetch');
      for (const ref of [binding, { ...binding, modelKey: 'wrong-target' }]) {
        const stream = new ModelService().streamStep({
          ...plainInput(ref),
          beforeSend: async (actual) => {
            if (!isDeepStrictEqual(actual, binding))
              throw new Error('target mismatch');
            return () => {
              throw new Error('revoked');
            };
          },
        });
        await expect(stream.next()).rejects.toThrow(ModelError);
      }
      expect(outbound).not.toHaveBeenCalled();
    });
    it.each([307, 503])(
      'does not resend a protected request after HTTP %s',
      async (status) => {
        const commit = vi.fn();
        const beforeSend = vi.fn(async () => commit);
        const outbound = vi.spyOn(globalThis, 'fetch');
        const sent = await start({ ...plainInput(binding), beforeSend });
        sent.response
          .writeHead(status, { location: origin + '/different' })
          .end();
        await expect(sent.first).rejects.toThrow(ModelError);
        expect(beforeSend).toHaveBeenCalledTimes(1);
        expect(commit).toHaveBeenCalledTimes(1);
        expect(outbound).toHaveBeenCalledTimes(1);
        expect(calls).toBe(1);
      },
    );
    it('does not transfer a held permission to a concurrent ordinary step', async () => {
      const service = new ModelService();
      const gate = barrier();
      const entered = barrier();
      const commit = vi.fn(() => {
        throw new Error('expired');
      });
      const pending = service.streamStep({
        ...plainInput(binding),
        beforeSend: async () => {
          entered.resolve();
          await gate.promise;
          return commit;
        },
      });
      const first = pending.next();
      await entered.promise;
      const ordinary = await start(plainInput(binding), service);
      ordinary.response.writeHead(200, headers).end(answer + stop + done);
      await ordinary.first;
      await expectStop(ordinary.stream);
      expect(commit).not.toHaveBeenCalled();
      gate.resolve();
      await expect(first).rejects.toThrow(ModelError);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(calls).toBe(1);
    });
  });

  it('checks configuration lazily without making a request', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', ' ');
    const model = new ModelService();
    expect(() => model.assertAvailable(binding)).toThrow(ModelError);
    await expect(
      model.streamStep(plainInput(binding)).next(),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    vi.stubEnv('DEEPSEEK_API_KEY', 'bad\nheader');
    expect(() => new ModelService().assertAvailable(binding)).toThrow(
      ModelError,
    );
    vi.stubEnv('DEEPSEEK_API_KEY', key);
    vi.stubEnv('DEEPSEEK_BASE_URL', undefined);
    expect(() => new ModelService().assertAvailable(binding)).not.toThrow();
    expect(calls).toBe(0);
  });

  it.each([
    'invalid',
    'http://example.invalid',
    'https://user@example.invalid',
    'https://example.invalid/?x=1',
    'https://example.invalid/?',
    'https://example.invalid/#',
    'https://user:password@example.invalid',
    'https://@example.invalid',
    'https:///example.invalid',
    'https://example.invalid\\other',
    'http://127.0.0.1.example.invalid',
    'http://localhost@example.invalid',
    'ftp://127.0.0.1',
  ])('rejects invalid or insecure base URLs (%s)', (base) => {
    vi.stubEnv('DEEPSEEK_BASE_URL', base);
    const service = new ModelService();
    expect(() => service.assertAvailable(binding)).toThrow(ModelError);
    expect(service.listProviders()).toEqual([]);
  });

  it('streams only answer deltas before EOF and posts the exact conversation once', async () => {
    const { stream, first, request, response, body } = await start();
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/chat/completions');
    expect(request.headers.authorization === 'Bearer ' + key).toBe(true);
    expect(body.model).toBe('deepseek-flash');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
    expect(body.stream).toBe(true);
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(isDeepStrictEqual(body.messages, context)).toBe(true);

    response.writeHead(200, headers);
    response.write(
      ': keep-alive\n\n' + chunk({ reasoning_content: 'r1' }) + answer,
    );
    expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
    response.write(
      chunk({ reasoning: 'r2', content: ' B' }) + stop + 'data: [DO',
    );
    expect((await stream.next()).value).toEqual({
      type: 'text-delta',
      delta: ' B',
    });
    response.end('NE]\r\n\r\n');
    await expectStop(stream);
    expect(calls).toBe(1);
  });

  it.each(['low', 'high', 'max'] as const)(
    'sends the %s reasoning effort on the wire for a supported DeepSeek model',
    async (reasoningEffort) => {
      const { body, response, first, stream } = await start(
        plainInput({ ...binding, reasoningEffort }),
      );
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body.reasoning_effort).toBe(reasoningEffort);
      response.writeHead(200, headers).end(answer + stop + done);
      expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
      await expectStop(stream);
      expect(calls).toBe(1);
    },
  );

  it('keeps thinking disabled when the reasoning effort is none', async () => {
    const { body, response, first, stream } = await start(
      plainInput({ ...binding, reasoningEffort: 'none' }),
    );
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body).not.toHaveProperty('reasoning_effort');
    response.writeHead(200, headers).end(answer + stop + done);
    expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
    await expectStop(stream);
    expect(calls).toBe(1);
  });

  it('rejects a reasoning effort for an unsupported model before sending', async () => {
    vi.stubEnv(
      'MODEL_PROVIDERS_JSON',
      JSON.stringify([
        { id: 'second', name: 'Team', baseUrl: origin, apiKey: key },
      ]),
    );
    const reference = {
      ...binding,
      providerId: 'second',
      modelKey: 'org/model-v2',
      reasoningEffort: 'high' as const,
    };
    const service = new ModelService();
    expect(() => service.assertAvailable(reference)).toThrow(ModelError);
    await expect(
      service.streamStep(plainInput(reference)).next(),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    expect(() =>
      service.assertAvailable({ ...binding, modelKey: 'deepseek-chat' }),
    ).not.toThrow();
    expect(() =>
      service.assertAvailable({
        ...binding,
        modelKey: 'deepseek-chat',
        reasoningEffort: 'high',
      }),
    ).toThrow(ModelError);
    expect(() =>
      service.assertAvailable({
        ...binding,
        reasoningEffort: 'medium',
      } as never),
    ).toThrow(ModelError);
    expect(calls).toBe(0);
  });

  it('supports a configured model and base path', async () => {
    vi.stubEnv('DEEPSEEK_MODEL', 'legacy-model');
    vi.stubEnv('DEEPSEEK_BASE_URL', origin + '/v1/');
    const { request, body, first, stream, response } = await start(
      plainInput({
        ...binding,
        modelKey: 'local-model',
        maxOutputTokens: 128,
      }),
    );
    expect(request.url).toBe('/v1/chat/completions');
    expect(body.model).toBe('local-model');
    expect(body.max_tokens).toBe(128);
    response.writeHead(200, headers).end(answer + stop + done);
    expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
    await expectStop(stream);
  });

  describe('streamStep', () => {
    function input(): ModelStepInput {
      return {
        reference: { ...binding, maxOutputTokens: 96 },
        tools,
        signal: controller.signal,
        messages: context,
      };
    }

    function startStep(service = new ModelService(), step = input()) {
      return start(step, service);
    }

    it('sends declarations only and associates a result on the next explicit request', async () => {
      const service = new ModelService();
      const execute = vi.fn();
      const step = { ...input(), tools: [{ ...tools[0], execute }] };
      const a = await startStep(service, step);
      expect(a.request.url).toBe('/chat/completions');
      expect(a.request.headers.authorization === 'Bearer ' + key).toBe(true);
      expect(a.body).toMatchObject({
        model: binding.modelKey,
        max_tokens: 96,
        thinking: { type: 'disabled' },
        messages: context,
        stream: true,
        tools: [
          {
            type: 'function',
            function: {
              name: 'lookup',
              description: tools[0].description,
              parameters: {
                type: 'object',
                properties: { query: { type: 'string' } },
                additionalProperties: false,
                required: ['query'],
              },
            },
          },
        ],
      });
      a.response
        .writeHead(200, headers)
        .write(
          chunk({ reasoning_content: 'private' }) +
            toolDelta('{"query":"', 'call_1') +
            toolDelta('test"}') +
            toolFinish,
        );
      a.response.end(
        'data: {"choices":[],"usage":{"total_tokens":42}}\n\n' + done,
      );
      const call = (await a.first).value;
      expect(call).toEqual({
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'lookup',
        input: { query: 'test' },
      });
      expect((await a.stream.next()).value).toEqual({
        type: 'finish',
        finishReason: 'tool-calls',
      });
      expect((await a.stream.next()).done).toBe(true);
      expect(calls).toBe(1);
      expect(execute).not.toHaveBeenCalled();

      if (!call || call.type !== 'tool-call') throw new Error('Missing call');
      maxRequests = 2;
      const value = { record: 'Only tool data' };
      const b = await startStep(service, {
        ...step,
        messages: [
          ...context,
          { role: 'assistant', content: [call] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                output: { type: 'json', value },
              },
            ],
          },
        ],
      });
      expect(b.body.messages).toEqual([
        ...context,
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"query":"test"}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: JSON.stringify(value),
        },
      ]);
      expect(b.body).toMatchObject({ model: binding.modelKey, max_tokens: 96 });
      b.response
        .writeHead(200, headers)
        .write(chunk({ reasoning: 'private' }) + answer);
      expect((await b.first).value).toEqual({ type: 'text-delta', delta: 'A' });
      b.response.end(stop + done);
      expect((await b.stream.next()).value).toEqual({
        type: 'finish',
        finishReason: 'stop',
      });
      expect((await b.stream.next()).done).toBe(true);
      expect(calls).toBe(2);
    });

    it('keeps interleaved arguments intact for strict runtime validation', async () => {
      const { response, first, stream } = await startStep();
      response
        .writeHead(200, headers)
        .end(
          toolDelta('{"query":', 'call_1') +
            toolDelta('{"query":"b",', 'call_2', 1) +
            toolDelta('"extra":true}', undefined, 1) +
            toolDelta('"a"}') +
            toolFinish +
            done,
        );
      expect((await first).value).toMatchObject({
        toolCallId: 'call_1',
        input: { query: 'a' },
      });
      expect((await stream.next()).value).toEqual({
        type: 'tool-call',
        toolCallId: 'call_2',
        toolName: 'lookup',
        input: { query: 'b', extra: true },
      });
      expect((await stream.next()).value).toEqual({
        type: 'finish',
        finishReason: 'tool-calls',
      });
      expect((await stream.next()).done).toBe(true);
    });

    it('accepts a split create_chat_file call of 67 KiB without a repeated name', async () => {
      const service = new ModelService();
      const fileTool = [{ ...tools[0], name: 'create_chat_file' }];
      const { response, first, stream } = await startStep(service, {
        ...input(),
        tools: fileTool,
      });
      const query = 'x'.repeat(67 * 1024);
      const args = JSON.stringify({ query });
      const cut = 40_000;
      response
        .writeHead(200, headers)
        .end(
          toolDelta(args.slice(0, cut), 'call_1', 0, 'create_chat_file') +
            toolDelta(args.slice(cut)) +
            toolFinish +
            done,
        );
      expect((await first).value).toEqual({
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'create_chat_file',
        input: { query },
      });
      expect((await stream.next()).value).toEqual({
        type: 'finish',
        finishReason: 'tool-calls',
      });
      expect((await stream.next()).done).toBe(true);
      expect(calls).toBe(1);
    });

    it('leaves an undeclared call for the runtime to deny without a model retry', async () => {
      const { response, first, stream } = await startStep();
      response
        .writeHead(200, headers)
        .end(toolDelta('{}', 'call_1', 0, 'other') + toolFinish + done);
      expect((await first).value).toEqual({
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'other',
        input: {},
      });
      expect((await stream.next()).value).toEqual({
        type: 'finish',
        finishReason: 'tool-calls',
      });
      expect((await stream.next()).done).toBe(true);
      expect(calls).toBe(1);
    });

    it.each([
      ['missing DONE', lookup + toolFinish],
      ['premature DONE', lookup + done + toolFinish + done],
      ['missing finish', lookup + done],
      ['reasoning only', chunk({ reasoning: 'private' }) + stop + done],
      ['no calls', toolFinish + done],
      ['stop with calls', lookup + stop + done],
      ['length', lookup + chunk({}, 'length') + done],
      ['legacy finish', lookup + chunk({}, 'function_call') + done],
      ['second finish', lookup + stop + toolFinish + done],
      ['late argument', lookup + toolFinish + toolDelta(' ') + done],
      [
        'missing ID',
        toolDelta('{}', undefined, 0, 'lookup') + toolFinish + done,
      ],
      ['reused ID', lookup + toolDelta('{}', 'call_1', 1) + toolFinish + done],
      [
        'changed ID',
        toolDelta('{', 'call_1') + toolDelta('}', 'call_2') + toolFinish + done,
      ],
      ['empty input', toolDelta('', 'call_1') + toolFinish + done],
      [
        'oversized input',
        toolDelta(' '.repeat(65_536) + '{}', 'call_1') + toolFinish + done,
      ],
      [
        'oversized create_chat_file input',
        toolDelta(
          '{"query":"' + 'x'.repeat(128 * 1024) + '"}',
          'call_1',
          0,
          'create_chat_file',
        ) +
          toolFinish +
          done,
      ],
      ['non-object input', toolDelta('[]', 'call_1') + toolFinish + done],
      [
        'ambiguous continuation',
        lookup +
          toolDelta('{}', 'call_2', 1) +
          chunk({ tool_calls: [{ function: { arguments: 'invalid' } }] }) +
          toolFinish +
          done,
      ],
      ['trailing data', lookup + toolDelta('{') + toolFinish + done],
      [
        'incomplete second call',
        lookup + toolDelta('{', 'call_2', 1) + toolFinish + done,
      ],
      [
        'stream error',
        lookup +
          'data: {"error":{"message":"private"}}\n\n' +
          toolFinish +
          done,
      ],
    ])('withholds all calls on %s', async (_, data) => {
      const { response, first } = await startStep();
      response.writeHead(200, headers).end(data);
      await expect(first).rejects.toMatchObject({
        kind: 'upstream',
        message: 'Model generation failed',
      });
      expect(calls).toBe(1);
    });

    it('does not send with an unknown binding or a cancelled signal', async () => {
      const service = new ModelService();
      await expect(
        service
          .streamStep({
            ...input(),
            reference: { ...binding, providerId: 'other' },
          })
          .next(),
      ).rejects.toMatchObject({ kind: 'unavailable' });
      controller.abort();
      await expect(service.streamStep(input()).next()).rejects.toMatchObject({
        kind: 'aborted',
      });
      expect(calls).toBe(0);
    });

    it('aborts without yielding a complete-looking call before DONE', async () => {
      const { response, first, stream, closed } = await startStep();
      response.writeHead(200, headers).write(answer + lookup + toolFinish);
      expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
      const pending = stream.next();
      controller.abort(new Error(key));
      await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
      await closed;
      expect(calls).toBe(1);
    });

    it.each([307, 429, 503])(
      'does not follow redirects or retry HTTP %i with tools',
      async (status) => {
        const { response, first } = await startStep();
        response.writeHead(status, { Location: origin + '/other' }).end(key);
        await expect(first).rejects.toMatchObject({ kind: 'upstream' });
        expect(calls).toBe(1);
      },
    );

    it('rejects a tool call disguised as a successful text finish', async () => {
      const { response, first, stream } = await startStep();
      response.writeHead(200, headers).end(answer + lookup + stop + done);
      expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
      await expect(stream.next()).rejects.toMatchObject({ kind: 'upstream' });
    });

    it('discards calls if the socket disconnects after a text delta', async () => {
      const { response, first, stream } = await startStep();
      response.writeHead(200, headers).write(answer + lookup + toolFinish);
      expect((await first).value).toEqual({ type: 'text-delta', delta: 'A' });
      response.destroy();
      await expect(stream.next()).rejects.toMatchObject({ kind: 'upstream' });
      expect(calls).toBe(1);
    });

    it('times out at the connection deadline without retry', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { first, closed } = await startStep();
      vi.advanceTimersByTime(10_000);
      await expect(first).rejects.toMatchObject({ kind: 'timeout' });
      await closed;
      expect(calls).toBe(1);
    });
  });

  it('isolates credentials, paths and output limits for concurrent bindings', async () => {
    const count = vi.fn();
    const other = createServer(() => count());
    const baseUrl = await listen(other);
    const apiKey = 'second-synthetic-token';
    try {
      vi.stubEnv(
        'MODEL_PROVIDERS_JSON',
        JSON.stringify([
          { id: 'second', name: 'Team', baseUrl: baseUrl + '/v2/', apiKey },
        ]),
      );
      const service = new ModelService();
      const providers = service.listProviders();
      expect(providers).toStrictEqual([
        {
          id: 'deepseek',
          name: 'DeepSeek',
          protocol: 'openai-compatible',
          baseUrl: origin,
          configured: true,
        },
        {
          id: 'second',
          name: 'Team',
          protocol: 'openai-compatible',
          baseUrl: baseUrl + '/v2',
          configured: true,
        },
      ]);
      providers[1].baseUrl = origin;
      vi.stubEnv('MODEL_PROVIDERS_JSON', undefined);
      const second = {
        ...binding,
        providerId: 'second',
        modelKey: 'org/model-v2',
        maxOutputTokens: 72,
        baseUrl: origin,
        apiKey: key,
      };
      service.assertAvailable(second);
      const [a, b] = await Promise.all([
        start(plainInput(binding), service),
        start(plainInput(second), service, other),
      ]);
      expect(a.request.headers.authorization === 'Bearer ' + key).toBe(true);
      expect(a.request.url).toBe('/chat/completions');
      expect(a.body.model).toBe(binding.modelKey);
      expect(a.body).not.toHaveProperty('max_tokens');
      expect(b.request.headers.authorization === 'Bearer ' + apiKey).toBe(true);
      expect(b.request.url).toBe('/v2/chat/completions');
      expect(b.body).toMatchObject({
        model: second.modelKey,
        messages: context,
        max_tokens: 72,
      });
      expect(b.body).not.toHaveProperty('thinking');
      expect(b.body).not.toHaveProperty('reasoning_effort');
      expect(JSON.stringify(b.body).includes(key)).toBe(false);
      b.response
        .writeHead(200, headers)
        .end(chunk({ content: 'B' }) + stop + done);
      a.response.writeHead(200, headers).end(answer + stop + done);
      expect((await a.first).value).toEqual({ type: 'text-delta', delta: 'A' });
      expect((await b.first).value).toEqual({ type: 'text-delta', delta: 'B' });
      await expectStop(a.stream);
      await expectStop(b.stream);
      expect(count).toHaveBeenCalledOnce();
      expect(calls).toBe(1);
    } finally {
      await close(other);
    }
  });

  it('never falls back on missing, invalid, ambiguous or unconfigured bindings', async () => {
    const entry = { id: 'team', name: 'Team', baseUrl: origin, apiKey: key };
    vi.stubEnv(
      'MODEL_PROVIDERS_JSON',
      JSON.stringify([
        entry,
        { ...entry, apiKey: 'conflict' },
        { ...entry, id: 'deepseek', baseUrl: origin + '/wrong' },
        { ...entry, id: 'missing', apiKey: undefined },
        { ...entry, id: 'invalid', apiKey: 'bad\nheader' },
        { ...entry, id: 'unsafe', baseUrl: origin + '?key=' + key },
        { ...entry, id: 'secret-in-path', baseUrl: origin + '/' + key },
        { ...entry, id: 'secret-in-name', name: key, apiKey: undefined },
      ]),
    );
    const service = new ModelService();
    expect(
      service.listProviders().map((p) => [p.id, p.configured, p.baseUrl]),
    ).toEqual([
      ['deepseek', true, origin],
      ['missing', false, origin],
      ['invalid', false, origin],
    ]);
    expect(service.hasProvider('missing')).toBe(true);
    expect(service.hasProvider('team')).toBe(false);
    expect(service.hasProvider('unsafe')).toBe(false);
    for (const ref of [
      undefined,
      ...[
        'team',
        'missing',
        'invalid',
        'unsafe',
        'unknown',
        '__proto__',
        origin,
      ].map((providerId) => ({ ...binding, providerId })),
      { ...binding, modelKey: 'bad key' },
      { ...binding, maxOutputTokens: 0 },
      { ...binding, maxOutputTokens: 2_147_483_648 },
    ]) {
      // Simulate an untyped caller, including a missing reference.
      const reference = ref as ModelReference;
      expect(() => service.assertAvailable(reference)).toThrow(ModelError);
      await expect(
        service.streamStep(plainInput(reference)).next(),
      ).rejects.toMatchObject({ kind: 'unavailable' });
    }
    expect(
      await service.testConnection({ ...binding, providerId: 'missing' }),
    ).toEqual({
      status: 'failed',
      reason: 'unavailable',
      latencyMs: expect.any(Number),
    });
    expect(calls).toBe(0);
  });

  it('ignores malformed configuration without exposing raw input or reading arbitrary env names', () => {
    const entry = {
      id: 'team',
      name: 'Team',
      baseUrl: origin,
      apiKeyEnv: 'DEEPSEEK_API_KEY',
    };
    for (const raw of [JSON.stringify([entry]), '{"apiKey":"' + key, 'null']) {
      vi.stubEnv('MODEL_PROVIDERS_JSON', raw);
      const service = new ModelService();
      expect(service.hasProvider('team')).toBe(false);
      expect(service.hasProvider('deepseek')).toBe(true);
      expect(JSON.stringify(service.listProviders()).includes(key)).toBe(false);
    }
  });

  it('derives an attachment destination from base URL without depending on the key', async () => {
    const keys = ['first-synthetic-token', 'rotated-synthetic-token'];
    const destinations: string[] = [];
    for (const apiKey of keys) {
      vi.stubEnv(
        'MODEL_PROVIDERS_JSON',
        JSON.stringify([
          { id: 'team', name: 'Team', baseUrl: origin + '/v1/', apiKey },
        ]),
      );
      destinations.push(
        new ModelService().attachmentDestination({
          ...binding,
          providerId: 'team',
          modelKey: 'team-chat',
        }),
      );
    }
    expect(destinations[0]).toBe(destinations[1]);
    expect(destinations[0]).not.toContain(key);
    expect(destinations[0]).not.toContain(origin);
    expect(destinations[0]).not.toContain('first-synthetic-token');
    vi.stubEnv(
      'MODEL_PROVIDERS_JSON',
      JSON.stringify([
        { id: 'team', name: 'Team', baseUrl: origin + '/v2/', apiKey: keys[0] },
      ]),
    );
    const other = new ModelService().attachmentDestination({
      ...binding,
      providerId: 'team',
      modelKey: 'team-chat',
    });
    expect(other).not.toBe(destinations[0]);
  });

  it.each([
    [null, 16],
    [1000, 16],
    [4, 4],
  ])(
    'tests only a fixed prompt once with model limit %s and test cap %i',
    async (maxOutputTokens, cap) => {
      vi.stubEnv('DEEPSEEK_API_KEY', undefined);
      vi.stubEnv(
        'MODEL_PROVIDERS_JSON',
        JSON.stringify([
          { id: 'team', name: 'Team', baseUrl: origin + '/v1', apiKey: key },
        ]),
      );
      const service = new ModelService();
      const arrived = receive(server);
      const result = service.testConnection({
        ...binding,
        providerId: 'team',
        modelKey: 'team-chat',
        maxOutputTokens,
      });
      const { body, response, request } = await arrived;
      expect(request.headers.authorization === 'Bearer ' + key).toBe(true);
      expect(request.url).toBe('/v1/chat/completions');
      expect(body).toEqual({
        model: 'team-chat',
        messages: [{ role: 'user', content: 'Reply only with OK.' }],
        max_tokens: cap,
        stream: true,
      });
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
      response
        .writeHead(200, headers)
        .end(chunk({ content: key }) + stop + done);
      const outcome = await result;
      expect(outcome).toEqual({
        status: 'passed',
        latencyMs: expect.any(Number),
      });
      expect(Number.isInteger(outcome.latencyMs)).toBe(true);
      expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);
      expect(calls).toBe(1);
    },
  );

  it.each([
    'redirect',
    'rejected',
    'incomplete',
    'disconnect',
    'timeout',
    'aborted',
  ])('returns a safe test failure without retry on %s', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const arrived = receive(server);
    const result = new ModelService().testConnection(
      binding,
      controller.signal,
    );
    const { response, closed } = await arrived;
    switch (kind) {
      case 'redirect':
        response.writeHead(307, { Location: origin + '/redirect' }).end(key);
        break;
      case 'rejected':
        response.writeHead(503).end(key);
        break;
      case 'incomplete':
        response.writeHead(200, headers).end(answer + stop);
        break;
      case 'disconnect':
        response.writeHead(200, headers).write(answer);
        response.destroy();
        break;
      case 'timeout':
        vi.advanceTimersByTime(10_000);
        break;
      case 'aborted':
        controller.abort(new Error(key));
        break;
    }
    expect(await result).toEqual({
      status: 'failed',
      reason: kind === 'timeout' || kind === 'aborted' ? kind : 'upstream',
      latencyMs: expect.any(Number),
    });
    await closed;
    expect(calls).toBe(1);
  });

  it('limits a pending manual test to 15 seconds even after a text delta', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const arrived = receive(server);
    const result = new ModelService().testConnection(
      binding,
      controller.signal,
    );
    const { response, closed } = await arrived;
    response.writeHead(200, headers).write(answer);
    // Wait for the headers to clear the shorter connection deadline.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    vi.advanceTimersByTime(15_000);
    expect(await result).toMatchObject({ status: 'failed', reason: 'timeout' });
    await closed;
    expect(calls).toBe(1);
  });

  it.each([307, 429, 503])(
    'does not follow redirects or retry HTTP %i',
    async (status) => {
      const { first, response } = await start();
      response.writeHead(status, { Location: origin + '/redirect' }).end(key);
      await expect(first).rejects.toMatchObject({
        kind: 'upstream',
        message: 'Model generation failed',
      });
      expect(calls).toBe(1);
    },
  );

  it.each([400, 422])(
    'maps a confirmed HTTP %i overflow to a private framework error without resending',
    async (status) => {
      const { first, response } = await start();
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.write('{"error":{"code":"context_length_');
      response.end('exceeded","message":"' + key + '"}}');
      const failure: unknown = await first.catch((error: unknown) => error);
      expect(ContextOverflowError.isInstance(failure)).toBe(true);
      expect((failure as Error).cause).toBeUndefined();
      expect(String(failure)).not.toContain(key);
      expect(calls).toBe(1);
    },
  );

  it('keeps a single-use model rejection opaque even for a context length error', async () => {
    const consume = vi.fn();
    const { first, response } = await start({
      ...plainInput(binding),
      beforeSend: async () => consume,
    });
    response
      .writeHead(400, { 'Content-Type': 'application/json' })
      .end('{"error":{"code":"context_length_exceeded"}}');
    await expect(first).rejects.toMatchObject({ kind: 'upstream' });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1);
  });

  it('fails on an error frame before the first answer without logging or retrying', async () => {
    const { first, response, closed } = await start();
    const error = { message: key + context[0].content, code: 'server_error' };
    response
      .writeHead(200, headers)
      .write('data: ' + JSON.stringify({ error }) + '\n\n');
    const failure: unknown = await first.catch((reason: unknown) => reason);
    expect(failure instanceof ModelError && failure.kind === 'upstream').toBe(
      true,
    );
    expect(failure instanceof Error && failure.cause === undefined).toBe(true);
    expect(String(failure).includes(error.message)).toBe(false);
    await closed;
    expect(calls).toBe(1);
  });

  it('rejects a non-streaming response even when the status is successful', async () => {
    const { first, response } = await start();
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    await expect(first).rejects.toMatchObject({ kind: 'upstream' });
  });

  it.each([
    ['missing finish reason', done],
    ['missing DONE', stop],
    ['truncated DONE', stop + 'data: [DONE]\n'],
    ['length limit', chunk({}, 'length') + done],
    [
      'overflow after a delta',
      'data: {"error":{"code":"context_length_exceeded"}}\n\n' + done,
    ],
    ['malformed chunk', 'data: {\n\n' + stop + done],
    [
      'stream error',
      'data: {"error":{"message":"' + key + '"}}\n\n' + stop + done,
    ],
  ])('fails after partial output on %s', async (_, ending) => {
    const { first, stream, response } = await start();
    response.writeHead(200, headers).write(answer);
    await first;
    response.end(ending);
    await expect(stream.next()).rejects.toMatchObject({ kind: 'upstream' });
  });

  it('rejects reasoning-only output', async () => {
    const { first, response } = await start();
    response
      .writeHead(200, headers)
      .end(chunk({ reasoning_content: 'r1' }) + stop + done);
    await expect(first).rejects.toMatchObject({ kind: 'upstream' });
  });

  it('rejects a socket disconnect after the first text delta', async () => {
    const { first, stream, response } = await start();
    response.writeHead(200, headers).write(answer);
    await first;
    response.destroy();
    await expect(stream.next()).rejects.toMatchObject({ kind: 'upstream' });
  });

  it('does not send when already aborted', async () => {
    controller.abort();
    await expect(
      new ModelService().streamStep(plainInput(binding)).next(),
    ).rejects.toMatchObject({ kind: 'aborted' });
    expect(calls).toBe(0);
  });

  it('aborts while waiting for the upstream headers', async () => {
    const { first, closed } = await start();
    controller.abort();
    await expect(first).rejects.toMatchObject({ kind: 'aborted' });
    await closed;
  });

  it('aborts a pending read and closes the upstream connection', async () => {
    const { first, stream, response, closed } = await start();
    response.writeHead(200, headers).write(answer);
    await first;
    const next = stream.next();
    controller.abort(new Error(key));
    await expect(next).rejects.toMatchObject({
      kind: 'aborted',
      message: 'Model generation failed',
    });
    await closed;
  });

  it('closes upstream when the consumer exits early', async () => {
    const { first, stream, response, closed } = await start();
    response.writeHead(200, headers).write(answer);
    await first;
    await stream.return();
    await closed;
  });

  it('times out waiting for response headers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { first, closed } = await start();
    vi.advanceTimersByTime(10_000);
    await expect(first).rejects.toMatchObject({ kind: 'timeout' });
    await closed;
  });

  it('clears the connection timer but enforces the total deadline after text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { first, stream, response, closed } = await start();
    response.writeHead(200, headers).write(answer);
    await first;
    vi.advanceTimersByTime(10_000);
    response.write(answer);
    expect((await stream.next()).value).toEqual({
      type: 'text-delta',
      delta: 'A',
    });
    vi.advanceTimersByTime(110_000);
    await expect(stream.next()).rejects.toMatchObject({ kind: 'timeout' });
    await closed;
  });
});

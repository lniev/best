import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { ContextOverflowError } from '@langchain/core/errors';
import {
  aiModelSchema,
  cloudReasoningEffortSchema,
  type ModelProvider,
  type AgentUsage,
} from '@best/contracts';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  isStepCount,
  jsonSchema,
  streamText,
  zodSchema,
  type ModelMessage as SdkMessage,
} from 'ai';
import { z } from 'zod';
import { loadProviders } from './provider-registry.js';
import { supportedEfforts, type TurnReasoning } from './reasoning.js';
import { ToolCallStream } from './tool-call-stream.js';
import { rejectedForContext, sendModelRequest } from './send-model-request.js';

const CONNECT_TIMEOUT_MS = 10_000;
export const TOTAL_TIMEOUT_MS = 120_000;
export const TURN_TIMEOUT_MS = 30 * 60_000;
const TEST_TIMEOUT_MS = 15_000;
const TEST_OUTPUT_TOKENS = 16;

const modelReferenceSchema = z.object({
  id: aiModelSchema.shape.id,
  providerId: aiModelSchema.shape.providerId,
  modelKey: aiModelSchema.shape.modelKey,
  maxOutputTokens: aiModelSchema.shape.maxOutputTokens,
  reasoningEffort: cloudReasoningEffortSchema.optional(),
});
export type ModelReference = z.infer<typeof modelReferenceSchema>;
export type ModelTestResult =
  | { status: 'passed'; latencyMs: number }
  | { status: 'failed'; latencyMs: number; reason: ModelError['kind'] };

export type ModelMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type ModelTool = {
  name: string;
  description: string;
  inputSchema: z.ZodObject;
};

export type BeforeModelSend = (
  reference: ModelReference,
  messages: readonly unknown[],
  signal: AbortSignal,
) => Promise<() => void>;
export type ModelStepInput = {
  /** Only the host can attest that the current turn already produced a file. */
  hasGeneratedFile?: true;
  report?: ModelReport;
  beforeSend?: BeforeModelSend;
  reference: ModelReference;
  messages: readonly SdkMessage[];
  tools: readonly ModelTool[];
  signal: AbortSignal;
  reasoning?: TurnReasoning;
};

export type ModelReport = {
  usage(value: AgentUsage | undefined): void;
  imagesUnsupported(): void;
};

// Use the provider's wire counts. The SDK may synthesize zeros for absent
// fields, which would make an unknown charge look like free usage.
const count = z.int().nonnegative();
const usageChunk = z.object({
  usage: z.object({
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count,
    prompt_tokens_details: z
      .object({ cached_tokens: count.optional() })
      .nullish(),
    completion_tokens_details: z
      .object({ reasoning_tokens: count.optional() })
      .nullish(),
  }),
});
function readUsage(value: unknown): AgentUsage | undefined {
  const usage = usageChunk.safeParse(value).data?.usage;
  if (!usage) return;
  const cached = usage.prompt_tokens_details?.cached_tokens;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  return {
    input: usage.prompt_tokens,
    output: usage.completion_tokens,
    total: usage.total_tokens,
    ...(cached !== undefined && { cached }),
    ...(reasoning !== undefined && { reasoning }),
  };
}

export type ModelStepEvent =
  | { type: 'text-delta'; delta: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'finish'; finishReason: 'stop' | 'tool-calls' };

export class ModelError extends Error {
  constructor(
    readonly kind: 'unavailable' | 'aborted' | 'timeout' | 'upstream',
    readonly rateLimited = false,
  ) {
    super('Model generation failed');
    this.name = 'ModelError';
  }
}

// The SDK discards [DONE]. Check the bounded tail without buffering the answer
// so a clean EOF after a stop chunk cannot hide an incomplete SSE response.
function requireDoneFrame(response: Response): Response {
  if (
    !response.ok ||
    !response.body ||
    !/^text\/event-stream(?:;|$)/i.test(
      response.headers.get('content-type') ?? '',
    )
  ) {
    void response.body?.cancel().catch(() => {});
    throw new ModelError('upstream');
  }
  let tail = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = tail + decoder.decode(chunk, { stream: true });
        // Retain the first [DONE] across reads. Data after it is invalid
        // even if the SDK would otherwise accept a second finish.
        const marker = /(?:^|\n)data: ?\[DONE\]\r?\n\r?\n/.exec(text);
        if (marker && text.slice(marker.index + marker[0].length).trim()) {
          throw new ModelError('upstream');
        }
        tail = marker ? marker[0] : text.slice(-32);
        controller.enqueue(chunk);
      },
      flush() {
        if (decoder.decode() || !/\ndata: ?\[DONE\]\r?\n\r?\n\s*$/.test(tail)) {
          throw new ModelError('upstream');
        }
      },
    }),
  );
  return new Response(body, { headers: response.headers });
}

@Injectable()
export class ModelService {
  readonly #providers = loadProviders();

  listProviders(): ModelProvider[] {
    return Array.from(this.#providers.values(), ({ info }) => ({ ...info }));
  }

  hasProvider(providerId: string): boolean {
    return this.#providers.has(providerId);
  }

  #resolve(model: ModelReference) {
    // Reject missing or invalid bindings before any history leaves this server.
    const parsed = modelReferenceSchema.safeParse(model);
    if (!parsed.success) throw new ModelError('unavailable');
    const { providerId, modelKey, maxOutputTokens, reasoningEffort } =
      parsed.data;
    const efforts = supportedEfforts(parsed.data);
    if (reasoningEffort !== undefined && !efforts?.includes(reasoningEffort))
      throw new ModelError('unavailable');
    const connection = this.#providers.get(providerId);
    if (!connection?.apiKey) throw new ModelError('unavailable');
    return {
      providerId,
      modelKey,
      maxOutputTokens,
      reasoningEffort,
      baseURL: connection.info.baseUrl,
      apiKey: connection.apiKey,
    };
  }

  assertAvailable(model: ModelReference): void {
    this.#resolve(model);
  }

  attachmentDestination(model: ModelReference): string {
    const { providerId, modelKey, baseURL } = this.#resolve(model);
    return createHash('sha256')
      .update(JSON.stringify([providerId, modelKey, baseURL]))
      .digest('hex');
  }

  async testConnection(
    model: ModelReference,
    signal = new AbortController().signal,
  ): Promise<ModelTestResult> {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    try {
      const stream = this.#generate(
        [{ role: 'user', content: 'Reply only with OK.' }],
        signal,
        model,
        'test',
      );
      for await (const _ of stream) {
        // Drain through finish and [DONE] without retaining or returning text.
      }
      return { status: 'passed', latencyMs: elapsed() };
    } catch (error) {
      return {
        status: 'failed',
        latencyMs: elapsed(),
        reason: error instanceof ModelError ? error.kind : 'upstream',
      };
    }
  }

  streamStep({
    hasGeneratedFile,
    report,
    messages,
    signal,
    reference,
    tools,
    beforeSend,
    reasoning,
  }: ModelStepInput): AsyncGenerator<ModelStepEvent, void, void> {
    return this.#generate(
      messages,
      signal,
      beforeSend ? { ...reference } : reference,
      'chat',
      tools,
      beforeSend,
      report,
      reasoning,
      hasGeneratedFile,
    );
  }

  async *#generate(
    messages: readonly SdkMessage[],
    signal: AbortSignal,
    model: ModelReference,
    mode: 'chat' | 'test',
    tools: readonly ModelTool[] = [],
    beforeSend?: BeforeModelSend,
    report?: ModelReport,
    reasoning?: TurnReasoning,
    hasGeneratedFile?: true,
  ): AsyncGenerator<ModelStepEvent, void, void> {
    if (signal.aborted) throw new ModelError('aborted');
    const {
      apiKey,
      providerId,
      modelKey,
      baseURL,
      maxOutputTokens,
      reasoningEffort,
    } = this.#resolve(model);
    const deepseek = providerId === 'deepseek';
    const thinkingEnabled =
      mode === 'chat' &&
      deepseek &&
      !beforeSend &&
      reasoningEffort !== undefined &&
      reasoningEffort !== 'none';
    const controller = new AbortController();
    const cancel = () => controller.abort(new ModelError('aborted'));
    const timeout = () => controller.abort(new ModelError('timeout'));
    signal.addEventListener('abort', cancel, { once: true });
    let rateLimited = false;
    let overflow = false;
    const connectTimer = setTimeout(timeout, CONNECT_TIMEOUT_MS);
    const totalTimer = setTimeout(
      timeout,
      mode === 'test' ? TEST_TIMEOUT_MS : TOTAL_TIMEOUT_MS,
    );

    try {
      let attempted = false;
      const hasImages = messages.some(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          m.content.some((p) => p.type === 'image'),
      );
      const provider = createOpenAICompatible({
        includeUsage: !!report,
        name: providerId,
        baseURL,
        apiKey,
        transformRequestBody: (body) => {
          if (!deepseek) return body;
          if (!thinkingEnabled)
            return { ...body, thinking: { type: 'disabled' } };
          return {
            ...(reasoning?.transformMessages(body) ?? body),
            thinking: { type: 'enabled' },
            reasoning_effort: reasoningEffort,
          };
        },
        async fetch(input, init) {
          const send = fetch;
          let target = input;
          const request = { ...init, redirect: 'error' as const };
          if (beforeSend) {
            if (attempted) throw new ModelError('upstream');
            attempted = true;
            const endpoint = baseURL + '/chat/completions';
            if (
              input !== endpoint ||
              request.method !== 'POST' ||
              typeof request.body !== 'string'
            )
              throw new ModelError('upstream');
            target = endpoint;
            const body = z
              .object({
                model: z.literal(modelKey),
                messages: z.array(z.unknown()),
                stream: z.literal(true),
                max_tokens: z.number().optional(),
              })
              .safeParse(JSON.parse(request.body));
            if (
              !body.success ||
              body.data.max_tokens !== (maxOutputTokens ?? undefined)
            )
              throw new ModelError('upstream');
            const active = AbortSignal.any([
              controller.signal,
              ...(request.signal ? [request.signal] : []),
            ]);
            active.throwIfAborted();
            const commit = await beforeSend(
              { ...model },
              body.data.messages,
              active,
            );
            active.throwIfAborted();
            // Consume once after serialization. No await or new request
            // construction may separate this guard from the original fetch.
            commit();
          }
          const response = await sendModelRequest(
            send,
            target,
            request,
            mode === 'chat' && !beforeSend,
          );
          // The SDK may wrap fetch exceptions. Keep only the classification
          // of a pre-stream refusal; private, single-use sends stay opaque.
          if (
            mode === 'chat' &&
            !beforeSend &&
            !response.ok &&
            (await rejectedForContext(response, controller.signal))
          ) {
            overflow = true;
            throw new ModelError('upstream');
          }
          clearTimeout(connectTimer);
          rateLimited = response.status === 429;
          if (hasImages && [400, 415, 422].includes(response.status))
            report?.imagesUnsupported();
          return requireDoneFrame(response);
        },
      });
      let failed = false;
      const calls = new ToolCallStream();
      const instructions =
        messages[0]?.role === 'system' ? messages[0] : undefined;
      const result = streamText({
        model: provider.chatModel(modelKey),
        maxOutputTokens:
          mode === 'test'
            ? Math.min(
                maxOutputTokens ?? TEST_OUTPUT_TOKENS,
                TEST_OUTPUT_TOKENS,
              )
            : (maxOutputTokens ?? undefined),
        instructions,
        messages: messages.slice(instructions ? 1 : 0),
        // Deep Agents handles execution and continuation. The transport
        // receives declarations only and always performs a single step.
        tools: tools.length
          ? Object.fromEntries(
              tools.map(({ name, description, inputSchema }) => [
                name,
                {
                  description,
                  inputSchema: jsonSchema(zodSchema(inputSchema).jsonSchema),
                },
              ]),
            )
          : undefined,
        include: { rawChunks: true },
        stopWhen: isStepCount(1),
        abortSignal: controller.signal,
        maxRetries: 0,
        streamRetries: 0,
        telemetry: { isEnabled: false },
        // Override SDK console logging. Errors may contain request/response data.
        onWarning: () => {},
        onError: () => {
          failed = true;
        },
      });

      let hasText = false;
      let usage: AgentUsage | undefined;
      let finishReason: 'stop' | 'tool-calls' | undefined;
      for await (const part of result.stream) {
        controller.signal.throwIfAborted();
        if (part.type === 'error' || part.type === 'abort') {
          throw new ModelError('upstream');
        }
        if (part.type === 'text-delta' && part.text) {
          hasText ||= part.text.trim().length > 0;
          yield { type: 'text-delta', delta: part.text };
        }
        if (part.type === 'raw') {
          calls.read(part.rawValue);
          if (thinkingEnabled && reasoning) {
            const delta = (
              part.rawValue as
                | { choices?: { delta?: { reasoning_content?: unknown } }[] }
                | undefined
            )?.choices?.[0]?.delta?.reasoning_content;
            if (typeof delta === 'string') reasoning.collect(delta);
          }
          if (
            report &&
            part.rawValue &&
            typeof part.rawValue === 'object' &&
            'usage' in part.rawValue
          )
            usage = readUsage(part.rawValue) ?? usage;
        }
        if (part.type === 'tool-call') {
          if (!tools.length) throw new ModelError('upstream');
          calls.add(part);
        }
        if (part.type === 'finish') {
          if (part.finishReason === 'stop') finishReason = 'stop';
          if (
            part.finishReason === 'tool-calls' &&
            part.rawFinishReason === 'tool_calls'
          ) {
            finishReason = 'tool-calls';
          }
        }
      }
      controller.signal.throwIfAborted();
      if (failed || !finishReason) throw new ModelError('upstream');
      if (finishReason === 'stop') {
        if ((!hasText && !hasGeneratedFile) || calls.started)
          throw new ModelError('upstream');
      } else {
        if (!tools.length) throw new ModelError('upstream');
        for (const call of calls.complete()) {
          yield call;
          controller.signal.throwIfAborted();
        }
      }
      report?.usage(usage);
      yield { type: 'finish', finishReason };
    } catch {
      // Only our own abort reasons are safe to expose to the caller.
      controller.signal.throwIfAborted();
      if (overflow) throw new ContextOverflowError();
      throw new ModelError('upstream', rateLimited);
    } finally {
      signal.removeEventListener('abort', cancel);
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      controller.abort();
    }
  }
}

import { randomUUID } from 'node:crypto';
import {
  ErrorCode,
  type AgentUsage,
  type TemporaryMessage,
} from '@best/contracts';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { createUIMessageStreamResponse, type UIMessageChunk } from 'ai';
import { ModelCatalogService } from '../../admin/model/model-catalog.service.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { BoundChatModel } from '../model/bound-chat-model.js';
import {
  ModelError,
  ModelService,
  TOTAL_TIMEOUT_MS,
} from '../model/model.service.js';
import { createChatParts } from '../chat/chat-parts.js';
import { turnUsage } from '../chat/turn-usage.js';
import { generationError } from '../chat/generation-error.js';
import { attachmentMeta } from '../conversation/attachments.js';
import { ToolError } from '../runtime/tool-policy.js';

const UNSUPPORTED_IMAGE = '当前模型不支持图片，请移除图片或切换模型';
const timeout = Symbol('timeout');

function errorReason(error: unknown): string {
  if (error instanceof ToolError) return error.reason;
  if (error instanceof ModelError)
    return error.rateLimited ? 'rate-limit' : error.kind;
  return 'upstream';
}

@Injectable()
export class TemporaryChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: ModelCatalogService,
    private readonly models: ModelService,
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  async send(
    login: AuthLogin | null,
    parsed: TemporaryMessage,
    signal: AbortSignal,
    detachRequest: () => void = () => {},
  ): Promise<Response> {
    if (!login) throw new BusinessException(ErrorCode.UNAUTHORIZED);
    const reference = await this.prisma.$transaction((tx) =>
      parsed.purpose === 'translation'
        ? this.catalog.resolveTranslationModel(tx, login.userId, parsed.modelId)
        : this.catalog.resolveModel(tx, login.userId, parsed.modelId),
    );
    const model = {
      ...reference,
      ...(parsed.reasoningEffort !== undefined && {
        reasoningEffort: parsed.reasoningEffort,
      }),
    };
    try {
      this.models.assertAvailable(model);
    } catch {
      throw new ServiceUnavailableException();
    }
    if (parsed.attachments?.length) attachmentMeta(parsed.attachments);

    const questionId = randomUUID();
    const messages = [
      ...(parsed.history ?? []).map((item) =>
        item.role === 'assistant'
          ? new AIMessage(item.content)
          : new HumanMessage(item.content),
      ),
      new HumanMessage({ content: parsed.content, id: questionId }),
    ];
    const parts = createChatParts(randomUUID());

    // The incoming request signal can close before the answer starts streaming.
    const before = new AbortController();
    const onAbort = () => before.abort();
    if (signal.aborted) before.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => before.abort(timeout), TOTAL_TIMEOUT_MS);
    // Register before the session is first read upstream.
    const lifetime = this.sessions.watch(login, before.signal);
    const models = this.models;
    const events = generate(lifetime);

    let cancelled = false;
    async function* generate(
      abort: AbortSignal,
    ): AsyncGenerator<UIMessageChunk, void> {
      yield* parts.start;
      let errorText: string | undefined;
      let usage: AgentUsage | undefined;
      try {
        abort.throwIfAborted();
        const bound = new BoundChatModel(models, model, [], abort, {
          questionId,
          ...(parsed.attachments && { attachments: parsed.attachments }),
          report: {
            usage(value) {
              usage = value;
            },
            imagesUnsupported() {
              errorText = UNSUPPORTED_IMAGE;
            },
          },
        });
        // This text-only run uses the model boundary without a persisted graph
        // or a LangChain run manager that might record transient prompts.
        const started = performance.now();
        for await (const chunk of bound._streamResponseChunks(messages, {
          signal: abort,
        })) {
          abort.throwIfAborted();
          if (chunk.text) yield* parts.text(chunk.text);
        }
        abort.throwIfAborted();
        if (errorText) throw new Error('unsupported');
        const finalChunks = parts.finish();
        const reported =
          usage && turnUsage([usage], model, performance.now() - started);
        if (reported) yield* parts.usage(reported);
        yield* finalChunks;
      } catch (error) {
        if (cancelled) return;
        if (errorText)
          yield { type: 'error', errorText } satisfies UIMessageChunk;
        else if (abort.reason === timeout)
          yield {
            type: 'error',
            errorText: generationError('turn-timeout'),
          } satisfies UIMessageChunk;
        else if (abort.aborted)
          yield { type: 'abort' } satisfies UIMessageChunk;
        else
          yield {
            type: 'error',
            errorText: generationError(errorReason(error)),
          } satisfies UIMessageChunk;
      }
    }

    async function read(
      controller: ReadableStreamDefaultController<UIMessageChunk>,
    ) {
      const result = await events.next();
      if (cancelled) {
        if (result.done) finish();
        return;
      }
      if (result.done) {
        finish();
        detachRequest();
        controller.close();
        return;
      }
      controller.enqueue(result.value);
    }
    function finish() {
      clearTimeout(timer);
      before.abort();
    }

    return createUIMessageStreamResponse({
      headers: { 'Cache-Control': 'no-store, no-transform' },
      stream: new ReadableStream<UIMessageChunk>(
        {
          start: read,
          pull: read,
          async cancel() {
            cancelled = true;
            finish();
            await events.return();
          },
        },
        { highWaterMark: 0 },
      ),
    });
  }
}

import {
  CHAT_ACTIVITY_LIMITS,
  CLOUD_GENERATION_ERRORS,
  cloudSpeedFrameSchema,
  cloudUsageFrameSchema,
  type AgentUsage,
  canUpdateChatActivity,
  chatActivityPartSchema,
  chatMessageSchema,
  conversationParamsSchema,
  errorResponseSchema,
  isChatActivityActive,
  isUnknownChatActivity,
  readChatMessageSchema,
  sendMessageSchema,
  sendPluginMessageSchema,
  successResponseSchema,
  temporaryMessageSchema,
  type ChatActivity,
  type ChatActivityPart,
  type ChatMessage,
  type TemporaryMessage,
} from "@best/contracts";
import {
  parseJsonEventStream,
  uiMessageChunkSchema,
  type ChatTransport,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { z } from "zod";
import { ApiError, HttpError, type ApiClient } from "@best/api-client";

const requestSchema = z.object({
  conversationId: conversationParamsSchema.shape.id,
  input: z.union([sendMessageSchema, sendPluginMessageSchema]),
});
const duplicateSchema = successResponseSchema(readChatMessageSchema).strict();
const pluginDuplicate = successResponseSchema(
  chatMessageSchema.refine((message) => !message.retryable),
).strict();

// Validate original frames, before the SDK can discard unexpected payloads.
const answerFrame = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"),
    messageId: chatMessageSchema.shape.id,
  }),
  z.strictObject({ type: z.literal("text-start"), id: z.string() }),
  z.strictObject({
    type: z.literal("text-delta"),
    id: z.string(),
    delta: z.string(),
  }),
  z.strictObject({ type: z.literal("text-end"), id: z.string() }),
  chatActivityPartSchema,
  cloudSpeedFrameSchema,
  cloudUsageFrameSchema,
  z.strictObject({
    type: z.literal("finish"),
    finishReason: z.literal("stop"),
  }),
  z.strictObject({ type: z.literal("abort") }),
  z.strictObject({ type: z.literal("error"), errorText: z.string() }),
]);

const skillUnavailable = "技能不可用或已变更，请重新选择";
const imageUnsupported = "当前模型不支持图片，请移除图片或切换模型";
const fileQuota = "文件库空间不足，请删除不再使用的文件后重试。";
const fileUnavailable = "引用的文件已删除或不可用，请从文件库重新选择。";
const cloudErrors = new Set<string>(Object.values(CLOUD_GENERATION_ERRORS));
export class AttachmentError extends ApiError {
  constructor(message: string, response?: Response) {
    super("business", message, response);
  }
}
const skillTooLong = "技能内容过长，请精简后重试";

export class SkillError extends ApiError {
  constructor(
    message: typeof skillUnavailable | typeof skillTooLong,
    response?: Response,
  ) {
    super("business", message, response);
  }
}

export class DuplicateMessageError extends Error {
  readonly existing: ChatMessage;

  constructor(existing: ChatMessage) {
    super("这条消息已发送，请核对会话记录");
    this.name = "DuplicateMessageError";
    this.existing = existing;
  }
}

function invalidStream() {
  return new ApiError("parse", "回答传输中断，请核对会话记录");
}

// Scope IDs and state to one request. The SDK uses loose objects, so rebuild
// allowed text chunks without provider metadata or arbitrary extra fields.
type OnActivity = (assistantId: string, part: ChatActivityPart) => void;

type OnUsage = (assistantId: string, usage: AgentUsage) => void;
function answerProtocol(onActivity?: OnActivity, onUsage?: OnUsage) {
  const activities = new Map<string, ChatActivity>();
  let frames = 0;
  let messageId: string | undefined;
  let textId: string | undefined;
  let segment = 0;
  let inserted = false;
  let counted = false;
  let speed: number | undefined;

  return (chunk: UIMessageChunk): UIMessageChunk | undefined => {
    if (chunk.type === "abort") throw new ApiError("abort", "回答已停止");
    if (chunk.type === "error") {
      if (chunk.errorText === imageUnsupported)
        throw new AttachmentError(imageUnsupported);
      if (
        chunk.errorText === skillUnavailable ||
        chunk.errorText === skillTooLong
      )
        throw new SkillError(chunk.errorText);
      if (cloudErrors.has(chunk.errorText))
        throw new ApiError("business", chunk.errorText);
      throw new ApiError("business", "回答生成失败");
    }
    if (!messageId) {
      if (
        chunk.type !== "start" ||
        !chatMessageSchema.shape.id.safeParse(chunk.messageId).success
      )
        throw invalidStream();
      messageId = chunk.messageId;
      return { type: "start", messageId };
    }
    if (speed !== undefined && chunk.type !== "data-usage") throw invalidStream();
    if (chunk.type === "text-start") {
      const expected = segment ? `${messageId}:${segment}` : messageId;
      if (textId || (segment && !inserted) || chunk.id !== expected)
        throw invalidStream();
      segment++;
      inserted = false;
      textId = chunk.id;
      return { type: chunk.type, id: textId };
    }
    if (!segment) throw invalidStream();
    if (chunk.type === "data-output-speed") {
      const value = cloudSpeedFrameSchema.shape.data.safeParse(chunk.data);
      if (counted || !value.success || ++frames > CHAT_ACTIVITY_LIMITS.frames)
        throw invalidStream();
      speed = value.data;
      return;
    }
    if (chunk.type === "data-usage") {
      const usage = cloudUsageFrameSchema.shape.data.safeParse(chunk.data);
      if (counted || !usage.success) throw invalidStream();
      counted = true;
      onUsage?.(messageId, {
        ...usage.data,
        scope: "turn",
        ...(usage.data.window !== undefined && { estimated: true }),
        ...(speed !== undefined && { tokensPerSecond: speed }),
      });
      speed = undefined;
      return;
    }
    switch (chunk.type) {
      case "text-delta":
        if (chunk.id !== textId) throw invalidStream();
        return { type: chunk.type, id: textId, delta: chunk.delta };
      case "text-end":
        if (chunk.id !== textId) throw invalidStream();
        textId = undefined;
        return { type: chunk.type, id: chunk.id };
      case "finish":
        if (
          textId ||
          chunk.finishReason !== "stop" ||
          [...activities.values()].some(isChatActivityActive)
        )
          throw invalidStream();
        return { type: "finish", finishReason: "stop" };
      default: {
        if (
          !chunk.type.startsWith("data-") ||
          ++frames > CHAT_ACTIVITY_LIMITS.frames
        )
          throw invalidStream();
        if (
          chunk.type !== "data-activity" ||
          ("data" in chunk && isUnknownChatActivity(chunk.data))
        ) {
          if (!textId) inserted = true;
          return;
        }
        const part = chatActivityPartSchema.safeParse(chunk).data;
        if (!part || part.id === messageId.toLowerCase()) throw invalidStream();
        const previous = activities.get(part.id);
        if (!previous) {
          if (textId || activities.size >= CHAT_ACTIVITY_LIMITS.parts)
            throw invalidStream();
          inserted = true;
        }
        if (!canUpdateChatActivity(previous, part.data)) throw invalidStream();
        activities.set(part.id, part.data);
        onActivity?.(messageId, part);
        return part;
      }
    }
  };
}

function readAnswer(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  request: AbortController,
  plugin: boolean,
  onActivity?: OnActivity,
  onUsage?: OnUsage,
) {
  // The SDK filters [DONE]. Keep only the final marker's worth of bytes so a
  // truncated response cannot commit a finish, even if its JSON was complete.
  const tailSize = "\ndata: [DONE]\r\n\r\n".length;
  let tail = "";
  const decoder = new TextDecoder();
  const stream = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        tail = (tail + decoder.decode(bytes.subarray(-tailSize))).slice(
          -tailSize,
        );
        controller.enqueue(bytes);
      },
    }),
    { signal },
  );
  const reader = parseJsonEventStream({
    stream,
    schema: uiMessageChunkSchema,
  }).getReader();

  let report: { id: string; usage: AgentUsage } | undefined;
  const accept = answerProtocol(onActivity, (id, usage) => {
    report = { id, usage };
  });

  function cancel() {
    request.abort();
    return reader.cancel().catch(() => {});
  }

  return new ReadableStream<UIMessageChunk>({
    cancel,
    async pull(controller) {
      try {
        let chunk: UIMessageChunk | undefined;
        do {
          const { done, value } = await reader.read();
          signal.throwIfAborted();
          if (done || !value.success) throw invalidStream();
          if (plugin && value.value.type === "data-output-speed")
            throw invalidStream();
          // Keep the old read-side rule for future, display-only data.
          const legacyDisplay =
            !plugin &&
            value.value.type !== "data-usage" &&
            value.value.type !== "data-output-speed" &&
            value.value.type.startsWith("data-") &&
            (value.value.type !== "data-activity" ||
              ("data" in value.value &&
                isUnknownChatActivity(value.value.data)));
          if (!legacyDisplay) {
            const original = answerFrame.safeParse(value.rawValue);
            if (!original.success) throw invalidStream();
            chunk = accept(original.data);
          } else chunk = accept(value.value);
        } while (!chunk);
        if (chunk.type === "finish") {
          if (
            !(await reader.read()).done ||
            !/\ndata: ?\[DONE\]\r?\n\r?\n$/.test(tail)
          ) {
            throw invalidStream();
          }
          signal.throwIfAborted();
          if (report) onUsage?.(report.id, report.usage);
        }
        controller.enqueue(chunk);
        if (chunk.type === "finish") controller.close();
      } catch (error) {
        void cancel();
        throw error;
      }
    },
  });
}

export function createChatTransport(
  raw: ApiClient["raw"],
  onActivity?: OnActivity,
  onUsage?: OnUsage,
): ChatTransport<UIMessage> {
  return {
    async reconnectToStream() {
      return null;
    },
    async sendMessages({ body, abortSignal, trigger }) {
      // SDK messages, metadata, headers and chatId are never part of this API.
      const parsed = requestSchema.safeParse(body);
      if (!parsed.success)
        throw new ApiError("validation", "会话或消息格式无效");
      const { conversationId, input } = parsed.data;
      const plugin = "pluginSelection" in input;
      if (plugin && trigger !== "submit-message")
        throw new ApiError("validation", "插件消息仅限本轮新问题");
      const path = plugin ? "plugin-messages" : "messages";
      const request = new AbortController();
      const signal = abortSignal
        ? AbortSignal.any([abortSignal, request.signal])
        : request.signal;
      const response = await raw(
        `/api/agent/conversations/${conversationId}/${path}`,
        {
          baseUrl: window.location.origin,
          method: "POST",
          body: input,
          replay: false,
          cache: "no-store",
          signal,
          // Server generation may last 30min; leave 1min for final persistence.
          timeoutMs: 31 * 60_000,
        },
      );
      const mime = response.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase();
      const errorCode = response.headers.get("x-chat-error");
      if (
        !response.ok &&
        (errorCode === "attachments-required" ||
          errorCode === "images-unsupported" ||
          errorCode === "file-quota")
      ) {
        request.abort();
        throw new AttachmentError(
          errorCode === "images-unsupported"
            ? imageUnsupported
            : errorCode === "file-quota"
              ? fileQuota
              : "请重新选择附件后发起新消息。",
          response,
        );
      }
      if (
        response.status === 409 &&
        response.headers.get("x-chat-error") === "skill-unavailable"
      ) {
        request.abort();
        throw new SkillError(skillUnavailable, response);
      }
      if (
        response.status === 404 &&
        "fileRefs" in input &&
        input.fileRefs?.length
      ) {
        request.abort();
        throw new AttachmentError(fileUnavailable, response);
      }
      if (mime === "application/json" || mime?.endsWith("+json")) {
        const data: unknown = await response.json().catch((error: unknown) => {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        });
        signal.throwIfAborted();
        if (!response.ok) throw new HttpError(response, data);
        if (errorResponseSchema.safeParse(data).success) {
          throw new ApiError("business", "发送失败", response, data);
        }
        const existing = (plugin ? pluginDuplicate : duplicateSchema).safeParse(
          data,
        ).data?.data;
        if (
          response.status !== 200 ||
          existing?.role !== "assistant" ||
          existing.conversationId !== conversationId ||
          existing.clientMessageId !== input.clientMessageId
        ) {
          throw new ApiError("validation", "消息响应无效", response);
        }
        throw new DuplicateMessageError(existing);
      }
      if (
        response.status !== 200 ||
        mime !== "text/event-stream" ||
        response.headers.get("x-vercel-ai-ui-message-stream") !== "v1" ||
        !response.body
      ) {
        request.abort();
        if (!response.ok) throw new HttpError(response, undefined);
        throw invalidStream();
      }
      return readAnswer(
        response.body,
        signal,
        request,
        plugin,
        onActivity,
        onUsage,
      );
    },
  };
}

export async function sendTemporaryMessage(
  raw: ApiClient["raw"],
  input: TemporaryMessage,
  signal: AbortSignal,
  onUsage?: OnUsage,
): Promise<ReadableStream<UIMessageChunk>> {
  const parsed = temporaryMessageSchema.safeParse(input);
  if (!parsed.success)
    throw new ApiError("validation", "临时消息格式无效");
  const request = new AbortController();
  const mergedSignal = AbortSignal.any([signal, request.signal]);
  const response = await raw("/api/agent/temporary-messages", {
    baseUrl: window.location.origin,
    method: "POST",
    body: parsed.data,
    replay: false,
    cache: "no-store",
    signal: mergedSignal,
    timeoutMs: 150 * 1000,
  });
  const mime = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (
    response.status !== 200 ||
    mime !== "text/event-stream" ||
    response.headers.get("x-vercel-ai-ui-message-stream") !== "v1" ||
    !response.body
  ) {
    request.abort();
    if (!response.ok) throw new HttpError(response, undefined);
    throw invalidStream();
  }
  return readAnswer(
    response.body,
    mergedSignal,
    request,
    false,
    undefined,
    onUsage,
  );
}

import {
  CLOUD_GENERATION_ERRORS,
  type ChatMessage,
  type MessageList,
  type SendMessageDto,
  type SendPluginMessage,
} from "@best/contracts";
import type { UIMessage } from "ai";
import { ApiError } from "@best/api-client";
import { cloudMessageParts } from "@best/message-core";
import { liveContent } from "./chat-activity";

export type Turn = {
  conversationId: string;
  modelId?: string;
  input: SendMessageDto | SendPluginMessage;
  attachmentNames?: string[];
  createdAt: string;
  status: ChatMessage["status"];
  existing?: ChatMessage;
};

export function historyMessages(conversationId: string, pages: MessageList[]) {
  // Pages arrive newest first, but each page is already in reading order.
  const messages = new Map<string, ChatMessage>();
  const latest = pages[0]?.list.at(-1);
  for (const page of pages.slice().reverse()) {
    for (const message of page.list) {
      if (message.conversationId !== conversationId) continue;
      if (!message.redacted && messages.get(message.id)?.redacted) continue;
      // A previous page can never grant a retry, even after a cursor overlap.
      if (message.retryable && message !== latest) {
        const { retryable: _, ...hidden } = message;
        messages.set(message.id, hidden);
      } else {
        messages.set(message.id, message);
      }
    }
  }
  return [...messages.values()];
}

export function retryableAssistant(last?: ChatMessage) {
  return last?.role === "assistant" &&
    last.parentId &&
    (!last.redacted || last.retryable === true) &&
    (last.status === "stopped" || last.status === "failed")
    ? last.id
    : null;
}

export function presentTurn(
  history: ChatMessage[],
  turn: Turn,
  live?: UIMessage,
) {
  const { input, conversationId, createdAt, existing } = turn;
  const { clientMessageId } = input;
  const sameTurn = history.filter(
    (item) => item.clientMessageId === clientMessageId,
  );
  const question = sameTurn.find((item) => item.role === "user");
  const answer = sameTurn.find((item) => item.role === "assistant");
  const messages = history.slice();
  const fields = {
    conversationId,
    clientMessageId,
    createdAt,
    updatedAt: createdAt,
  };

  // The server assigns the question ID. A retry has only an assistant row.
  if ("content" in input && !question && !answer) {
    messages.push({
      ...fields,
      id: clientMessageId,
      role: "user",
      content: input.content,
      ...(turn.attachmentNames?.length && {
        attachmentNames: turn.attachmentNames,
      }),
      status: "completed",
      parentId: null,
    });
  }
  if (existing) {
    if (!answer) messages.push(existing);
    else if (
      answer.id === existing.id &&
      existing.redacted &&
      !answer.redacted
    ) {
      messages[messages.indexOf(answer)] = existing;
    } else if (
      answer.id === existing.id &&
      !answer.redacted &&
      !answer.skill &&
      existing.skill
    ) {
      // A duplicate can include usage recorded after the last history read.
      messages[messages.indexOf(answer)] = { ...answer, skill: existing.skill };
    }
    return messages;
  }
  if (live?.role !== "assistant") return messages;
  const snapshot = liveContent(live);
  if (answer) {
    // A read can race the final checkpoint, especially after Stop.
    if (
      answer.id === live.id &&
      !answer.redacted &&
      answer.status !== "completed" &&
      (!answer.activities || answer.status === "generating") &&
      snapshot.content.startsWith(answer.content)
    ) {
      const status =
        answer.status === "generating" && snapshot.activities
          ? turn.status
          : answer.status;
      const updated = { ...answer, ...snapshot, status };
      if (updated.partsVersion === 1) updated.parts = cloudMessageParts(updated);
      messages[messages.indexOf(answer)] = updated;
    }
  } else {
    const parentId =
      "retryOf" in input
        ? history.find((message) => message.id === input.retryOf)?.parentId
        : (question?.id ?? clientMessageId);
    messages.push({
      ...fields,
      id: live.id,
      role: "assistant",
      ...(turn.modelId && { modelId: turn.modelId }),
      ...snapshot,
      status: turn.status,
      parentId: parentId ?? null,
    });
  }
  return messages;
}

export function chatError(error: unknown, fallback: string) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return "请求未被接受，请检查消息或重新加载会话。";
      case 401:
        return "登录状态需要验证，请重新加载，必要时重新登录。";
      case 403:
        return "请求被拒绝，请确认登录状态后再试。";
      case 404:
        return "会话不存在或无权访问，请选择其他会话。";
      case 409:
        return "会话状态已变化，请核对最新记录后再试。";
      case 429:
        return "发送过于频繁，请稍后再试。";
      case 503:
        return "回答服务暂不可用，请稍后再试。";
    }
    if (error.kind === "timeout") return "请求超时，请重新加载并核对记录。";
    if (error.kind === "network") return "网络连接中断，请检查网络并重新加载。";
    if (
      error.kind === "business" &&
      (Object.values(CLOUD_GENERATION_ERRORS) as string[]).includes(error.message)
    )
      return error.message;
  }
  if (error instanceof TypeError) return "连接失败，请检查网络并重新加载。";
  return fallback;
}

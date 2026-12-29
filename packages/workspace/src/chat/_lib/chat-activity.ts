import {
  chatActivityPartSchema,
  chatMessageSchema,
  isChatActivityActive,
  type ChatActivityEntry,
  type ChatActivityPart,
  type ChatMessage,
} from "@best/contracts";
import type { UIMessage } from "ai";
import { cloudMessageParts } from "@best/message-core";

export type AnswerPart = { type: "text"; text: string } | ChatActivityPart;

export function liveContent(live: UIMessage) {
  let content = "";
  const activities: ChatActivityEntry[] = [];
  for (const part of live.parts) {
    if (part.type === "text") content += part.text;
    if (part.type !== "data-activity" || live.role !== "assistant") continue;
    const activity = chatActivityPartSchema.safeParse(part).data;
    if (activity) activities.push({ offset: content.length, part: activity });
  }
  return activities.length ? { content, activities } : { content };
}

// A disconnected stream says nothing about a remote process's exit code.
// Settle the display only, without modifying the SDK or the history cache.
function displayPart(part: ChatActivityPart, status: ChatMessage["status"]): ChatActivityPart {
  if (!isChatActivityActive(part.data) || status === "generating") return part;
  return {
    ...part,
    data: { ...part.data, status: status === "stopped" ? "cancelled" : "failed" },
  };
}

export function displayParts(message: ChatMessage) {
  if (message.redacted)
    return cloudMessageParts({ id: message.id, content: message.content ? "当前无权查看此回答" : "" });
  if (message.partsVersion === 1 && message.parts) return message.parts;
  // Legacy rows and the AI SDK stream use the same boundaries and IDs.
  const activities = message.activities && chatMessageSchema.safeParse(message).data?.activities;
  return cloudMessageParts({ ...message, activities });
}

export function messageParts(message: ChatMessage): AnswerPart[] {
  return displayParts(message).flatMap<AnswerPart>((part) => {
    if (part.type === "markdown") return [{ type: "text", text: part.text }];
    if ((part.type === "tool" || part.type === "reasoning" || part.type === "todo-list") && part.activity)
      return [displayPart(part.activity, message.status)];
    return [];
  });
}

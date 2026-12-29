import {
  isChatActivityActive,
  type ChatActivity,
  type ChatMessage,
} from "@best/contracts";
import { messageParts } from "./chat-activity";

export type CloudSubagent = {
  id: string;
  modelId: string;
  data: Extract<ChatActivity, { kind: "subagent" }>;
};

// Merge by message + activity id (case-insensitive). Later snapshots win,
// except a late active snapshot never overwrites a terminal state.
export function collectCloudSubagents(
  messages: readonly ChatMessage[],
  conversationId: string | null,
  validModelIds: readonly string[],
): CloudSubagent[] {
  if (!conversationId) return [];
  const valid = new Set(validModelIds);
  const denied = new Set<string>();
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      message.conversationId !== conversationId
    )
      continue;
    if (message.redacted || !message.modelId || !valid.has(message.modelId)) {
      denied.add(message.id.toLowerCase());
    }
  }
  const entries = new Map<string, CloudSubagent>();
  for (const message of messages) {
    if (
      message.role !== "assistant" ||
      message.conversationId !== conversationId
    )
      continue;
    if (
      denied.has(message.id.toLowerCase()) ||
      !message.modelId ||
      message.redacted
    )
      continue;
    const hasSubagents =
      message.partsVersion === 1 && message.parts
        ? message.parts.some(
            (part) =>
              part.type === "tool" && part.activity?.data.kind === "subagent",
          )
        : message.activities?.some(
            (entry) => entry.part.data.kind === "subagent",
          );
    if (!hasSubagents) continue;
    for (const part of messageParts(message)) {
      if (part.type !== "data-activity" || part.data.kind !== "subagent")
        continue;
      const id = message.id.toLowerCase() + ":" + part.id.toLowerCase();
      const previous = entries.get(id);
      if (
        previous &&
        !isChatActivityActive(previous.data) &&
        isChatActivityActive(part.data)
      )
        continue;
      entries.set(id, { id, modelId: message.modelId, data: part.data });
    }
  }
  return [...entries.values()].reverse();
}

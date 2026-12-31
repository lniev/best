import {
  isChatActivityActive,
  type ChatActivity,
  type ChatMessage,
} from "@best/contracts";
import { displayParts, messageParts } from "./chat-activity";
import type { ChatModel } from "./chat-view";
import { activityDetails } from "../_components/activity-details";
import { subagentTitle, type SubagentItem } from "./subagent-activity";

export type CloudSubagent = {
  id: string;
  messageId: string;
  modelId: string;
  data: Extract<ChatActivity, { kind: "subagent" }>;
};

export const cloudAgentRoles = { analyst: "分析", reviewer: "审查" };

// One marker at the first delegation keeps the group in place as parallel
// results arrive. Other markers remain transparent to Markdown and tool runs.
export function inlineCloudParts(message: ChatMessage, showSubagents: boolean) {
  const source = displayParts(message);
  const first = source.find(
    (part) => part.type === "tool" && part.activity?.data.kind === "subagent",
  );
  if (!first) return { parts: source, anchor: undefined };
  const anchor = showSubagents ? first.id : undefined;
  const parts: typeof source = [];
  let hidden = false;
  for (const part of source) {
    if (part.type === "tool" && part.activity?.data.kind === "subagent" && part.id !== anchor) {
      hidden = true;
      continue;
    }
    const previous = parts.at(-1);
    if (hidden && part.type === "markdown" && previous?.type === "markdown")
      parts[parts.length - 1] = { ...previous, text: previous.text + part.text };
    else parts.push(part);
    hidden = false;
  }
  return { parts, anchor };
}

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
      entries.set(id, { id, messageId: message.id, modelId: message.modelId, data: part.data });
    }
  }
  return [...entries.values()].reverse();
}

// The inspector is newest-first. Inline groups follow the original dispatch
// order and never include tasks belonging to another assistant message.
export function inlineCloudSubagents(
  messages: readonly ChatMessage[],
  conversationId: string | null,
  model: ChatModel | null,
) {
  const groups = new Map<string, SubagentItem[]>();
  if (!conversationId || model?.kind !== "select" || model.revoked || !model.selected)
    return groups;
  const names = new Map(model.options.map((item) => [item.id, item.name]));
  const visible = collectCloudSubagents(messages, conversationId, [...names.keys()]);
  for (const { id, messageId, modelId, data } of visible.reverse()) {
    const items = groups.get(messageId) ?? [];
    const role = cloudAgentRoles[data.agent];
    const task = data.task?.trim();
    items.push({
      id,
      title: subagentTitle(task, role + "任务"),
      task,
      status: data.status,
      provider: role,
      model: names.get(modelId),
      result: data.status === "completed" ? data.result?.trim() : undefined,
      ...activityDetails(data),
    });
    groups.set(messageId, items);
  }
  return groups;
}

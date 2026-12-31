import { findInMessage } from "@best/message-core";
import type { PartMessage } from "@best/contracts";

export type SearchTarget = { term: string; partId?: string; messageId?: string };
export type Location = Pick<SearchTarget, "messageId" | "partId">;

export function partHits(messages: readonly PartMessage[], term: string) {
  return messages.flatMap((message) =>
    findInMessage(message.parts, term).map((hit) => ({ ...hit, messageId: message.id })));
}

// Part IDs are only unique inside a message. A previous selection can
// disappear after redaction, and loading older messages changes its index.
export function hitIndex(hits: readonly Location[], selected?: Location) {
  if (!selected?.partId && !selected?.messageId) return 0;
  return Math.max(0, hits.findIndex(hit =>
    (!selected.partId || hit.partId === selected.partId) &&
    (!selected.messageId || hit.messageId === selected.messageId)));
}

export function locateHit(view: HTMLElement, messageId: string, partId: string) {
  const container = view.querySelector<HTMLElement>(`[data-message-container="${CSS.escape(messageId)}"]`);
  // Local task transcripts use task-prefixed part IDs and have no per-message
  // wrappers. Cloud messages can share part IDs but own separate containers.
  const part = (container ?? view).querySelector<HTMLElement>(
    `[data-message-part="${CSS.escape(partId)}"]`,
  );
  if (part) return part.hidden ? part.parentElement : part;
  return container;
}

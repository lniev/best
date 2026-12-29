import type { Conversation } from "@best/contracts";

export function groupConversations(conversations: Conversation[]) {
  const seen = new Set<string>();
  const pinned: Conversation[] = [];
  const recent: Conversation[] = [];
  for (const row of conversations) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    (row.pinnedAt ? pinned : recent).push(row);
  }
  const groups: [string, Conversation[]][] = [];
  if (pinned.length) groups.push(["置顶", pinned]);
  if (recent.length) groups.push(["最近", recent]);
  return groups;
}

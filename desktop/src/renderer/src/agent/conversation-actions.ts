import type { LocalSnapshot } from "@best/desktop-sdk";

export function hasConversationBranches(
  snapshot: LocalSnapshot,
  id: string,
): boolean {
  return (
    !!snapshot.branches?.some((b) => b.parentConversationId === id) ||
    !!snapshot.archivedConversations?.some(
      (row) =>
        row.parentConversationId === id ||
        (row.conversationId === id && row.count > 1),
    )
  );
}

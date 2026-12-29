import type { Conversation, ConversationList } from "@best/contracts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";

export const conversationKeys = {
  lists: (userId: number) => ["chat", userId, "conversations"] as const,
  detail: (userId: number, id: string) =>
    ["chat", userId, "conversation", id] as const,
  messages: (userId: number, id: string) =>
    ["chat", userId, "messages", id] as const,
};

export function applyConversationChange(
  client: QueryClient,
  userId: number,
  id: string,
  updated: Conversation | null,
) {
  const lists = { queryKey: conversationKeys.lists(userId) };
  const detail = { queryKey: conversationKeys.detail(userId, id) };
  // Cancel even a first-page read. A reply started before the write must
  // never undo it, and cached cursors cannot establish new search membership.
  void client.cancelQueries(lists);
  client.removeQueries({ ...lists, type: "inactive" });
  if (updated) {
    void client.cancelQueries(detail);
    client.setQueryData(detail.queryKey, updated);
  } else {
    client.removeQueries(detail);
    client.removeQueries({ queryKey: conversationKeys.messages(userId, id) });
  }
  client.setQueriesData<InfiniteData<ConversationList>>(
    lists,
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          list: updated
            ? page.list.map((row) => (row.id === id ? updated : row))
            : page.list.filter((row) => row.id !== id),
        })),
      },
  );
  // Only the server can reorder across pages or match text in older messages.
  void client.invalidateQueries(lists);
}

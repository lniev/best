import {
  conversationSchema,
  readMessageListSchema,
  type ChatMessage,
} from "@best/contracts";

export type ChatAnchorReader = {
  // Check the same login and active conversation before and after each read.
  current(conversationId: string): boolean;
  getConversation(id: string, signal: AbortSignal): Promise<unknown>;
  listMessages(
    id: string,
    query: { cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<unknown>;
};

export function isChatQuestion(message: ChatMessage, conversationId: string) {
  return (
    message.conversationId === conversationId &&
    message.role === "user" &&
    message.status === "completed" &&
    message.parentId === null &&
    !message.redacted &&
    message.id !== message.clientMessageId &&
    !!message.content.trim()
  );
}

// Only the platform can supply authenticated, uncached history. Never ask
// a plugin or the renderer to supply a message or attest to its ownership.
export async function verifyChatAnchor(
  anchor: Readonly<{ conversationId: string; messageId: string }>,
  signal: AbortSignal,
  reader: ChatAnchorReader,
): Promise<boolean> {
  try {
    const { conversationId, messageId } = anchor;
    const current = () =>
      !signal.aborted && reader.current(conversationId) === true;
    const id = conversationSchema.shape.id;
    if (
      !id.safeParse(conversationId).success ||
      !id.safeParse(messageId).success ||
      !current()
    )
      return false;
    const conversation = conversationSchema.parse(
      await reader.getConversation(conversationId, signal),
    );
    if (conversation.id !== conversationId || !current()) return false;

    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = readMessageListSchema.parse(
        await reader.listMessages(
          conversationId,
          { limit: 100, cursor },
          signal,
        ),
      );
      if (!current() || !page.list.length || page.list.length > 100)
        return false;
      let found: ChatMessage | undefined;
      for (const message of page.list) {
        if (message.conversationId !== conversationId || seen.has(message.id))
          return false;
        seen.add(message.id);
        if (message.id === messageId) found = message;
      }
      if (found) return isChatQuestion(found, conversationId);
      cursor = page.nextCursor ?? undefined;
      if (cursor && cursors.has(cursor)) return false;
      if (cursor) cursors.add(cursor);
    } while (cursor);
  } catch {
    // Deleted, inaccessible, malformed and interrupted reads all fail closed.
  }
  return false;
}

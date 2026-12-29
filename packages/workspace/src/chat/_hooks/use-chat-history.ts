import { useWorkspaceApi, type GeneratedApi } from "../../api";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ApiError } from "@best/api-client";
import { getConversation, listMessages } from "../_lib/chat-api";
import { isChatQuestion } from "../_lib/chat-anchor";
import { historyMessages } from "../_lib/chat-state";
import { conversationKeys } from "../_lib/conversation-cache";
import { useConversationList } from "./use-conversation-list";

const pagination = {
  initialPageParam: null as string | null,
  getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
  retry: false,
  staleTime: 0,
  gcTime: 0,
  networkMode: "always" as const,
};

function messageOptions(api: GeneratedApi, userId: number, id: string) {
  return {
    ...pagination,
    queryKey: conversationKeys.messages(userId, id),
    queryFn: ({
      pageParam,
      signal,
    }: {
      pageParam: string | null;
      signal: AbortSignal;
    }) =>
      listMessages(
        api,
        id,
        { cursor: pageParam ?? undefined, limit: 20, partsVersion: "1" },
        signal,
      ),
  };
}

export function useChatHistory(
  userId: number,
  id: string | null,
  sending: boolean,
  assistantId?: string,
  locateMessageId?: string,
) {
  const { api } = useWorkspaceApi();
  const client = useQueryClient();
  const sidebar = useConversationList(userId);
  // Binding changes carry no data or authority. Drop old projections first,
  // including search results, and let only authenticated GETs restore them.
  useEffect(() => {
    const event = "best:plugins:invalidate";
    const channel =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel(event)
        : undefined;
    function discard() {
      void client.resetQueries({ queryKey: ["chat", userId, "messages"] });
      void client.resetQueries({ queryKey: conversationKeys.lists(userId) });
      void client.resetQueries({ queryKey: ["chat", userId, "conversation"] });
    }
    window.addEventListener(event, discard);
    channel?.addEventListener("message", discard);
    return () => {
      window.removeEventListener(event, discard);
      channel?.close();
    };
  }, [client, userId]);
  const { list, conversations, term } = sidebar;
  const listed = conversations.find((row) => row.id === id);
  const thread = useInfiniteQuery({
    ...messageOptions(api, userId, id ?? ""),
    // An active tool has no final history proof yet. A read racing the
    // first POST can only return a redacted placeholder for this turn.
    // Reconcile immediately after the stream settles, including on abort.
    enabled: !!id && !sending,
  });

  // A filtered or partially loaded list says nothing about access. Keep the
  // last confirmed title while reading a deep link or changing search terms.
  const detail = useQuery({
    queryKey: conversationKeys.detail(userId, id ?? ""),
    queryFn: ({ signal }) => getConversation(api, id!, signal),
    enabled: !!id && !listed && (term !== "" || !list.isPending),
    retry: false,
    staleTime: 0,
    networkMode: "always",
  });
  useEffect(() => {
    if (!listed) return;
    const queryKey = conversationKeys.detail(userId, listed.id);
    void client.cancelQueries({ queryKey });
    const { match: _searchMatch, ...conversation } = listed;
    client.setQueryData(queryKey, conversation);
  }, [client, userId, listed]);
  const unavailable = [thread.error, !listed && detail.error].some(
    (error) => error instanceof ApiError && error.status === 404,
  );
  const messages = useMemo(
    () =>
      unavailable ? [] : historyMessages(id ?? "", thread.data?.pages ?? []),
    [id, thread.data, unavailable],
  );
  // A distant search hit is a separate, read-only excerpt. Never splice it
  // into the latest page, use it as a generation parent, or move the cursor.
  const locate = !!id && !!locateMessageId && !sending && thread.isSuccess &&
    !unavailable && !messages.some((message) => message.id === locateMessageId);
  const located = useQuery({
    queryKey: [...conversationKeys.messages(userId, id ?? ""), "locate", locateMessageId],
    queryFn: ({ signal }) => listMessages(api, id!, { locateMessageId, limit: 1, partsVersion: "1" }, signal),
    enabled: locate,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const searchExcerpt = locate && !located.isFetching && located.isSuccess
    ? located.data.list.find((message) => message.id === locateMessageId &&
        message.conversationId === id && !message.redacted)
    : undefined;
  const refreshList = useCallback(
    (target = id, cancelRefetch = true) => {
      // Invalidation alone may reuse an in-flight initial GET that predates
      // the first turn. Start again at page one after a confirmed change.
      const lists = { queryKey: conversationKeys.lists(userId) };
      if (cancelRefetch) void client.cancelQueries(lists);
      void client.invalidateQueries(lists, { cancelRefetch });
      if (target) {
        const detail = { queryKey: conversationKeys.detail(userId, target) };
        if (cancelRefetch) void client.cancelQueries(detail);
        void client.invalidateQueries(detail, { cancelRefetch });
      }
    },
    [client, id, userId],
  );

  // A missing row in search results or on page one does not imply an empty
  // conversation. Only repair history for a turn we actually saw pending.
  const hasHistory = messages.length > 0;
  const known = !!listed || !!assistantId || unavailable;
  const awaiting = !!id && sending && !known && !hasHistory;
  const pendingListId = useRef<string | null>(null);
  const unconfirmed = useRef(new Set<string>());
  useEffect(() => {
    if (assistantId) refreshList();
  }, [assistantId, refreshList]);
  useEffect(() => {
    const switched = pendingListId.current && pendingListId.current !== id;
    pendingListId.current = sending && !assistantId ? id : null;
    if (id && known) unconfirmed.current.delete(id);
    const confirmed = id && hasHistory && unconfirmed.current.delete(id);
    if (switched || confirmed) refreshList();
    if (!awaiting) return;
    unconfirmed.current.add(id);
    const timers = [600, 2000, 6000].map((delay) =>
      setTimeout(() => refreshList(id, false), delay),
    );
    return () => timers.forEach(clearTimeout);
  }, [assistantId, awaiting, hasHistory, id, refreshList, sending, known]);

  const last = messages.at(-1);
  const pendingId = !sending && last?.status === "generating" ? last.id : null;
  const { refetch } = thread;
  useEffect(() => {
    if (!pendingId) return;
    // A detached generation is already running. Poll the saved history only.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const startedAt = Date.now();
    function schedule() {
      const hidden = window.document?.hidden;
      const elapsed = Date.now() - startedAt;
      const delay = hidden ? 15_000 : elapsed < 2_000 ? 2_000 : 4_000;
      timer = setTimeout(() => {
        if (cancelled) return;
        void refetch({ cancelRefetch: false });
        schedule();
      }, delay);
    }
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pendingId, refetch]);

  async function reconcile(conversationId: string, isCurrent: () => boolean) {
    const options = messageOptions(api, userId, conversationId);
    await client.cancelQueries({ queryKey: options.queryKey });
    if (!isCurrent()) return;
    refreshList(conversationId);
    // A fast first stream can end before the new URL's observer is mounted.
    const data = await client.fetchInfiniteQuery(options);
    return historyMessages(conversationId, data.pages);
  }

  const current = unavailable ? undefined : (listed ?? detail.data);
  // Keep the actual rows, not a list of ids. presentTurn may add a
  // completed-looking question before the server assigns its message id.
  const confirmed = listed ? list.isSuccess : detail.isSuccess;
  const pluginHistory = useMemo(
    () =>
      id && current?.id === id && thread.isSuccess && confirmed
        ? new Set(messages.filter((message) => isChatQuestion(message, id)))
        : undefined,
    [id, current, messages, thread.isSuccess, confirmed],
  );
  return {
    ...sidebar,
    searchExcerpt,
    pluginHistory,
    thread,
    isCurrent() {
      if (!id) return false;
      const state = client.getQueryState(conversationKeys.messages(userId, id));
      return (
        state?.status === "success" &&
        state.fetchStatus === "idle" &&
        state.data === thread.data
      );
    },
    unavailable,
    currentTitle: current?.title ?? null,
    modelId: current?.modelId,
    detailError: !listed ? detail.error : null,
    messages,
    reconcile,
    refreshList,
  };
}

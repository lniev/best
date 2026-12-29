import { useWorkspaceApi } from "../../api";
import { useEffect, useMemo, useState } from "react";
import { conversationSearchSchema, type Conversation } from "@best/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { listConversations } from "../_lib/chat-api";
import { chatError } from "../_lib/chat-state";
import { conversationKeys } from "../_lib/conversation-cache";

export function useConversationList(userId: number) {
  const { api } = useWorkspaceApi();
  const [search, setSearch] = useState("");
  const [ready, setReady] = useState("");
  const term = conversationSearchSchema.safeParse(search).data;
  const debouncing = !!term && term !== ready;
  useEffect(() => {
    if (!debouncing) return;
    const timer = setTimeout(() => setReady(term), 250);
    return () => clearTimeout(timer);
  }, [debouncing, term]);

  // Move the observer immediately, even during debounce. This aborts reads
  // for the previous term without touching the active conversation or stream.
  const list = useInfiniteQuery({
    queryKey: [...conversationKeys.lists(userId), term],
    enabled: term !== undefined && !debouncing,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      listConversations(
        api,
        {
          limit: 20,
          partsVersion: "1",
          cursor: pageParam ?? undefined,
          search: term || undefined,
        },
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });
  const conversations = useMemo(() => {
    const rows = new Map<string, Conversation>();
    if (!debouncing && term !== undefined) {
      for (const page of list.data?.pages ?? []) {
        for (const row of page.list) {
          if (!rows.has(row.id)) rows.set(row.id, row);
        }
      }
    }
    return [...rows.values()];
  }, [debouncing, list.data, term]);

  function more() {
    if (list.hasNextPage && !list.isFetching && !debouncing)
      void list.fetchNextPage();
  }

  return {
    list,
    term,
    conversations,
    props: {
      search,
      conversations,
      onSearchChange(value: string) {
        setSearch(value);
        if (!value.trim()) setReady("");
      },
      loadingConversations: debouncing || list.isLoading,
      loadingMoreConversations: list.isFetchingNextPage,
      hasMoreConversations: list.hasNextPage,
      onMoreConversations: more,
      conversationsError:
        term === undefined
          ? "搜索内容最多 200 个字符。"
          : !debouncing && list.error
            ? chatError(list.error, "会话列表加载失败，请重试。")
            : null,
      onReloadConversations() {
        if (list.isFetching || debouncing || term === undefined) return;
        if (list.isFetchNextPageError) more();
        else void list.refetch();
      },
    },
  };
}

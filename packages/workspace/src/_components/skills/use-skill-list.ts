import { useWorkspaceApi } from "../../api";
import { useEffect, useId, useState } from "react";
import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import {
  skillSearchSchema,
  SKILL_LIMITS,
  type SkillList,
  type SkillSummary,
} from "@best/contracts";
import { fetchSkills } from "../../_lib/skill-api";

export function useSkillList(userId: string) {
  const { api } = useWorkspaceApi();
  const client = useQueryClient();
  const instance = useId();
  const [{ search, revision }, setFilter] = useState({
    search: "",
    revision: 0,
  });
  const [ready, setReady] = useState(0);
  const term = skillSearchSchema.safeParse(search).data;
  const waiting = !!term && ready !== revision;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setReady(revision), 250);
    return () => clearTimeout(timer);
  }, [revision, waiting]);

  // The filter changes the query identity without putting the search text in a key.
  const queryKey = ["skills", userId, "manage", instance, revision];
  const list = useInfiniteQuery({
    queryKey,
    enabled: term !== undefined && !waiting,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchSkills(
        api,
        {
          search: term || undefined,
          cursor: pageParam ?? undefined,
          limit: 20,
        },
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });
  const rows = new Map<string, SkillSummary>();
  for (const page of list.data?.pages ?? [])
    for (const skill of page.list) rows.set(skill.id, skill);

  function setSearch(value: string) {
    setFilter((prev) =>
      prev.search === value
        ? prev
        : { search: value, revision: prev.revision + 1 },
    );
  }
  function more() {
    if (list.hasNextPage && !list.isFetching) void list.fetchNextPage();
  }
  function remove(id: string) {
    void client.cancelQueries({ queryKey, exact: true });
    client.setQueryData<InfiniteData<SkillList>>(
      queryKey,
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((page) => ({
            ...page,
            list: page.list.filter((skill) => skill.id !== id),
          })),
        },
    );
  }
  return {
    search,
    setSearch,
    skills: [...rows.values()],
    loading: waiting || list.isLoading,
    loadingMore: list.isFetchingNextPage,
    hasMore: list.hasNextPage,
    more,
    remove,
    error:
      term === undefined
        ? `搜索内容无效，最多 ${SKILL_LIMITS.search} 个字符。`
        : list.error
          ? "技能列表加载失败，请重试。"
          : undefined,
    retry:
      term === undefined
        ? undefined
        : () => {
            if (list.isFetchNextPageError) more();
            else void list.refetch();
          },
  };
}

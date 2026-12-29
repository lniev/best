import { useWorkspaceApi } from "../../api";
import { useEffect, useId, useMemo, useState, type RefObject } from "react";
import { SKILL_LIMITS, type SkillSummary } from "@best/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { fetchSkills } from "../../_lib/skill-api";
import type { ChatViewProps } from "../_lib/chat-view";

type Search = {
  mode: "button" | "slash";
  text: string;
  token: string;
  conversationId: string | null;
  active: number;
};

type PickerOptions = Pick<
  ChatViewProps,
  "userId" | "conversationId" | "draft" | "onDraftChange" | "onSkillChange"
> & {
  input: RefObject<HTMLTextAreaElement | null>;
  form: RefObject<HTMLFormElement | null>;
  available: boolean;
};

export function useSkillPicker({
  userId,
  conversationId,
  draft,
  onDraftChange,
  onSkillChange,
  input,
  form,
  available,
}: PickerOptions) {
  const { api } = useWorkspaceApi();
  const listId = useId();
  const [search, setSearch] = useState<Search | null>(null);
  const [ready, setReady] = useState("");
  const term = search?.text.trim();
  const slash = search?.mode === "slash";
  const visible = !!search;
  if (
    search &&
    (!available ||
      conversationId !== search.conversationId ||
      (slash && draft !== "/" + search.text))
  )
    setSearch(null);

  useEffect(() => {
    if (!visible) return;
    function dismiss(event: Event) {
      if (!form.current?.contains(event.target as Node)) setSearch(null);
    }
    window.document.addEventListener("pointerdown", dismiss);
    window.document.addEventListener("focusin", dismiss);
    return () => {
      window.document.removeEventListener("pointerdown", dismiss);
      window.document.removeEventListener("focusin", dismiss);
    };
  }, [form, visible]);

  useEffect(() => {
    if (!term) return;
    const timer = setTimeout(() => setReady(term), 200);
    return () => clearTimeout(timer);
  }, [term]);

  const pending = !!term && term !== ready;
  const query = useInfiniteQuery({
    // The opaque token isolates late pages without putting user text in keys.
    queryKey: ["skills", userId, "chat", search?.token],
    enabled: !!search && !pending,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchSkills(
        api,
        {
          enabled: true,
          search: term || undefined,
          cursor: pageParam ?? undefined,
          limit: 20,
        },
        signal,
      ),
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    networkMode: "always",
  });
  const items = useMemo(() => {
    const rows = new Map<string, SkillSummary>();
    for (const page of query.data?.pages ?? []) {
      for (const row of page.list) {
        if (row.enabled) rows.set(row.id, row);
      }
    }
    return [...rows.values()];
  }, [query.data]);
  const active = Math.min(search?.active ?? 0, items.length - 1);
  const busy = pending || query.isPending || query.isRefetching;
  const failed = query.isError && !query.isFetchNextPageError;
  const highlighted = busy || failed ? undefined : items[active];

  function open(mode: Search["mode"], text = "") {
    if (!available) return;
    setSearch({
      mode,
      text,
      conversationId,
      active: 0,
      token: crypto.randomUUID(),
    });
  }

  function close() {
    setSearch(null);
    input.current?.focus({ preventScroll: true });
  }

  function choose(item: SkillSummary) {
    if (!search || busy || failed || !item.enabled) return;
    const { id, name, version } = item;
    onSkillChange({ id, name, version });
    if (slash) onDraftChange("");
    close();
  }

  function edit(value: string, inputType: string) {
    onDraftChange(value);
    // Start only on a typed initial slash. Paste, ordinary paths and Esc
    // preserve the entire draft, including the literal slash.
    if (!draft && value === "/" && inputType === "insertText") {
      open("slash");
    } else if (
      slash &&
      /^\/[^/\s]*$/u.test(value) &&
      value.length <= SKILL_LIMITS.search + 1 &&
      !inputType.startsWith("insertFrom")
    ) {
      open("slash", value.slice(1));
    } else if (search) {
      setSearch(null);
    }
  }

  function handleKey(key: string, repeat: boolean) {
    if (!search) return false;
    if (key === "Escape") close();
    else if (key === "Enter") {
      if (!repeat && highlighted) choose(highlighted);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      if (highlighted) {
        const delta = key === "ArrowDown" ? 1 : -1;
        setSearch({
          ...search,
          active: (active + delta + items.length) % items.length,
        });
      }
    } else return false;
    return true;
  }

  return {
    listId,
    search,
    slash,
    items,
    highlighted,
    busy,
    failed,
    query,
    open,
    close,
    choose,
    edit,
    handleKey,
  };
}

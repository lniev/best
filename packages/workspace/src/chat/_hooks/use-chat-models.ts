import { useWorkspaceApi } from "../../api";
import { useEffect } from "react";
import type { AvailableModelList } from "@best/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { listAvailableModels } from "../_lib/chat-api";
import type { ChatModel } from "../_lib/chat-view";

export const chatModelsKey = (userId: number) => ["chat", userId, "models"] as const;

export function useChatModels(
  userId: number,
  conversationId: string | null,
  modelId: string | undefined,
) {
  const { api } = useWorkspaceApi();
  const client = useQueryClient();
  const queryKey = chatModelsKey(userId);
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }) => listAvailableModels(api, signal),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });

  // The shared layout stays mounted across conversations. Also handle focus
  // between windows when the document never became hidden.
  useEffect(() => {
    void refetch({ cancelRefetch: false });
    // A sandboxed preview has its own window. Clicking back into the chat
    // fires a focus event even when this document has never lost focus.
    let previewFocused = false;
    const blur = () => {
      const page = window.document;
      previewFocused = page.activeElement instanceof window.HTMLIFrameElement &&
        !!page.activeElement.closest("[data-html-preview]") && page.hasFocus();
    };
    const reset = () => { previewFocused = false; };
    const refresh = () => {
      if (!previewFocused) void refetch();
      reset();
    };
    window.addEventListener("blur", blur);
    window.addEventListener("focus", refresh);
    window.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("visibilitychange", reset);
    };
  }, [conversationId, refetch]);

  const options = isError ? undefined : data?.list;
  // An explicit selection (including a revoked one) must never fall back.
  const selected = options?.find((item) =>
    conversationId !== null || modelId ? item.id === modelId : item.isDefault,
  );
  function control(): ChatModel {
    if (!options) return { kind: isError ? "error" : "loading" };
    if (conversationId !== null && !modelId) return { kind: "loading" };
    if (!options.length) return { kind: "empty" };
    return {
      kind: "select",
      ...(isFetching && { refreshing: true }),
      options,
      selected,
      revoked: !!modelId && !selected,
    };
  }

  return {
    model: control(),
    options,
    refreshForAgent: () => void refetch({ cancelRefetch: false }),
    selected,
    isFetching,
    isCurrent() {
      const state = client.getQueryState(queryKey);
      return (
        state?.status === "success" &&
        state.fetchStatus === "idle" &&
        state.data === data
      );
    },
    refresh: () => void refetch({ cancelRefetch: false }),
    async recheckAfterRejection(rejectedId: string) {
      // Discard both cached names and any read started before the rejection.
      await client.resetQueries({ queryKey });
      return client
        .getQueryData<AvailableModelList>(queryKey)
        ?.list.some((item) => item.id === rejectedId);
    },
  };
}

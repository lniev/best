import type { ChatPluginTasks, PluginTaskAnchor } from "../../_lib/plugin-host";
import type { PluginTaskCard } from "../../plugin-task-host";

export function watchChatCards(
  tasks: Pick<ChatPluginTasks, "watch" | "cards">,
  anchor: PluginTaskAnchor,
  show: (cards: readonly PluginTaskCard[] | undefined) => void,
) {
  let closed = false;
  let pending: AbortController | undefined;
  let displayed: readonly PluginTaskCard[] | undefined;
  function publish(cards?: readonly PluginTaskCard[]) {
    if (cards?.length === 0 && displayed?.length === 0) return;
    displayed = cards;
    show(cards);
  }
  const latest = new Map<string, number>();

  async function refresh() {
    if (closed) return;
    pending?.abort();
    if (displayed?.length) publish([]);
    const request = new AbortController();
    pending = request;
    try {
      const cards = await tasks.cards(anchor, request.signal);
      if (request.signal.aborted) return;
      // Each read is a complete projection. Missing tasks must disappear,
      // and an older sequence cannot restore an earlier permission or state.
      publish(
        cards.filter(({ taskId, seq }) => {
          if ((latest.get(taskId) ?? 0) > seq) return false;
          latest.set(taskId, seq);
          return true;
        }),
      );
    } catch {
      if (!request.signal.aborted) publish();
    }
  }

  const unsubscribe = tasks.watch(refresh);
  void refresh();
  return () => {
    closed = true;
    pending?.abort();
    unsubscribe();
  };
}

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { getLocalAgent, type LocalTask } from "@best/desktop-sdk";

// The main process checks all eligible turns from the same thread in one read.
export function useArtifactRecovery(turns: readonly LocalTask[], active: boolean) {
  const id = active ? turns.findLast(
    task => task.agentId === "codex" && task.status === "completed" && !task.compact,
  )?.id : undefined;
  useEffect(() => {
    if (id) void getLocalAgent()?.recoverArtifacts?.(id).catch(() => {});
  }, [id]);
}

// Stable identity that always invokes the latest committed closure.
export function useStableAction<Args extends unknown[]>(
  fn: (...args: Args) => void,
): (...args: Args) => void {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: Args) => {
    latest.current(...args);
  }, []);
}

export function useFollowTurn({
  scroll,
  follow,
  active,
  key,
  lastId,
  side,
}: {
  scroll: RefObject<HTMLElement | null>;
  follow: RefObject<boolean>;
  active: boolean;
  key?: string;
  lastId?: string;
  side: boolean;
}): () => void {
  const reveal = useCallback(() => {
    const box = scroll.current;
    if (follow.current && active && box)
      box.scrollTo({ top: box.scrollHeight, behavior: "instant" });
  }, [scroll, follow, active]);
  useLayoutEffect(() => {
    if (!active) return;
    reveal();
    const box = scroll.current;
    const Observer = window.ResizeObserver;
    if (!box || typeof Observer !== "function") return;
    const ro = new Observer(reveal);
    ro.observe(box);
    const extra = side ? box.lastElementChild : box.firstElementChild;
    if (extra) ro.observe(extra);
    return () => ro.disconnect();
  }, [scroll, active, key, lastId, side, reveal]);
  return reveal;
}

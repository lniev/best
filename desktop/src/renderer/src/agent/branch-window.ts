import type { Thread } from "./project-groups";

export function branchWindow(
  threads: readonly Thread[],
  selected: string | undefined,
  focus: string | null | undefined,
  closed: ReadonlySet<string>,
  search: boolean,
): {
  root: Thread | undefined;
  trail: string;
  up: string | null;
  rows: {
    thread: Thread;
    depth: number;
    enter: boolean;
    collapsed: boolean;
    children: number;
    path: string;
  }[];
} {
  const byId = new Map<string, Thread>();
  const childCount = new Map<string, number>();
  for (const thread of threads) {
    byId.set(thread.first.conversationId, thread);
    const parent = thread.parentConversationId;
    if (parent !== undefined)
      childCount.set(parent, (childCount.get(parent) ?? 0) + 1);
  }
  const idOf = (thread: Thread): string => thread.first.conversationId;
  const parentOf = (thread: Thread): Thread | undefined => {
    const parent = thread.parentConversationId;
    return parent === undefined ? undefined : byId.get(parent);
  };
  const ancestorsOf = (thread: Thread): Thread[] => {
    const chain: Thread[] = [];
    const seen = new Set<string>();
    let current = parentOf(thread);
    while (current !== undefined && !seen.has(idOf(current))) {
      seen.add(idOf(current));
      chain.unshift(current);
      current = parentOf(current);
    }
    return chain;
  };
  const trailOf = (thread: Thread): string =>
    [...ancestorsOf(thread), thread]
      .map((item) => item.first.prompt.slice(0, 48))
      .join(" › ");

  if (search) {
    return {
      root: undefined,
      trail: "",
      up: null,
      rows: threads
        .filter((thread) => thread.matchesSearch !== false)
        .map((thread) => ({
          thread,
          depth: 0,
          enter: false,
          collapsed: false,
          children: 0,
          path: ancestorsOf(thread)
            .map((item) => item.first.prompt.slice(0, 48))
            .join(" › "),
        })),
    };
  }

  const autoRoot = (thread: Thread): Thread => {
    if (thread.depth <= 2) return thread;
    const targetDepth = Math.floor((thread.depth - 1) / 2) * 2;
    const chain = [...ancestorsOf(thread), thread];
    const match = chain.find((item) => item.depth === targetDepth);
    return match ?? chain[0] ?? thread;
  };

  const selectedThread =
    selected === undefined ? undefined : byId.get(selected);
  const focused =
    focus === null || focus === undefined ? undefined : byId.get(focus);
  const root = (() => {
    if (focus === null) return undefined;
    if (focused) return focused;
    if (selectedThread && selectedThread.depth > 2)
      return autoRoot(selectedThread);
    return undefined;
  })();
  const up = (() => {
    if (!root) return null;
    const ancestors = ancestorsOf(root);
    const grandparent =
      ancestors.length >= 2 ? ancestors[ancestors.length - 2] : undefined;
    return grandparent && grandparent.depth > 0 ? idOf(grandparent) : null;
  })();
  const rows: ReturnType<typeof branchWindow>["rows"] = [];
  const baseDepth = root?.depth ?? 0;
  const startIndex = root ? threads.indexOf(root) : 0;
  let hiddenDepth = Number.POSITIVE_INFINITY;
  for (let i = startIndex < 0 ? 0 : startIndex; i < threads.length; i += 1) {
    const thread = threads[i];
    const depth = thread.depth - baseDepth;
    if (depth > hiddenDepth) continue;
    hiddenDepth = Number.POSITIVE_INFINITY;
    if (root && i > startIndex && depth <= 0) break;
    const children = childCount.get(idOf(thread)) ?? 0;
    const collapsed = closed.has(`chat:${idOf(thread)}`);
    rows.push({
      thread,
      depth,
      enter: depth === 2 && children > 0,
      collapsed,
      children,
      path: "",
    });
    if (collapsed || (depth === 2 && children > 0)) hiddenDepth = depth;
  }
  const trail = root ? trailOf(root) : "";
  return { root, trail, up, rows };
}

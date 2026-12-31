// Adapted from Orca 1.4.214 components/sidebar/worktree-list/viewport/
// use-virtualizer.ts, WorktreeViewport.tsx and virtual-rows.ts.
// MIT, see desktop/third-party/orca-LICENSE.txt.
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import type { HistoryRow } from "./history-rows";

function useSidebarRowsVirtualizer<TItemElement extends Element>(
  options: Parameters<typeof useVirtualizer<HTMLElement, TItemElement>>[0],
) {
  // The virtualizer is mutable. Read its range on every notification.
  "use no memo";
  const virtualizer = useVirtualizer(options);
  return {
    virtualizer,
    totalSize: virtualizer.getTotalSize(),
    virtualRows: virtualizer.getVirtualItems(),
  };
}

function getVirtualRowIndex(element: Element) {
  const index = Number.parseInt(element.getAttribute("data-index") ?? "", 10);
  return Number.isNaN(index) ? null : index;
}

type Props = {
  rows: HistoryRow[];
  render: (row: HistoryRow) => ReactNode;
  reveal?: string;
  pinned?: string;
  search: boolean;
};

// A scroll changes positions more often than it changes row content.
const RowContent = memo(function RowContent({
  render,
  row,
}: {
  render: Props["render"];
  row: HistoryRow;
}) {
  return <>{render(row)}</>;
});

export function HistoryViewport({
  rows,
  render,
  reveal,
  pinned,
  search,
}: Props) {
  const content = useRef<HTMLDivElement>(null);
  // The project list shares its scroll container with pagination controls.
  const getScrollElement = useCallback(
    () => content.current?.closest<HTMLElement>("nav") ?? null,
    [],
  );
  const [margin, setMargin] = useState(0);
  const [focused, setFocused] = useState<string>();
  const positions = useMemo(
    () => new Map(rows.map((row, i) => [row.key, i])),
    [rows],
  );
  const getItemKey = useCallback(
    (i: number) => rows[i]?.key ?? "__stale_" + i,
    [rows],
  );
  const estimateSize = useCallback(
    (i: number) => {
      const row = rows[i];
      return row.size + row.before + row.after;
    },
    [rows],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      for (const key of [pinned, focused]) {
        const i = key && positions.get(key);
        if (typeof i === "number" && !indexes.includes(i)) indexes.push(i);
      }
      return indexes.sort((a, b) => a - b);
    },
    [pinned, focused, positions],
  );
  useLayoutEffect(() => {
    const node = content.current,
      scroll = getScrollElement();
    if (!node || !scroll) return;
    const measure = () => {
      if (!scroll.clientHeight) return;
      const top =
        node.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top +
        scroll.scrollTop;
      setMargin((previous) =>
        Math.abs(previous - top) < 0.5 ? previous : top,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    if (node.previousElementSibling)
      observer.observe(node.previousElementSibling);
    return () => observer.disconnect();
  }, [getScrollElement, search]);
  const { virtualizer, totalSize, virtualRows } =
    useSidebarRowsVirtualizer<HTMLDivElement>({
      count: rows.length,
      getScrollElement,
      estimateSize,
      getItemKey,
      rangeExtractor,
      overscan: 10,
      scrollMargin: margin,
      initialOffset: () => getScrollElement()?.scrollTop ?? 0,
    });
  // Keep the same row under the viewport edge when a new session or
  // a title/status update reorders the list above it. A deliberate selection
  // or search owns the scroll position instead.
  const previous = useRef<
    | { rows: HistoryRow[]; visible: typeof virtualRows; reveal?: string }
    | undefined
  >(undefined);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = search
      ? undefined
      : { rows, visible: virtualRows, reveal };
    if (search || !old || old.rows === rows || old.reveal !== reveal) return;
    const scroll = getScrollElement();
    if (!scroll || scroll.scrollTop <= margin) return;
    const top = scroll.scrollTop;
    const anchor = old.visible.find((v) => v.start <= top && v.end > top);
    if (!anchor || typeof anchor.key !== "string") return;
    const next = positions.get(anchor.key);
    if (next === undefined) return;
    const offset = virtualizer.getOffsetForIndex(next, "start")?.[0];
    if (offset !== undefined && Math.abs(offset - anchor.start) > 0.5)
      scroll.scrollTop = top + offset - anchor.start;
  }, [
    rows,
    virtualRows,
    reveal,
    search,
    getScrollElement,
    margin,
    positions,
    virtualizer,
  ]);
  const lastReveal = useRef<{ key: string; project: string } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!reveal) {
      lastReveal.current = undefined;
      return;
    }
    if (search || !margin) return;
    const i = positions.get(reveal);
    if (i === undefined) return;
    // Moving a conversation preserves its key but can take it out of view.
    const project = rows[i].project;
    if (lastReveal.current?.key === reveal && lastReveal.current.project === project) return;
    const scroller = getScrollElement();
    if (!scroller?.clientHeight) return;
    lastReveal.current = { key: reveal, project };
    // The last project row is not the bottom of the shared scroller.
    // TanStack's last-item "end" alignment would scroll past the last row.
    const end = margin + totalSize;
    if (
      i === rows.length - 1 &&
      scroller.scrollTop + scroller.clientHeight < end
    ) {
      virtualizer.scrollToOffset(end - scroller.clientHeight, {
        align: "start",
      });
    } else {
      virtualizer.scrollToIndex(i, { align: "auto" });
    }
  }, [
    virtualizer,
    margin,
    search,
    positions,
    reveal,
    getScrollElement,
    totalSize,
    rows,
  ]);
  return (
    <div
      ref={content}
      style={{
        position: "relative",
        height: totalSize,
        overflowAnchor: "none",
        contain: "layout style",
      }}
      onFocusCapture={(event) => {
        const node = event.target.closest("[data-history-row]");
        const i = node && getVirtualRowIndex(node);
        if (
          i !== null &&
          node?.getAttribute("data-history-row") === rows[i]?.key
        )
          setFocused(rows[i]?.key);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(undefined);
      }}
    >
      {virtualRows.map((item) => {
        const row = rows[item.index];
        if (!row || row.key !== item.key) return null;
        return (
          <div
            key={item.key}
            ref={row.kind === "cloud" ? virtualizer.measureElement : undefined}
            data-index={item.index}
            data-history-row={row.key}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              paddingBottom: row.kind === "cloud" ? row.after : undefined,
              transform:
                "translateY(" + (item.start - margin + row.before) + "px)",
            }}
          >
            <RowContent render={render} row={row} />
          </div>
        );
      })}
    </div>
  );
}

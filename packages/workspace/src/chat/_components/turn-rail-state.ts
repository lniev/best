import { useCallback, useEffect, useState } from "react";

type RefObject<T> = { readonly current: T | null };

const STORAGE_PREFIX = "best.turn-rail.bookmarks.v1:";
const CHANNEL_EVENT = "best:turn-rail-bookmarks";
const EMPTY_SET: ReadonlySet<string> = new Set();

function readIds(key: string): Set<string> {
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(key) ?? "[]",
    );
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeIds(key: string, ids: ReadonlySet<string>): boolean {
  try {
    if (ids.size === 0) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify([...ids]));
    return true;
  } catch {
    return false;
  }
}

export function useRailPosition(
  viewport: RefObject<HTMLElement | null>,
  turns: readonly { id: string }[],
  active: boolean,
): { current: string | null; height: number } {
  const [current, setCurrent] = useState<string | null>(null);
  const [height, setHeight] = useState(0);
  const ids = turns.map((turn) => turn.id).join("\n");

  useEffect(() => {
    if (!active) return;
    const el = viewport.current;
    if (!el) return;
    const keys = ids ? ids.split("\n") : [];
    const wanted = new Set(keys);
    let elements: HTMLElement[] = [];
    let frame = 0;

    const index = () => {
      const found = new Set<string>();
      const next: HTMLElement[] = [];
      for (const node of el.querySelectorAll<HTMLElement>("[data-turn-id]")) {
        const id = node.dataset.turnId;
        if (id && node !== el && wanted.has(id) && !found.has(id)) {
          found.add(id);
          next.push(node);
        }
      }
      // DOM order; append unseen keys are picked up on the next ids change.
      elements = keys.length === 0 ? [] : next;
    };

    const compute = () => {
      const rect = el.getBoundingClientRect();
      const viewHeight = el.clientHeight || rect.height;
      setHeight(viewHeight);
      if (elements.length === 0) {
        setCurrent((prev) => (prev === null ? prev : null));
        return;
      }
      const last = elements.length - 1;
      let index = 0;
      if (
        el.scrollHeight > el.clientHeight + 2 &&
        el.scrollHeight - el.clientHeight - el.scrollTop <= 2
      ) {
        index = last;
      } else if (el.scrollTop <= 1) {
        index = 0;
      } else {
        // 判定线需包含消息顶部内边距(26px)与定位留白(scrollMargin 14px)，否则点击已定位的轮次仍会被判为上一轮
        const lineY = rect.top + Math.min(56, Math.max(44, viewHeight * 0.1));
        let lo = 0;
        let hi = last;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const top = elements[mid].getBoundingClientRect().top;
          if (top <= lineY) {
            index = mid;
            lo = mid + 1;
          } else hi = mid - 1;
        }
      }
      const id = elements[index].dataset.turnId ?? null;
      setCurrent((prev) => (prev === id ? prev : id));
    };

    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        compute();
      });
    };

    index();
    compute();
    el.addEventListener("scroll", schedule, { passive: true });

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    if (resizeObserver) {
      resizeObserver.observe(el);
      for (const child of Array.from(el.children))
        resizeObserver.observe(child);
    }
    const onResize = () => schedule();
    window.addEventListener("resize", onResize);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", onResize);
      resizeObserver?.disconnect();
    };
  }, [viewport, ids, active]);

  return { current: active ? current : null, height };
}

export function useRailBookmarks(scope?: string): {
  marks: ReadonlySet<string>;
  toggle: (key: string) => void;
} {
  const storageKey = scope ? `${STORAGE_PREFIX}${scope}` : null;
  const [marks, setMarks] = useState<ReadonlySet<string>>(() =>
    typeof window === "undefined" || !storageKey
      ? EMPTY_SET
      : readIds(storageKey),
  );

  useEffect(() => {
    if (!storageKey) return;
    const load = () => {
      setMarks(readIds(storageKey));
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey) load();
    };
    const onLocal = (event: Event) => {
      if ((event as CustomEvent<unknown>).detail === storageKey) load();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(CHANNEL_EVENT, onLocal);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(CHANNEL_EVENT, onLocal);
    };
  }, [storageKey]);

  const toggle = useCallback(
    (key: string) => {
      const next = new Set(marks);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setMarks(next);
      if (!storageKey || typeof window === "undefined") return;
      if (!writeIds(storageKey, next)) return;
      try {
        window.dispatchEvent(
          new CustomEvent(CHANNEL_EVENT, { detail: storageKey }),
        );
      } catch {
        // ignore
      }
    },
    [marks, storageKey],
  );

  return { marks, toggle };
}

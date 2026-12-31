"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "@best/ui/button";
import { Bookmark } from "lucide-react";
import { useRailBookmarks, useRailPosition } from "./turn-rail-state";
import css from "./turn-rail.module.css";

export type RailTurn = {
  id: string;
  bookmarkId?: string;
  question: string;
  answer: string;
};
const KEYS: Record<string, number> = {
  ArrowDown: 1,
  ArrowUp: -1,
  Home: 2,
  End: -2,
};
const PAIRS: Array<[string, string]> = [
  ["&nbsp;", " "],
  ["&#x20;", " "],
  ["&#160;", " "],
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
];

function clean(text: string): string {
  let out = text.trimStart();
  for (let depth = 0; depth < 8; depth++) {
    const pair = PAIRS.find(([entity]) => out.startsWith(entity));
    if (!pair) break;
    out = (pair[1] + out.slice(pair[0].length)).trimStart();
  }
  return out
    .replace(/^[ \t]+/gm, "")
    .replace(/^(#{1,6}|>|-|\*|\+)\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*/g, "$1$2")
    .replace(/(^|\s)_([^_\n]+)_/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

type Props = {
  turns: readonly RailTurn[];
  viewport: React.RefObject<HTMLElement | null>;
  active: boolean;
  scope?: string;
  onJump?(id: string): void;
  onJumpStart?(): void;
};

export function TurnRail(props: Props) {
  if (!props.active || props.turns.length < 2) return null;
  return <RailBody key={props.scope} {...props} />;
}

const DELAY = 170, EDGE = 4;

function RailBody({
  turns,
  viewport,
  active,
  scope,
  onJump,
  onJumpStart,
}: Props) {
  const cardId = useId();
  const rootRef = useRef<HTMLDivElement>(null),
    listRef = useRef<HTMLDivElement>(null),
    cardRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null),
    touchRef = useRef(false),
    skipFocusRef = useRef(false);
  const [openId, setOpenId] = useState<string | null>(null),
    [top, setTop] = useState<number | null>(null);
  const { current, height } = useRailPosition(viewport, turns, active);
  const { marks, toggle } = useRailBookmarks(scope);
  const ready = active && turns.length >= 2;
  const openIndex = openId ? turns.findIndex((t) => t.id === openId) : -1;
  const openTurn = openIndex >= 0 ? turns[openIndex] : null;
  const openKey = openTurn ? (openTurn.bookmarkId ?? openTurn.id) : null;

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const tickEl = (id: string) =>
    listRef.current?.querySelector<HTMLElement>(
      `[data-rail-id="${CSS.escape(id)}"]`,
    ) ?? null;
  const reveal = (list: HTMLElement | null, tick: HTMLElement | null) => {
    if (!list || !tick) return;
    const lr = list.getBoundingClientRect(),
      tr = tick.getBoundingClientRect();
    if (tr.top >= lr.top && tr.bottom <= lr.bottom) return;
    list.scrollTop += tr.top - lr.top - (lr.height - tr.height) / 2;
  };
  const close = useCallback(
    (restoreFocus = false) => {
      stop();
      const focused = document.activeElement;
      const inCard =
        !!cardRef.current && !!focused && cardRef.current.contains(focused);
      setTop(null);
      setOpenId(null);
      if (!restoreFocus || !inCard || !openId) return;
      skipFocusRef.current = true;
      try {
        tickEl(openId)?.focus({ preventScroll: true });
      } finally {
        skipFocusRef.current = false;
      }
    },
    [stop, openId],
  );
  const open = useCallback(
    (id: string) => {
      stop();
      setOpenId(id);
    },
    [stop],
  );
  const schedule = useCallback(() => {
    stop();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      close();
    }, DELAY);
  }, [stop, close]);
  useEffect(() => () => stop(), [stop]);

  useLayoutEffect(() => {
    if (!openId) return;
    const root = rootRef.current,
      card = cardRef.current;
    if (!root || !card || typeof root.getBoundingClientRect !== "function")
      return;
    const place = () => {
      if (root.clientWidth < 2 || root.clientHeight < 2) {
        setTop(null);
        return;
      }
      const rr = root.getBoundingClientRect();
      const list = listRef.current,
        tick = tickEl(openId),
        tr = tick?.getBoundingClientRect?.();
      const lr = list?.getBoundingClientRect?.();
      if (tr && lr && (tr.bottom <= lr.top || tr.top >= lr.bottom)) {
        close();
        return;
      }
      const ch = card.offsetHeight || 96;
      const cy = tr ? tr.top + tr.height / 2 - rr.top : rr.height / 2;
      setTop(
        Math.min(
          Math.max(EDGE, rr.height - ch - EDGE),
          Math.max(EDGE, cy - ch / 2),
        ),
      );
    };
    place();
    const list = listRef.current;
    const onListScroll = () => place();
    list?.addEventListener("scroll", onListScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        const rr = rootRef.current?.getBoundingClientRect();
        if (!rr || rr.width === 0 || rr.height === 0) close();
        else place();
      });
      for (const el of [root, root.offsetParent, card])
        if (el instanceof Element) ro.observe(el);
    }
    return () => {
      list?.removeEventListener("scroll", onListScroll);
      ro?.disconnect();
    };
  }, [openId, close]);

  useEffect(() => {
    if (!openId || !ready) return;
    const el = viewport.current;
    if (!el) return;
    // Programmatic auto-follow (data-autoscrolling) and anchored streaming re-anchoring
    // (following-bottom / settling-jump / anchored-to-message) only scroll to the end;
    // manual wheel, touch, key, or scrollbar drag breaks following and must close the card.
    const autoFollowing = () =>
      el.hasAttribute("data-autoscrolling") ||
      Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2;
    const onScroll = () => {
      if (!autoFollowing()) close();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [openId, ready, viewport, close]);

  useEffect(() => {
    if (!openId || !ready) return;
    const root = rootRef.current;
    if (!root) return;
    const onDown = (event: PointerEvent) => {
      touchRef.current = event.pointerType === "touch";
      if (!root.contains(event.target as Node)) close();
    };
    // Hover does not focus a tick. Dismiss that preview without consuming
    // another panel's Escape or interfering with an IME candidate window.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && root.matches(":hover"))
        close();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEscape);
    };
  }, [openId, ready, close]);

  useEffect(() => {
    if (ready && !openId && current) reveal(listRef.current, tickEl(current));
  }, [current, height, ready, openId]);

  const jump = (id: string) => {
    close(true);
    if (onJump) {
      onJump(id);
      return;
    }
    const view = viewport.current;
    const target = view?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(id)}"]`);
    if (!view || !target) return;
    onJumpStart?.();
    const top = view.scrollTop + target.getBoundingClientRect().top - view.getBoundingClientRect().top - 12;
    view.scrollTo({ top: Math.max(0, top), behavior: "instant" });
  };
  const press = (id: string) => {
    const coarse =
      touchRef.current ||
      (typeof window !== "undefined" &&
        !!window.matchMedia?.("(hover: none)").matches);
    if (coarse && openId !== id) open(id);
    else jump(id);
  };
  const hoverable = (e: React.PointerEvent) => e.pointerType !== "touch";
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && openId) {
      event.stopPropagation();
      event.preventDefault();
      close(true);
      return;
    }
    if (cardRef.current?.contains(event.target as Node)) return;
    const focused = (event.target as HTMLElement).closest<HTMLElement>("[data-rail-id]")?.dataset.railId;
    const base =
      Math.max(0, turns.findIndex((turn) => turn.id === (focused ?? openId ?? current)));
    const k = KEYS[event.key];
    if (!k) return;
    const next =
      k > 1
        ? 0
        : k < -1
          ? turns.length - 1
          : Math.min(turns.length - 1, Math.max(0, base + k));
    event.preventDefault();
    event.stopPropagation();
    const id = turns[next].id;
    open(id);
    reveal(listRef.current, tickEl(id));
    tickEl(id)?.focus({ preventScroll: true });
  };

  const currentIndex = turns.findIndex((t) => t.id === current);
  const tabStop =
    openIndex >= 0 ? openIndex : currentIndex >= 0 ? currentIndex : 0;
  const cardStyle = {
    top: top ?? EDGE,
    visibility: top === null ? "hidden" : "visible",
  } as const;

  if (!ready) return null;

  return (
    <div ref={rootRef} className={css.root} data-turn-rail=""
      style={height ? { height } : undefined} onKeyDown={onKeyDown}>
      <div
        ref={listRef}
        className={css.list}
        role="navigation"
        aria-label="对话导航"
      >
        {turns.map((turn, index) => (
          <button
            key={turn.id}
            type="button"
            data-slot="turn-tick"
            tabIndex={index === tabStop ? 0 : -1}
            data-rail-id={turn.id}
            aria-label={`第 ${index + 1} 轮`}
            aria-current={turn.id === current ? "location" : undefined}
            aria-expanded={openId === turn.id}
            aria-controls={openId === turn.id ? cardId : undefined}
            aria-description={
              marks.has(turn.bookmarkId ?? turn.id) ? "已添加书签" : undefined
            }
            className={css.tick}
            data-current={turn.id === current || undefined}
            data-open={turn.id === openId || undefined}
            data-marked={marks.has(turn.bookmarkId ?? turn.id) || undefined}
            onPointerEnter={(e) => {
              if (hoverable(e)) open(turn.id);
            }}
            onPointerLeave={(e) => {
              if (hoverable(e)) schedule();
            }}
            onPointerDown={(e) => {
              touchRef.current = e.pointerType === "touch";
            }}
            onFocus={() => {
              if (!touchRef.current && !skipFocusRef.current) open(turn.id);
            }}
            onBlur={(e) => {
              if (!rootRef.current?.contains(e.relatedTarget as Node | null))
                schedule();
            }}
            onClick={event => event.detail === 0 ? jump(turn.id) : press(turn.id)}
          >
            <span className={css.bar} />
          </button>
        ))}
      </div>
      {openTurn && openKey ? (
        <div
          ref={cardRef}
          id={cardId}
          className={css.card}
          role="region"
          aria-label="对话预览"
          style={cardStyle}
          onPointerEnter={stop}
          onPointerLeave={(e) => {
            if (hoverable(e)) schedule();
          }}
          onFocus={stop}
          onBlur={(e) => {
            if (!rootRef.current?.contains(e.relatedTarget as Node | null))
              schedule();
          }}
        >
          <IconButton
            type="button"
            className={css.bookmark}
            aria-label={marks.has(openKey) ? "移除书签" : "添加书签"}
            aria-pressed={marks.has(openKey)}
            data-on={marks.has(openKey) || undefined}
            onClick={(e) => {
              e.stopPropagation();
              toggle(openKey);
            }}
          >
            <Bookmark
              aria-hidden
              fill={marks.has(openKey) ? "currentColor" : "none"}
            />
          </IconButton>
          <Button
            variant="ghost"
            type="button"
            className={css.body}
            onClick={() => jump(openTurn.id)}
          >
            <span className={css.question}>
              {clean(openTurn.question) || `第 ${openIndex + 1} 轮`}
            </span>
            <span className={css.answer}>{clean(openTurn.answer)}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

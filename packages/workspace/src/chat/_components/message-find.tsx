import { useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { findInMessage } from "@best/message-core";
import type { PartMessage } from "@best/contracts";
import css from "./message-find.module.css";

export type SearchTarget = { term: string; partId?: string; messageId?: string };

export function partHits(messages: readonly PartMessage[], term: string) {
  return messages.flatMap((message) =>
    findInMessage(message.parts, term).map((hit) => ({ ...hit, messageId: message.id })));
}

function locate(view: HTMLElement, partId: string, messageId?: string) {
  const part = Array.from(view.querySelectorAll<HTMLElement>("[data-message-part]"))
    .find((element) => element.dataset.messagePart === partId);
  if (part) return part.hidden ? part.parentElement : part;
  if (messageId)
    return Array.from(view.querySelectorAll<HTMLElement>("[data-message-container]"))
      .find((element) => element.dataset.messageContainer === messageId);
}

export function MessageFind({
  viewport, active, target, read, onJump, onMore, onClose,
}: {
  viewport: RefObject<HTMLElement | null>;
  active: boolean;
  target?: SearchTarget;
  read: () => PartMessage[];
  onJump?: () => void;
  onMore?: () => void;
  onClose?: () => void;
}) {
  const [open, setOpen] = useState(!!target);
  const [term, setTerm] = useState(target?.term ?? "");
  const [selected, select] = useState(target?.partId);
  const [request, setRequest] = useState(target);
  if (request !== target) {
    setRequest(target);
    if (target) {
      setOpen(true);
      setTerm(target.term);
      select(target.partId);
    }
  }
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const hits = open && term.trim() && active ? partHits(read(), term) : [];
  const index = Math.max(0, hits.findIndex((hit) => hit.partId === selected));
  const hit = hits[index];
  const partId = hit?.partId;
  const messageId = hit?.messageId;
  const jump = useRef(onJump);
  useEffect(() => { jump.current = onJump; }, [onJump]);
  useEffect(() => {
    if (!active) return;
    function find(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      const panel = root.current?.parentElement?.parentElement;
      if (!panel?.contains(event.target as Node) && !panel?.matches(":hover")) return;
      event.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => input.current?.select());
    }
    document.addEventListener("keydown", find);
    return () => document.removeEventListener("keydown", find);
  }, [active]);

  useEffect(() => {
    if (!partId || !active) return;
    let animation: Animation | undefined;
    const frame = requestAnimationFrame(() => {
      const view = viewport.current;
      if (!view) return;
      const node = locate(view, partId, messageId);
      if (!node) return;
      jump.current?.();
      const top = view.scrollTop + node.getBoundingClientRect().top - view.getBoundingClientRect().top - 54;
      view.scrollTo({ top: Math.max(0, top), behavior: "instant" });
      animation = node.animate?.(
        [{ backgroundColor: "rgba(229,166,32,.26)" }, { backgroundColor: "transparent" }],
        { duration: 1750 },
      );
    });
    return () => { cancelAnimationFrame(frame); animation?.cancel(); };
  }, [active, viewport, partId, messageId, term]);

  function close() {
    setOpen(false);
    setTerm("");
    select(undefined);
    onClose?.();
  }
  function move(offset: number) {
    if (hits.length) select(hits[(index + offset + hits.length) % hits.length].partId);
    else onMore?.();
  }
  if (!active) return null;
  return (
    <div className={css.find} ref={root} role="search" data-open={open}>
      {open ? (
        <>
          <Search size={14} aria-hidden />
          <input ref={input} aria-label="搜索当前对话" placeholder="搜索当前对话" value={term} maxLength={200}
            onChange={(e) => { setTerm(e.target.value); select(undefined); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape" || e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Escape") close();
                else move(e.shiftKey ? -1 : 1);
              }
            }} />
          {term.trim() && <span role="status">{hit ? (index + 1) + "/" + hits.length : "无匹配"}</span>}
          {onMore && <button type="button" onClick={onMore} title="加载更早消息">更早</button>}
          <button type="button" aria-label="上一处" disabled={hits.length < 2} onClick={() => move(-1)}><ChevronUp /></button>
          <button type="button" aria-label="下一处" disabled={hits.length < 2} onClick={() => move(1)}><ChevronDown /></button>
          <button type="button" aria-label="关闭对话内搜索" onClick={close}><X /></button>
        </>
      ) : (
        <button type="button" aria-label="查找对话内容" title="查找对话内容 (⌘/Ctrl F)"
          onClick={() => { setOpen(true); requestAnimationFrame(() => input.current?.focus()); }}>
          <Search />
        </button>
      )}
    </div>
  );
}

import { useEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import type { PartMessage } from "@best/contracts";
import { hitIndex, locateHit, partHits, type Location, type SearchTarget } from "./message-find-model";
import css from "./message-find.module.css";

export { partHits, type SearchTarget };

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
  const [selected, select] = useState<Location | undefined>(target);
  const [request, setRequest] = useState(target);
  const [composing, setComposing] = useState(false);
  if (request !== target) {
    setRequest(target);
    setOpen(!!target);
    setTerm(target?.term ?? "");
    select(target);
  }
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const query = composing ? "" : term.trim();
  const hits = open && query && active ? partHits(read(), query) : [];
  const index = hitIndex(hits, selected);
  const hit = hits[index];
  const partId = hit?.partId;
  const messageId = hit?.messageId;
  const jump = useRef(onJump);
  useEffect(() => { jump.current = onJump; }, [onJump]);
  useEffect(() => {
    if (!active) return;
    function find(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
          !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      const scope = "[data-model-pane], [data-design-preview]";
      const panel = root.current?.closest(scope) ?? root.current?.parentElement;
      if (!panel?.getClientRects().length) return;
      const origin = event.target instanceof HTMLElement ? event.target : document.body;
      if (origin === document.body || origin === document.documentElement) {
        if (!panel.matches(":hover")) return;
      } else {
        const closest = origin.closest(scope);
        if (closest ? closest !== panel : !panel.contains(origin)) return;
      }
      event.preventDefault();
      if (!root.current?.contains(origin) && origin !== document.body) restore.current = origin;
      setOpen(true);
      requestAnimationFrame(() => input.current?.select());
    }
    document.addEventListener("keydown", find);
    return () => document.removeEventListener("keydown", find);
  }, [active]);

  useEffect(() => {
    if (!partId || !messageId || !active) return;
    let node: HTMLElement | null;
    const frame = requestAnimationFrame(() => {
      const view = viewport.current;
      if (!view) return;
      node = locateHit(view, messageId, partId);
      if (!node) return;
      jump.current?.();
      const top = view.scrollTop + node.getBoundingClientRect().top - view.getBoundingClientRect().top - 12;
      view.scrollTo({ top: Math.max(0, top), behavior: "instant" });
      node.classList.add(css.hit);
    });
    return () => { cancelAnimationFrame(frame); node?.classList.remove(css.hit); };
  }, [active, viewport, partId, messageId, query]);

  function close() {
    setOpen(false);
    setTerm("");
    setComposing(false);
    select(undefined);
    onClose?.();
    const origin = restore.current;
    restore.current = null;
    requestAnimationFrame(() => {
      if (origin?.isConnected && origin.getClientRects().length) origin.focus({ preventScroll: true });
      else trigger.current?.focus({ preventScroll: true });
    });
  }
  function move(offset: number) {
    if (hits.length) {
      const { partId, messageId } = hits[(index + offset + hits.length) % hits.length];
      select({ partId, messageId });
    } else onMore?.();
  }
  if (!active) return null;
  return (
    <div className={css.find} ref={root} role="search" aria-label="对话内搜索" data-open={open}
      onKeyDown={event => {
        if (event.key !== "Escape" || !open || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      {open ? (
        <div className={css.field}>
          <Search size={14} aria-hidden />
          <Input ref={input} aria-label="搜索当前对话" placeholder="搜索当前对话" value={term} maxLength={200} autoComplete="off"
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(e) => { setTerm(e.target.value); select(undefined); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key !== "Enter") return;
              e.preventDefault();
              e.stopPropagation();
              if (query && !e.repeat) move(e.shiftKey ? -1 : 1);
            }} />
          {query && <span role="status">{hit ? (index + 1) + "/" + hits.length : "无匹配"}</span>}
          <div className={css.actions}>
            {onMore && (
              <Button variant="ghost" size="xs" type="button" onClick={() => {
                if (hit) select({ messageId, partId });
                onMore();
              }} title="加载更早消息">
                更早
              </Button>
            )}
            <IconButton type="button" aria-label="上一处" title="上一处 (Shift+Enter)" disabled={hits.length < 2} onClick={() => move(-1)}>
              <ChevronUp aria-hidden />
            </IconButton>
            <IconButton type="button" aria-label="下一处" title="下一处 (Enter)" disabled={hits.length < 2} onClick={() => move(1)}>
              <ChevronDown aria-hidden />
            </IconButton>
            <IconButton type="button" aria-label="关闭对话内搜索" title="关闭对话内搜索 (Esc)" onClick={close}>
              <X aria-hidden />
            </IconButton>
          </div>
        </div>
      ) : (
        <IconButton ref={trigger} type="button" aria-label="查找对话内容" title="查找对话内容 (⌘/Ctrl F)" aria-keyshortcuts="Control+f Meta+f"
          onClick={() => { setOpen(true); requestAnimationFrame(() => input.current?.focus()); }}>
          <Search aria-hidden />
        </IconButton>
      )}
    </div>
  );
}

// 原生透明子窗口菜单：仅通过 window.open('about:blank', 'best-menu-…') 打开，
// 再把原菜单内容以 createPortal 投到同源子窗口中，避免网页 guest 遮挡原生菜单。
// 思路参考 Orca（MIT，见 desktop/third-party/orca-LICENSE.txt）。
import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export type LiveMenuKind = "more" | "extensions" | "suggestions";

type Rect = { left: number; top: number; width: number; height: number };

function computeRect(kind: LiveMenuKind, anchor: HTMLElement): Rect | null {
  const root = anchor.closest("[data-browser-root]");
  const viewport = root?.querySelector<HTMLElement>("[data-browser-viewport]");
  if (!viewport) return null;
  const r = viewport.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  const maxWidth = Math.max(120, Math.floor(r.width) - 12);
  const maxHeight = Math.max(48, Math.floor(r.height) - 48);
  if (kind === "suggestions") {
    return {
      left: Math.round(window.screenX + r.left + 6),
      top: Math.round(window.screenY + r.top + 2),
      width: maxWidth,
      height: Math.max(48, Math.min(320, maxHeight)),
    };
  }
  const width = Math.min(kind === "more" ? 288 : 360, maxWidth);
  return {
    left: Math.round(window.screenX + r.right - width - 6),
    top: Math.round(window.screenY + r.top + 2),
    width,
    height: Math.max(48, Math.min(kind === "more" ? 600 : 480, maxHeight)),
  };
}

function copyStyles(doc: Document) {
  let css = "";
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | null = null;
    try {
      rules = sheet.cssRules;
    } catch {
      rules = null;
    }
    if (!rules) continue;
    for (const rule of Array.from(rules)) css += rule.cssText + "\n";
  }
  const style = doc.createElement("style");
  style.textContent = css;
  doc.head.appendChild(style);
}

function syncRoot(doc: Document, maxHeight: number, anchor: HTMLElement) {
  const root = doc.documentElement;
  root.className = document.documentElement.className;
  const computed = getComputedStyle(
    anchor.closest("[data-browser-root]") ?? document.documentElement,
  );
  for (let i = 0; i < computed.length; i++) {
    const name = computed[i]!;
    if (name.startsWith("--")) root.style.setProperty(name, computed.getPropertyValue(name));
  }
  // The child document otherwise resolves light-dark() against its own OS preference.
  for (const prop of ["color-scheme", "color", "font-family", "font-size"] as const) {
    const value = computed.getPropertyValue(prop);
    if (value) root.style.setProperty(prop, value);
  }
  root.style.setProperty("--live-menu-max-height", `${Math.max(48, Math.floor(maxHeight))}px`);
}

function prepareDocument(doc: Document, maxHeight: number, anchor: HTMLElement) {
  const inline = document.documentElement.getAttribute("style");
  if (inline) doc.documentElement.setAttribute("style", inline);
  syncRoot(doc, maxHeight, anchor);
  const base = doc.createElement("style");
  base.dataset.liveMenuBase = "";
  base.textContent = [
    "html,body{background:transparent!important;margin:0!important;overflow:hidden!important;font-family:var(--ev-font-sans);}",
    "[data-live-menu-root]{position:relative;width:100%;}",
    "[data-browser-menu],[data-extensions-menu],[role=listbox]{background-color:var(--ev-surface-elevated)!important;color:var(--ev-text-primary);}",
    "[data-browser-menu],[data-extensions-menu]{position:relative!important;inset:auto!important;width:100%!important;max-width:100%!important;margin:0!important;max-height:var(--live-menu-max-height,80vh)!important;box-sizing:border-box;}",
    "[data-suggestions-layer]{position:static!important;width:100%;pointer-events:auto;}",
  ].join("\n");
  doc.head.appendChild(base);
  const root = doc.createElement("div");
  root.dataset.liveMenuRoot = "";
  doc.body.appendChild(root);
  return root;
}

export function LiveMenu({
  kind,
  pageId,
  onClose,
  children,
}: {
  kind: LiveMenuKind;
  pageId: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const onCloseEvent = useEffectEvent(onClose);
  const [win, setWin] = useState<Window | null>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  const [failed, setFailed] = useState(false);
  const rectRef = useRef<Rect | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const rect = anchor ? computeRect(kind, anchor) : null;
    if (!anchor || !rect) {
      // 没有 viewport 时保留 React 侧原样渲染（走上次静态方案）。
      setFailed(true);
      return;
    }
    rectRef.current = rect;
    const name = `best-menu-${kind}-${pageId}`;
    const myToken = Symbol("live-menu");
    let dead = false;
    let owner: Window | null = null;
    let target: Document | null = null;
    let token: Window & { __liveMenuToken?: symbol };
    let observer: ResizeObserver | null = null;
    let portalObserver: MutationObserver | null = null;
    let hostObserver: MutationObserver | null = null;
    let tokenSync = 0;
    let closePoll = 0;
    let opened = false;
    let resizeFrame = 0;
    const closeSelf = () => {
      if (dead) return;
      dead = true;
      onCloseEvent();
    };
    const closeChild = () => {
      if (dead) return;
      dead = true;
      try {
        owner?.close();
      } catch {
        /* ignore */
      }
      onCloseEvent();
    };
    const onKey = (e: KeyboardEvent) => {
      // The inline fallback owns its own Escape handler if the popup was blocked.
      if (!dead && e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        closeChild();
      }
    };
    // 宿主尺寸变化时直接关闭本窗口并通知父组件收起（不关闭宿主的同名窗口）。
    const onHostResize = () => closeSelf();
    const onHostPointer = (e: PointerEvent) => {
      const el = e.target as Element | null;
      if (!el) return;
      // 复用原有「点外收起」：菜单自身与触发器不处理，其余点击交给现有逻辑。
      if (el.closest("[data-browser-menu], [data-extensions-menu]")) return;
      // Let the matching button handle its own toggle on click.
      if (kind === "more" && el.closest<HTMLElement>("[data-more-trigger]")?.dataset.moreTrigger === pageId) return;
      closeSelf();
    };
    const isAlive = () => !dead && !!owner && !!target && token.__liveMenuToken === myToken;
    const isAnchorVisible = () => {
      if (!anchor.isConnected) return false;
      const root = anchor.closest("[data-browser-root]");
      return Boolean(root?.checkVisibility());
    };
    const onResize = () => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        doResize();
      });
    };
    const doResize = () => {
      if (dead || !target || !owner || owner.closed) return;
      const r = rectRef.current;
      if (!r) return;
      try {
        const menuEl = target.querySelector<HTMLElement>("[data-browser-menu], [data-extensions-menu]");
        const portalHost = target.querySelector<HTMLElement>("[data-live-menu-root]");
        const box = (menuEl ?? portalHost)?.getBoundingClientRect();
        if (!box) return;
        if (box.height < 1 || box.width < 1) return;
        const height = Math.max(1, Math.min(Math.ceil(box.height) + 2, r.height));
        if (height === owner.outerHeight) return;
        owner.resizeTo(Math.max(1, r.width), height);
      } catch {
        /* ignore */
      }
    };
    // 捕获阶段挂在 document 上，即使焦点在宿主子元素也能响应 Esc。
    anchor.ownerDocument.addEventListener("keydown", onKey, true);
    anchor.ownerDocument.addEventListener("pointerdown", onHostPointer, true);
    window.addEventListener("resize", onHostResize);
    const open = () => {
      if (dead || opened) return;
      if (!anchor.isConnected) {
        dead = true;
        return;
      }
      opened = true;
      let child: Window | null = null;
      try {
        child = window.open(
          "about:blank",
          name,
          `popup=yes,width=${rect.width},height=${rect.height},left=${rect.left},top=${rect.top},resizable=no`,
        );
      } catch {
        child = null;
      }
      const childDoc = child?.document ?? null;
      if (!child || !childDoc) {
        dead = true;
        setFailed(true);
        return;
      }
      owner = child;
      target = childDoc;
      token = owner as Window & { __liveMenuToken?: symbol };
      token.__liveMenuToken = myToken;
      target.title = "菜单";
      // 仅打开时拷贝一次样式与根变量，后续只更新 CSS 变量，不每 tick 全量同步。
      copyStyles(target);
      const portalHost = prepareDocument(target, rect.height, anchor);
      setDoc(target);
      setWin(owner);
      observer = new ResizeObserver(onResize);
      observer.observe(portalHost);
      portalObserver = new MutationObserver(onResize);
      portalObserver.observe(portalHost, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      tokenSync = window.setInterval(() => {
        if (isAlive() && target) syncRoot(target, rectRef.current?.height ?? rect.height, anchor);
      }, 500);
      closePoll = window.setInterval(() => {
        if (owner?.closed) {
          closeSelf();
          return;
        }
        doResize();
      }, 300);
      owner.addEventListener("keydown", onKey);
      owner.addEventListener("beforeunload", closeSelf);
      owner.addEventListener("unload", closeSelf);
      hostObserver = new MutationObserver((records) => {
        if (!isAnchorVisible()) closeChild();
        else if (isAlive() && target && records.some(record => record.attributeName === "data-light"))
          syncRoot(target, rectRef.current?.height ?? rect.height, anchor);
      });
      hostObserver.observe(anchor.ownerDocument.documentElement, {
        attributes: true,
        subtree: true,
        attributeFilter: ["hidden", "inert", "aria-hidden", "style", "class", "data-light"],
      });
    };
    // StrictMode 重放：延迟到当前 effect 生效之后再真正开窗；cleanup 会取消这次打开。
    queueMicrotask(open);

    return () => {
      dead = true;
      if (resizeFrame) window.cancelAnimationFrame(resizeFrame);
      observer?.disconnect();
      portalObserver?.disconnect();
      hostObserver?.disconnect();
      window.clearInterval(tokenSync);
      window.clearInterval(closePoll);
      window.removeEventListener("resize", onHostResize);
      anchor.ownerDocument.removeEventListener("keydown", onKey, true);
      anchor.ownerDocument.removeEventListener("pointerdown", onHostPointer, true);
      if (!owner || !target) return;
      try {
        owner.removeEventListener("keydown", onKey);
        owner.removeEventListener("beforeunload", closeSelf);
        owner.removeEventListener("unload", closeSelf);
      } catch {
        /* ignore */
      }
      // StrictMode 重跑：同名窗口已被新 effect 接管的，旧 cleanup 不得关闭它。
      const reused = token.__liveMenuToken !== myToken;
      if (reused) return;
      target.defaultView?.stop?.();
      try {
        owner.document.title = "";
        owner.close();
      } catch {
        /* ignore */
      }
    };
  }, [kind, pageId]);

  const host = win && doc ? doc.querySelector<HTMLElement>("[data-live-menu-root]") : null;
  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      {failed ? children : null}
      {win && host ? createPortal(children, host) : null}
    </>
  );
}

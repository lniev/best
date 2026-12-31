/// <reference types="vite/client" />
import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Cloud,
  Hand,
  CircleAlert,
  Globe,
  Shield,
} from "lucide-react";
import type {
  LocalAgentBridge,
  SidebarBrowserCommand,
  SidebarBrowserState,
} from "@best/desktop-sdk";
import { Button } from "@best/ui/button";
import { BrowserFindBar, BrowserToolbar } from "@best/workspace/tools/browser";
import { useExtensionSlots } from "@best/workspace/session";
import styles from "./sidebar-browser.module.css";
import { LiveMenu } from "./live-menu";
import { BrowserPicker } from "./browser-picker";
import { BrowserMenu, type Library, type MenuPanel, type Proxy } from "./browser-menu";
import { cookieImportFeedback, refreshFeedback, type CookieConfirmation } from "./cookie-feedback";
import { CookieImportDialog } from "./cookie-import-dialog";
import { ExtensionButton } from "./browser-extensions";
import { BrowserReview, type ReviewProps } from "./browser-review";
import { BrowserDebug, DevServices } from "./browser-debug";
import {
  AddressSuggestions,
  buildSuggestions,
  canSearch,
  searchUrl,
  type Suggestion,
} from "./address-suggestions";

export function browserAddress(raw: string): string | undefined {
  const value = raw.trim();
  const explicit = /^https?:\/\//i.test(value);
  const authority = value.replace(/^https?:\/\//i, "").split(/[/?#]/, 1)[0];
  if (!authority || authority.includes("@") || /[\\\p{Cc}\p{Cf}]/u.test(value))
    return;
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?$/i.test(authority);
  if (!explicit && !local && !authority.includes(".")) return;
  try {
    const url = new URL(
      explicit ? value : (local ? "http://" : "https://") + value,
    );
    if (!url.hostname || url.username || url.password || url.href.length > 8192)
      return;
    return url.href;
  } catch {
    return;
  }
}

const overlays =
  'dialog[open], :popover-open, [aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
// Only overlays inside the same browser slot may show a temporary cover frame.
const slotMenus = "[data-browser-menu], [data-extensions-menu]";

type Bounds = { x: number; y: number; width: number; height: number };
type BrowserBridge = Pick<LocalAgentBridge, "browser" | "onBrowser">;
type DockIntent = "quote" | "review" | "share";
type PageCommand = Exclude<SidebarBrowserCommand, { op: "openLink"|"browserScope" }>;
type SlotState =
  | { kind: "hidden" }
  | { kind: "bounds"; bounds: Bounds }
  | { kind: "blocked" }
  | { kind: "covered"; bounds: Bounds };

function intersects(a: DOMRect, b: DOMRect) {
  return (
    Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
    Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
  );
}

function slotState(slot: HTMLElement): SlotState {
  const root = slot.closest("[data-browser-root]");
  if (
    document.hidden ||
    slot.closest('[inert], [aria-hidden="true"]') ||
    !slot.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  )
    return { kind: "hidden" };
  // Round inward so the native page never covers adjacent controls.
  const rect = slot.getBoundingClientRect();
  const x = Math.ceil(rect.left);
  const y = Math.ceil(rect.top);
  const width = Math.floor(rect.right) - x;
  const height = Math.floor(rect.bottom) - y;
  if (
    x < 0 ||
    y < 0 ||
    width < 1 ||
    height < 1 ||
    x + width > window.innerWidth ||
    y + height > window.innerHeight ||
    rect.width < 1 ||
    rect.height < 1
  )
    return { kind: "hidden" };
  let covered = false;
  for (const el of Array.from(document.querySelectorAll(overlays))) {
    if (!el.checkVisibility({ checkVisibilityCSS: true })) continue;
    const box = el.getBoundingClientRect();
    if (!intersects(rect, box)) continue;
    const scroller = el.closest('[role="listbox"]');
    if (
      box.width >= 1 &&
      box.height >= 1 &&
      scroller &&
      scroller !== el &&
      !intersects(rect, scroller.getBoundingClientRect())
    )
      continue;
    // Global or foreign overlays must never expose the guest: keep hiding it.
    if (!root || !el.closest(slotMenus) || el.closest("[data-browser-root]") !== root)
      return { kind: "blocked" };
    covered = true;
  }
  const bounds = { x, y, width, height };
  return covered ? { kind: "covered", bounds } : { kind: "bounds", bounds };
}

// A native guest sits above the renderer, including its dialogs and menus.
// Keep it alive while covered, then restore the slot's current position.
function useBrowserViewport(
  bridge: BrowserBridge,
  pageId: string,
  visible: boolean,
  navKey: string,
  workspaceProjectId: string | undefined,
  primary: boolean,
) {
  const viewport = useRef<HTMLDivElement>(null);
  const coverRef = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    const slot = viewport.current;
    const img = coverRef.current;
    if (!slot || !img) return;
    let lastKey = "";
    let generation = 0;
    let frame = 0;
    const page = (command: PageCommand) =>
      bridge.browser({ ...command, pageId }).catch(() => undefined);
    const clearSrc = () => {
      if (img.hasAttribute("src")) img.removeAttribute("src");
    };
    const cover = async (ticket: number) => {
      const current = () => ticket === generation && slotState(slot).kind === "covered";
      const data = await page({ op: "coverFrame", pageId }).then((r) => r?.coverFrame);
      if (!current()) return;
      if (data) {
        img.src = data;
        try {
          await img.decode();
        } catch {
          if (ticket === generation) clearSrc();
        }
      } else {
        clearSrc();
      }
      if (current()) void page({ op: "hide", covered: true });
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      const current = slotState(slot);
      const key = current.kind === "bounds" ? JSON.stringify(current) : current.kind;
      if (key === lastKey) return;
      lastKey = key;
      const ticket = ++generation;
      if (current.kind === "bounds") {
        void page({
          op: "bounds",
          ...current.bounds,
          projectId: workspaceProjectId,
          primary,
        }).finally(() => {
          if (ticket === generation) clearSrc();
        });
      } else if (current.kind === "covered") {
        void cover(ticket);
      } else {
        clearSrc();
        void page({ op: "hide" });
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    if (!visible) {
      clearSrc();
      void page({ op: "hide" });
      return;
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(slot);
    const changes = new MutationObserver((records) => {
      for (const { target, attributeName } of records) {
        if (
          (attributeName !== "style" && attributeName !== "class") ||
          target.contains(slot) ||
          (target instanceof Element && target.matches(overlays))
        )
          return schedule();
      }
    });
    changes.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["open", "role", "hidden", "inert", "aria-hidden", "aria-modal", "data-open", "style", "class"],
    });
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    document.addEventListener("visibilitychange", sync, options);
    document.addEventListener("toggle", schedule, options);
    document.addEventListener("transitionend", schedule, options);
    window.addEventListener("resize", schedule, options);
    window.addEventListener("scroll", schedule, options);
    window.visualViewport?.addEventListener("resize", schedule, options);
    sync();
    return () => {
      events.abort();
      resize.disconnect();
      changes.disconnect();
      cancelAnimationFrame(frame);
      generation++;
      clearSrc();
      void page({ op: "hide", covered: true });
    };
  }, [bridge, pageId, visible, navKey, workspaceProjectId, primary]);
  return { viewport, coverRef };
}

type Props = ReviewProps & {
  bridge: BrowserBridge;
  active: boolean;
  pageId: string;
  initialUrl?: string;
  privateMode?: boolean;
  restoreId?: string;
  onNewPrivate?(): void;
  onTitle?(value: string): void;
  onQuote?(text: string): void;
  onShortcut?(shortcut: "new" | "close"): void;
  conversationId?: string;
  workspaceProjectId?: string;
  primary?: boolean;
  onPopup?(pageId: string): void;
  onReopen?(): void;
  onAddress?(url: string): void;
  onOpenBrowserSettings?(): void;
  onReturnToChat?(action: DockIntent): void;
  dockIntent?: DockIntent;
  onDockIntentHandled?(): void;
};

export function SidebarBrowser(props: Props) {
  return <BrowserPage key={props.pageId} {...props} />;
}

function BrowserPage({
  bridge,
  active,
  pageId,
  initialUrl,
  privateMode,
  restoreId,
  onNewPrivate,
  onTitle,
  onQuote,
  onShortcut,
  conversationId,
  workspaceProjectId,
  primary = false,
  onPopup,
  onReopen,
  onAddress,
  onOpenBrowserSettings,
  onReturnToChat,
  dockIntent,
  onDockIntentHandled,
  onReview,
  reviewImages,
}: Props) {
  const requestLogin = useExtensionSlots()?.requestLogin;
  const detached = !!onReturnToChat;
  const input = useRef<HTMLInputElement>(null);
  const [page, setPage] = useState<SidebarBrowserState>();
  const [share, setShare] = useState<SidebarBrowserState["sharedBrowser"]>();
  const isPrivate = page?.privateMode ?? !!privateMode;
  const privateRef = useRef(false);
  useLayoutEffect(() => {
    privateRef.current = isPrivate;
  }, [isPrivate]);
  const [draft, setDraft] = useState<string>();
  const [warning, setWarning] = useState("");
  const [retry, setRetry] = useState<{ command: PageCommand; label: string }>();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuInitialPanel, setMenuInitialPanel] = useState<MenuPanel>("main");
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [cookieImport, setCookieImport] = useState<SidebarBrowserState["cookieImport"]>(undefined);
  const [cookieBusy, setCookieBusy] = useState<"importing" | "refreshing" | null>(null);
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const [cookieDialogSiteOnly, setCookieDialogSiteOnly] = useState(false);
  const [loginDismissed, setLoginDismissed] = useState<string | null>(null);
  const [cookieKept, setCookieKept] = useState<CookieConfirmation | null>(null);
  const [lib, setLib] = useState<Library>();
  const libraryData = isPrivate ? undefined : lib;
  const [libError, setLibError] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestIndex, setSuggestIndex] = useState(0);
  const [switching, setSwitching] = useState(false);
  const [preview, setPreview] = useState<{ url: string; text: string }>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const findInput = useRef<HTMLInputElement>(null);
  const [oneShot, setOneShot] = useState<NonNullable<SidebarBrowserState["feedback"]>>();
  const [notice, setNotice] = useState("");
  const requests = useRef({ version: 0, mounted: 0, opened: false });
  const shortcut = useRef(onShortcut);
  const lastTitle = useRef<string>(undefined);
  const lastAddress = useRef<string>(undefined);
  if (!active && page) setPage(undefined);
  if (!active && menuOpen) setMenuOpen(false);
  if (!active && preview) setPreview(undefined);
  if (!active && reviewOpen) setReviewOpen(false);
  if ((!active || isPrivate) && extensionsOpen) setExtensionsOpen(false);
  if (!active || isPrivate) {
    if (cookieDialogOpen) {
      setCookieDialogOpen(false);
      setCookieDialogSiteOnly(false);
    }
    if (cookieKept) setCookieKept(null);
  }
  if (!active && cookieImport !== undefined) setCookieImport(undefined);
  if (
    preview &&
    (!active || page?.url !== preview.url || page?.loading || page.error)
  )
    setPreview(undefined);
  useLayoutEffect(() => {
    shortcut.current = onShortcut;
  }, [onShortcut]);


  useLayoutEffect(() => {
    if (!active || !notice) return;
    const timer = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(timer);
  }, [active, notice]);
  useLayoutEffect(() => {
    // Switching tabs in a standalone window unmounts the toolbar. Main keeps
    // the corresponding WebContentsView alive until the user closes it.
    if (detached) return;
    const current = requests.current;
    const generation = ++current.mounted;
    return () => {
      // StrictMode remounts before the microtask. A hidden tab stays mounted.
      queueMicrotask(() => {
        if (current.mounted === generation)
          void bridge.browser({ op: "dispose", pageId }).catch(() => {});
      });
    };
  }, [bridge, pageId, detached]);

  const request = useCallback(
    (command: PageCommand, retryable = true) => {
      const current = requests.current;
      const id = ++current.version;
      void bridge.browser({ ...command, pageId }).then(
        (next) => {
          if (current.version !== id || next.pageId !== pageId) return;
          if (next.sharedBrowser) setShare(next.sharedBrowser);
          setWarning("");
          setRetry(undefined);
          if (next.library && !(next.privateMode ?? privateMode))
            setLib(next.library);
          setPage(next);
        },
        () => {
          if (current.version === id) {
            setWarning("无法完成浏览器操作，请重试。");
            setRetry(
              retryable && command.op !== "state"
                ? { command, label: "重试" }
                : undefined,
            );
          }
        },
      );
    },
    [bridge, pageId, privateMode],
  );
  const runFind = useCallback(
    (value: string, forward: boolean, next: boolean) => {
      request({ op: "find", pageId, query: value, forward, next });
    },
    [request, pageId],
  );
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setQuery("");
    input.current?.focus({ preventScroll: true });
    request({ op: "find", pageId, query: "", forward: true, next: false });
  }, [request, pageId]);

  // 回调通过 layout ref 同步，避免订阅 effect 随父组件渲染反复重建。
  const callbacksRef = useRef({ onPopup, onShortcut, onReview, onReopen, onAddress });
  useLayoutEffect(() => {
    callbacksRef.current = { onPopup, onShortcut, onReview, onReopen, onAddress };
  });
  // 库操作不推进 page 版本；library 仅在库请求回复中携带。
  const libVersion = useRef(0);
  const readLibrary = useCallback(
    (onError?: () => void) => {
      const id = ++libVersion.current;
      void bridge.browser({ op: "library" }).then(
        (next) => {
          const valid = !!next.library && !next.privateMode && !privateRef.current;
          if (id !== libVersion.current) return;
          if (next.errorCode === "LIBRARY_ERROR" || !valid) {
            if (onError) onError();
            else setLibError(true);
            return;
          }
          setLibError(false);
          setLib(next.library!);
        },
        () => {
          if (id === libVersion.current) {
            if (onError) onError();
            else setLibError(true);
          }
        },
      );
    },
    [bridge],
  );
  const library = useCallback(
    (command: PageCommand, onError?: () => void) => {
      if (command.op === "library") {
        readLibrary(onError);
        return;
      }
      const id = ++libVersion.current;
      void bridge.browser(command).then(
        (next) => {
          const valid = !!next.library && !next.privateMode && !privateRef.current;
          if (id !== libVersion.current) return;
          if (next.errorCode === "LIBRARY_ERROR" || !valid) {
            if (onError) onError();
            else setLibError(true);
            return;
          }
          setLibError(false);
          setLib(next.library!);
        },
        () => {
          if (id === libVersion.current) {
            if (onError) onError();
            else setLibError(true);
          }
        },
      );
    },
    [bridge, readLibrary],
  );

  const openMenu = useCallback(
    (next: MenuPanel = "main") => {
      setExtensionsOpen(false);
      setMenuInitialPanel(next);
      setMenuOpen(true);
      if (!isPrivate) library({ op: "library" }, () => setLibError(true));
    },
    [isPrivate, library],
  );
  const handleShortcut = useEffectEvent((action: string) => {
    if (action === "address") {
      const el = input.current;
      if (el) {
        el.focus();
        el.select();
      }
      return;
    }
    if (action === "find") {
      setFindOpen(true);
      requestAnimationFrame(() => findInput.current?.focus({ preventScroll: true }));
      return;
    }
    if (action === "reload") {
      if (page?.url && !page?.error) request({ op: "reload" });
      return;
    }
    if (action === "history") {
      if (!isPrivate) openMenu("history");
      return;
    }
    if (action === "reopen") {
      callbacksRef.current.onReopen?.();
      return;
    }
    if (action === "new" || action === "close")
      callbacksRef.current.onShortcut?.(action);
  });

  const libOp = useCallback(
    (command: PageCommand) => {
      setLibError(false);
      library(command);
    },
    [library],
  );

  // 代理切换不依赖手势：先经 bridge 改配置，再 reload 仅当前页；手势只触发初始命令。
  const configure = useCallback(
    (proxy: Proxy, onDone?: () => void) => {
      const currentPrivate = isPrivate;
      setLibError(false);
      const done = (message?: string) => {
        setSwitching(false);
        if (message) setWarning(message);
      };
      const applyState = (state: SidebarBrowserState | undefined) => {
        if (state?.pageId !== pageId) return;
        requests.current.version++;
        if (state.library && !(state.privateMode ?? privateMode))
          setLib(state.library);
        setPage(state);
      };
      void bridge
        .browser({ op: "configure", proxy })
        .then((applied) => {
          if (applied.errorCode === "LIBRARY_ERROR") {
            done("无法更改代理设置，请重试。");
            return;
          }
          if (applied.library && !(applied.privateMode ?? privateMode)) setLib(applied.library);
          return bridge
            .browser({ op: "reload", pageId })
            .then(
              (next) => {
                applyState(next);
                done();
                onDone?.();
              },
              () =>
                bridge
                  .browser({
                    op: "state",
                    pageId,
                    ...(privateMode || currentPrivate ? { privateMode: true } : {}),
                  })
                  .catch(() => undefined)
                  .then((state) => {
                    applyState(state);
                    done("代理已切换，但当前页重新加载失败，请点击重试。");
                    onDone?.();
                  }),
            );
        })
        .catch(() => done("无法更改代理设置，请重试。"));
    },
    [bridge, pageId, privateMode, isPrivate],
  );

  useLayoutEffect(() => {
    if (!active) return;
    const current = requests.current;
    let attached = true;
    const unsubscribe = bridge.onBrowser(
      ({ pickedText, shortcut: action, feedback: oneShotFeedback, notice: oneShotNotice, popupPageId, popupClosed: closed, ...next }) => {
        if (!attached || next.pageId !== pageId) return;
        if (oneShotNotice) {
          setNotice(oneShotNotice);
        }
        const callbacks = callbacksRef.current;
        if (popupPageId) callbacks.onPopup?.(popupPageId);
        if (closed) callbacks.onShortcut?.("close");
        if (oneShotFeedback && callbacksRef.current.onReview) {
          setOneShot(oneShotFeedback);
          setReviewOpen(true);
          setPreview(undefined);
        }
        if (next.library) {
          if (!(next.privateMode ?? privateMode)) setLib(next.library);
          return;
        }
        if (action) {
          handleShortcut(action);
          return;
        }
        // A navigation event supersedes any older in-flight state reply.
        current.version++;
        setRetry(undefined);
        setPage(next);
        if (pickedText !== undefined) {
          if (pickedText) setPreview({ url: next.url, text: pickedText });
          else setWarning("没有可引用的可见文字，请选择其他内容。");
        }
      },
      pageId,
    );
    queueMicrotask(() => {
      if (!attached) return;
      const state: SidebarBrowserCommand = {
        op: "state",
        ...(privateMode ? { privateMode: true } : {}),
        ...(restoreId ? { restoreId } : {}),
      };
      if (current.opened || !initialUrl) {
        current.opened = true;
        request(state, false);
        return;
      }
      current.opened = true;
      const address = browserAddress(initialUrl);
      if (address)
        request({
          op: "navigate",
          url: address,
          ...(privateMode ? { privateMode: true } : {}),
        });
      else {
        setWarning("请输入有效的 HTTP 或 HTTPS 网址。");
        request(state, false);
      }
    });
    return () => {
      attached = false;
      current.version++;
      unsubscribe();
    };
  }, [active, bridge, initialUrl, pageId, privateMode, request, restoreId]);

  // 非私密页在激活时读取一次库用于自动补全和收藏星标，私密模式绝不读取。
  useLayoutEffect(() => {
    let cancelled = false;
    if (active && !isPrivate) {
      const id = ++libVersion.current;
      void bridge.browser({ op: "library", ...(pageId ? { pageId } : {}) }).then(
        (next) => {
          if (cancelled || id !== libVersion.current) return;
          if (next.errorCode === "LIBRARY_ERROR") {
            setLibError(true);
            return;
          }
          if (next.library && !(next.privateMode ?? privateMode)) {
            setLibError(false);
            setLib(next.library);
          }
        },
        () => {
          if (!cancelled && id === libVersion.current) setLibError(true);
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [active, isPrivate, pageId, privateMode, bridge]);

  useLayoutEffect(() => {
    let cancelled = false;
    if (active && !isPrivate) {
      void bridge.browser({ op: "cookieImportStatus", ...(pageId ? { pageId } : {}) }).then(
        (next) => {
          if (!cancelled && next.cookieImport !== undefined) setCookieImport(next.cookieImport);
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [active, isPrivate, pageId, bridge]);

  const sharing = !detached && !requestLogin && !isPrivate && !privateMode && (share?.phase === "online" || share?.phase === "connecting");
  const toggleShare = requestLogin ?? (() => request({ op: "shareBrowser", enabled: !sharing, pageId }, false));
  const [controlled, setControlled] = useState(false);
  useLayoutEffect(() => bridge.onBrowser((update) => {
    if (detached) return;
    if (update.agentActive !== undefined) setControlled(update.agentActive);
    if(!requestLogin && update.sharedBrowser) {
      setShare(update.sharedBrowser)
      if(update.sharedBrowser.phase==="online")setNotice((update.sharedBrowser.name??"浏览器")+" 已连接。在 Everon Cloud 输入框选择此设备，网页内容会发给模型。")
      if(update.sharedBrowser.phase==="error")setNotice("浏览器共享已断开，请在「更多」中重新连接。")
    }
  }, pageId), [bridge, pageId, requestLogin, detached]);
  const moreRef = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => {
    setMenuOpen(false);
    queueMicrotask(() => moreRef.current?.focus());
  }, []);
  const setExtensionPanel = useCallback((next: boolean) => {
    if (next) setMenuOpen(false);
    else queueMicrotask(() => moreRef.current?.focus());
    setExtensionsOpen(next);
  }, []);
  const refreshCookies = useCallback(async (confirmationId?: string) => {
    if (privateRef.current || cookieBusy) return;
    setCookieBusy("refreshing");
    setNotice("");
    setWarning("");
    setCookieKept(null);
    try {
      const next = await bridge.browser({
        op: "cookieRefresh",
        ...(pageId ? { pageId } : {}),
        ...(confirmationId ? { confirmationId } : {}),
      });
      if (next.error) {
        setWarning(next.error);
        if (next.errorCode === "no-refresh-source") {
          setCookieDialogSiteOnly(false);
          setCookieDialogOpen(true);
        }
        return;
      }
      if (next.cookieImport !== undefined) setCookieImport(next.cookieImport);
      const feedback = refreshFeedback(next.cookieImportResult);
      setCookieKept(feedback.confirmation ?? null);
      if (feedback.ok) setNotice(feedback.text);
      else setWarning(feedback.text);
    } catch {
      setWarning("Cookie 刷新失败，请重试。");
    } finally {
      setCookieBusy(null);
    }
  }, [bridge, cookieBusy, pageId]);

  const url = page?.url ?? "";
  const host = url && URL.canParse(url) ? new URL(url).host : "";
  const pageHost = url && URL.canParse(url) ? new URL(url).hostname : "";
  const pageReady =
    !!page && !!url && !page.loading && !page.error && !privateMode && !isPrivate;
  const showDebug = debugOpen && pageReady && active;
  const nextAddress =
    active && page && page.url && !page.loading && !page.error ? page.url : "";
  // 仅在页面 URL 或账户会话变化时清理反馈与查找状态。
  const pageSessionKey = `${page?.url ?? ""}\n${conversationId ?? ""}`;
  const lastSession = useRef(pageSessionKey);
  useLayoutEffect(() => {
    if (lastSession.current === pageSessionKey) return;
    lastSession.current = pageSessionKey;
    setFindOpen(false);
    setQuery("");
    setReviewOpen(false);
    setOneShot(undefined);
  }, [pageSessionKey]);
  useLayoutEffect(() => {
    if (lastAddress.current === nextAddress) return;
    lastAddress.current = nextAddress;
    callbacksRef.current.onAddress?.(nextAddress);
  }, [page, nextAddress]);
  // 失活时清理查找、调试与查询状态，并中止未完成的页面请求。
  useLayoutEffect(() => {
    if (!active) requests.current.version++;
  }, [active]);
  const { viewport, coverRef } = useBrowserViewport(
    bridge,
    pageId,
    active && !!url && !page?.error && !preview,
    `${page?.url ?? ""}\n${page?.loading ?? ""}`,
    workspaceProjectId,
    primary,
  );
  const title = page && (page.title.trim() || host || "新网页");
  const committedUrl = page && !page.loading && !page.error ? url : "";
  const bookmarked =
    !!committedUrl &&
    !!libraryData?.bookmarks.some((b) => b.url === committedUrl);
  useLayoutEffect(() => {
    if (title && title !== lastTitle.current) {
      lastTitle.current = title;
      onTitle?.(title);
    }
  }, [title, onTitle]);
  const canFind = !!page && !!url && !page.loading && !page.error;
  const openFind = () => {
    setFindOpen(true);
    requestAnimationFrame(() => findInput.current?.focus({ preventScroll: true }));
  };
  const suggestions =
    draft !== undefined && suggestOpen && !isPrivate
      ? buildSuggestions(draft, libraryData?.history ?? [], libraryData?.bookmarks ?? [], browserAddress(draft))
      : [];
  const navigate = (address: string) => {
    input.current?.blur();
    setWarning("");
    setDraft(undefined);
    setSuggestOpen(false);
    request({
      op: "navigate",
      url: address,
      ...(isPrivate || privateMode ? { privateMode: true } : {}),
    });
  };
  const reviewFeedback =
    page &&
    !!onReview &&
    !!page.url &&
    !page.loading &&
    !page.error &&
    !privateMode &&
    !isPrivate &&
    (() => {
      if (!oneShot) return undefined;
      if (oneShot.url) {
        try {
          const reported = new URL(oneShot.url);
          const current = new URL(page.url);
          if (
            reported.origin !== current.origin ||
            reported.pathname !== current.pathname
          )
            return undefined;
        } catch {
          return undefined;
        }
      }
      return oneShot;
    })();
  const reviewVisible = reviewOpen && !!reviewFeedback;
  const addressReady = !!url && !page?.error;
  const canPick = (!!onQuote || detached) && addressReady && !page?.loading && !preview;
  const reviewDisabled =
    !pageReady || !!reviewFeedback || !!preview || !!page?.picking || !!page?.loading;
  const canReload = !!url || !!page?.loading;
  const canZoom = addressReady;
  const canDevTools = addressReady;
  const handled = useRef<DockIntent | undefined>(undefined);
  const firstState = useRef(true);
  useLayoutEffect(() => {
    if (detached && active && page && firstState.current) {
      firstState.current = false;
      if (!page.url && !page.loading && !page.error) input.current?.focus();
    }
    if (!dockIntent) {
      handled.current = undefined;
      return;
    }
    if (detached || !active || !page || page.loading || handled.current === dockIntent) return;
    // Wait for the live view to get its new bounds before anchoring a menu.
    const frame = requestAnimationFrame(() => {
      handled.current = dockIntent;
      onDockIntentHandled?.();
      // Returning a page grants no permission to pick, share or send data.
      if (!page.url || page.error || (isPrivate && dockIntent !== "quote") ||
          (dockIntent === "quote" && !onQuote) || (dockIntent === "review" && !onReview)) {
        setNotice("网页已移回，当前会话暂不支持此操作。");
        return;
      }
      openMenu("main");
    });
    return () => cancelAnimationFrame(frame);
  }, [active, detached, dockIntent, isPrivate, onDockIntentHandled, onQuote, onReview, openMenu, page]);
  function browserKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat || event.isComposing ||
        !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "f") openFind();
    else if (key === "l") {
      input.current?.focus();
      input.current?.select();
    } else if (key === "h" && !isPrivate) openMenu("history");
    else if (key === "r") request({ op: event.shiftKey ? "hardReload" : "reload" });
    else if (key === "=" || key === "+") request({ op: "zoom", direction: "in" });
    else if (key === "-") request({ op: "zoom", direction: "out" });
    else if (key === "0") request({ op: "zoom", direction: "reset" });
    else return;
    event.preventDefault();
  }
  // In an independent window focus may be on its tab strip or the document.
  const chromeKey = useEffectEvent((event: KeyboardEvent) => {
    if (!document.querySelector(":modal")) browserKey(event);
  });
  useLayoutEffect(() => {
    if (!detached || !active) return;
    const handle = (event: KeyboardEvent) => chromeKey(event);
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [detached, active]);
  const pick = (item: Suggestion) => {
    if (item.kind === "url") return navigate(item.url);
    if (item.kind === "search") return navigate(searchUrl(item.query));
    const address = browserAddress(item.entry.url);
    if (address) navigate(address);
    else setWarning("该记录不是有效的 HTTP 或 HTTPS 网址。");
  };
  return (
    <section
      className={styles.browser}
      hidden={!active}
      data-page-id={pageId}
      data-browser-root=""
      data-detached={detached || undefined}
      data-private={isPrivate || undefined}
      role="tabpanel"
      aria-label="浏览器"
      onKeyDown={detached ? undefined : (event) => browserKey(event.nativeEvent)}
    >
      <BrowserToolbar
        pageId={pageId}
        detached={detached}
        privateMode={isPrivate}
        host={host}
        addressTitle={[page?.title, url].filter(Boolean).join("\n")}
        addressRef={input}
        value={draft ?? url}
        canGoBack={page?.canGoBack}
        canGoForward={page?.canGoForward}
        canReload={canReload}
        loading={page?.loading}
        onBack={() => request({ op: "back" })}
        onForward={() => request({ op: "forward" })}
        onReload={() => request({ op: "reload" })}
        onStop={() => request({ op: "stop" })}
        onSubmit={(text) => {
          if (suggestOpen && suggestions.length > 0) {
            pick(suggestions[Math.min(suggestIndex, suggestions.length - 1)]);
            return;
          }
          const address = browserAddress(text);
          if (!address) {
            const query = draft?.trim();
            if (query && canSearch(query) && !/^[a-z][a-z0-9+.-]*:/i.test(query)) {
              navigate(searchUrl(query));
              return;
            }
            setWarning("请输入有效的 HTTP 或 HTTPS 网址。");
            input.current?.focus();
            return;
          }
          navigate(address);
        }}
        onChange={(value) => {
          setDraft(value);
          setWarning("");
          setSuggestOpen(!isPrivate);
          setSuggestIndex(0);
        }}
        onAddressFocus={() => {
          if (draft !== undefined) {
            if (!isPrivate) setSuggestOpen(true);
            setSuggestIndex(0);
          }
        }}
        onAddressBlur={() => setSuggestOpen(false)}
        suggestionsId={`${pageId}-suggestions`}
        activeSuggestion={suggestions.length ? `${pageId}-suggestions-${suggestIndex}` : undefined}
        onAddressKeyDown={(event) => {
          if (
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "f"
          ) {
            event.preventDefault();
            openFind();
            return;
          }
          if (suggestions.length > 0 && !event.nativeEvent.isComposing) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSuggestIndex((i) => {
                const n = suggestions.length;
                const d = event.key === "ArrowDown" ? 1 : -1;
                return (i + d + n) % n;
              });
              return;
            }
            if (event.key === "Enter" && !event.nativeEvent.shiftKey) {
              event.preventDefault();
              pick(suggestions[Math.min(suggestIndex, suggestions.length - 1)]);
              return;
            }
          }
          if (event.key !== "Escape" || event.nativeEvent.isComposing)
            return;
          event.preventDefault();
          if (suggestOpen) {
            setSuggestOpen(false);
            setDraft(undefined);
            return;
          }
          setDraft(undefined);
          setWarning("");
          event.currentTarget.blur();
        }}
        bookmarked={bookmarked}
        canBookmark={!!committedUrl}
        onBookmark={() => {
          setMenuOpen(false);
          library({ op: "bookmark", pageId });
          setDraft(undefined);
        }}
        moreRef={moreRef}
        moreOpen={menuOpen}
        onMore={() => {
          if (menuOpen) closeMenu();
          else openMenu("main");
        }}
      />
      {(sharing || controlled) && (
        <div className={styles.controlBar} data-density="compact" role="group" aria-label="网页控制状态">
          {sharing && (
            <Button variant="ghost"
              type="button"
              title={"停止共享内置浏览器 · " + (share?.name ?? "连接中")}
              aria-label="停止共享内置浏览器"
              onClick={toggleShare}
            >
              <Cloud aria-hidden size={14} />
              {share?.phase === "connecting" ? "连接中" : "共享中"}
              <strong>停止共享</strong>
            </Button>
          )}
          {controlled && (
            <Button variant="ghost"
              type="button"
              title="停止本轮网页操作并接管"
              aria-label="停止网页操作并接管"
              onClick={() => request({ op: "takeover", pageId })}
            >
              <Hand aria-hidden size={14} />
              Agent 操作中
              <strong>接管</strong>
            </Button>
          )}
        </div>
      )}
      {!isPrivate && extensionsOpen && (
        <ExtensionButton
          bridge={bridge}
          pageId={pageId}
          currentUrl={committedUrl}
          onNavigate={navigate}
          open={extensionsOpen}
          onOpenChange={setExtensionPanel}
          hideTrigger
        />
      )}
      {findOpen && (
        <BrowserFindBar
          inputRef={findInput}
          value={query}
          index={page?.findResult?.index}
          total={page?.findResult?.total}
          onChange={(value) => {
            setQuery(value);
            runFind(value, true, false);
          }}
          onFind={forward => runFind(query, forward, true)}
          onClose={closeFind}
        />
      )}
      {suggestOpen && suggestions.length > 0 && !isPrivate && (
        <LiveMenu kind="suggestions" pageId={pageId} onClose={() => setSuggestOpen(false)}>
          <div className={styles.suggestionLayer} data-suggestions-layer="">
            <AddressSuggestions
              items={suggestions}
              active={suggestIndex}
              listId={`${pageId}-suggestions`}
              onActive={setSuggestIndex}
              onPick={pick}
              onClose={() => {
                setSuggestOpen(false);
                setDraft(undefined);
              }}
            />
          </div>
        </LiveMenu>
      )}
      {menuOpen && (
        <LiveMenu kind="more" pageId={pageId} onClose={closeMenu}>
          <BrowserMenu
            library={libraryData}
            cookieImport={cookieImport}
            cookieBusy={!!cookieBusy}
            onImportCookies={() => {
              setCookieDialogSiteOnly(false);
              setCookieDialogOpen(true);
            }}
            onRefreshCookies={() => void refreshCookies()}
            initialPanel={menuInitialPanel}
            privateMode={isPrivate}
            zoom={page?.zoom ?? 1}
            canZoom={canZoom}
            canFind={canFind}
            canReload={canReload}
            canDevTools={canDevTools}
            committedUrl={committedUrl}
            browserPicker={!isPrivate && !privateMode && committedUrl ? (
              <BrowserPicker key={committedUrl} bridge={bridge} pageId={pageId} url={committedUrl} close={closeMenu} />
            ) : undefined}
            onCopyUrl={async (clipboard) => {
              if (!committedUrl) return;
              try {
                await (clipboard ?? navigator.clipboard).writeText(committedUrl);
                setNotice("已复制网址");
              } catch {
                setWarning("无法复制网址，请手动复制。");
              }
            }}
            sharing={sharing}
            returnToChat={detached}
            onShare={isPrivate ? undefined : onReturnToChat ? () => onReturnToChat("share") : toggleShare}
            debugging={showDebug}
            onDebug={privateMode ? undefined : () => setDebugOpen(!showDebug)}
            canClosePage={!!url || !!page?.loading || !!page?.error}
            onClosePage={() => {
              if (detached) return onShortcut?.("close");
              setDraft(undefined);
              request({ op: "close" });
              queueMicrotask(() => input.current?.focus());
            }}
            showPick={!!onQuote || detached}
            canPick={canPick}
            picking={!!page?.picking}
            onPick={onReturnToChat ? () => onReturnToChat("quote") :
              () => request({ op: page?.picking ? "cancelPick" : "pick" })}
            onReview={
              onReturnToChat ? () => onReturnToChat("review") : onReview
                ? () => request({
                    op: page?.feedbackPicking ? "cancelFeedback" : "feedback",
                    pageId,
                  })
                : undefined
            }
            reviewActive={!!page?.feedbackPicking}
            reviewDisabled={reviewDisabled}
            onNewPrivate={onNewPrivate}
            onFind={openFind}
            onZoom={(direction) => request({ op: "zoom", direction })}
            onHardReload={() => request({ op: "hardReload" })}
            onDevTools={() => {
              setMenuOpen(false);
              void bridge.browser({ op: "devTools", pageId }).catch(() =>
                setWarning("无法打开开发者工具，请重试。"),
              );
            }}
            onOpenExternal={() => {
              if (!committedUrl) return;
              void bridge.browser({
                op: "openInBrowser",
                pageId,
                browser: "default",
                expectedUrl: committedUrl,
              }).catch(() => setWarning("无法在默认浏览器中打开，请重试。"));
            }}
            onExtensions={() => setExtensionPanel(true)}
            onSettings={onOpenBrowserSettings}
            onCommand={(op) => libOp({ op })}
            onDownload={(d, action) => libOp({ op: "download", id: d.id, action })}
            onOpen={(target) => {
              const address = browserAddress(target);
              if (!address) return;
              setMenuOpen(false);
              request({ op: "navigate", url: address, ...(isPrivate || privateMode ? { privateMode: true } : {}) });
            }}
            onRemoveBookmark={(target) => libOp({ op: "removeBookmark", url: target })}
            onClose={closeMenu}
            onRetry={() => library({ op: "library" }, () => setLibError(true))}
            error={libError}
          />
        </LiveMenu>
      )}
      {warning && (
        <p role="alert" className={styles.warning}>
          <span>{warning}</span>
          {retry && (
            <Button variant="outline" type="button" onClick={() => request(retry.command)}>
              {retry.label}
            </Button>
          )}
        </p>
      )}
      {notice && (
        <p role="status" className={styles.notice}>
          {notice}
        </p>
      )}
      {page?.loginHint && !isPrivate && !privateMode && !cookieDialogOpen &&
        loginDismissed !== page.loginHint.origin && active && (
        <p role="status" className={styles.notice}>
          <span>
            检测到 {page.loginHint.site} 的登录页，Everon 中还没有该网站的 Cookie。可从其他浏览器导入后重试。
          </span>
          <Button variant="outline"
            type="button"
            onClick={() => {
              setCookieDialogSiteOnly(true);
              setCookieDialogOpen(true);
            }}
          >
            导入当前网站…
          </Button>
          <Button variant="outline"
            type="button"
            onClick={() => setLoginDismissed(page.loginHint!.origin)}
          >
            忽略
          </Button>
        </p>
      )}
      {cookieKept && (
        <p role="status" className={styles.notice}>
          <span>
            已保留本地更改 · {cookieKept.sites.join("、")}
          </span>
          <Button variant="outline"
            type="button"
            disabled={cookieBusy === "refreshing"}
            onClick={() => void refreshCookies(cookieKept.id)}
          >
            覆盖以上网站
          </Button>
        </p>
      )}
      {cookieDialogOpen && !isPrivate && (
        <CookieImportDialog
          bridge={bridge}
          pageId={pageId}
          pageHost={pageHost}
          onClose={() => {
            setCookieDialogOpen(false);
            setCookieDialogSiteOnly(false);
          }}
          onImported={(result, status) => {
            if (status !== undefined) setCookieImport(status);
            setNotice(cookieImportFeedback(result));
            setCookieKept(null);
            if (cookieDialogSiteOnly && page?.loginHint && result.domains.includes(page.loginHint.site)) {
              setLoginDismissed(page.loginHint.origin);
            }
          }}
          onReload={() => {
            setCookieDialogOpen(false);
            setCookieDialogSiteOnly(false);
            request({ op: "reload" });
          }}
        />
      )}
      {page?.picking && (
        <p className={styles.hint} role="status">
          点击网页中的文字，按 Esc 取消。
        </p>
      )}
      {page?.feedbackPicking && (
        <p className={styles.hint} role="status">
          点击网页中要修改的元素，按 Esc 取消。
        </p>
      )}
      {reviewVisible && reviewFeedback && (
        <BrowserReview
          key={reviewFeedback.id}
          pageId={pageId}
          feedback={reviewFeedback}
          onReview={onReview}
          reviewImages={reviewImages}
          onClose={() => {
            setReviewOpen(false);
            void bridge
              .browser({ op: "cancelFeedback", pageId })
              .catch(() => undefined);
          }}
        />
      )}
      {showDebug && (
        <div className={styles.debugHost}>
          <BrowserDebug
            bridge={bridge}
            pageId={pageId}
            onClose={() => {
              setDebugOpen(false);
            }}
          />
        </div>
      )}
      <div ref={viewport} data-browser-viewport="" className={styles.viewport}>
        <img
          ref={coverRef}
          className={styles.coverFrame}
          aria-hidden="true"
          alt=""
          draggable={false}
        />
        {preview ? (
          <div className={styles.preview} role="group" aria-label="确认引用">
            <strong>引用网页文字</strong>
            <bdi>{host}</bdi>
            <blockquote>{preview.text}</blockquote>
            <p>请确认内容中没有敏感信息。引用只会加入聊天草稿。</p>
            <div>
              <Button variant="outline" type="button" onClick={() => setPreview(undefined)}>
                取消
              </Button>
              <Button
                type="button"
                disabled={!onQuote}
                onClick={() => {
                  setPreview(undefined);
                  onQuote?.(preview.text);
                }}
              >
                引用到聊天
              </Button>
            </div>
          </div>
        ) : page?.error ? (
          <div className={styles.message} role="alert">
            <CircleAlert aria-hidden />
            <strong>无法打开网页</strong>
            <p>{page.error}</p>
            <p>可在设置中的浏览器页面检查代理。</p>
            <div className={styles.errorActions}>
              {!isPrivate && (
                <Button variant="outline" type="button" onClick={() => request({ op: "reload" })}>
                  重试
                </Button>
              )}
              {libraryData?.proxy.mode !== "direct" && (
                <Button variant="outline"
                  type="button"
                  loading={switching}
                  title="对所有浏览页切换为直连，并只重新加载当前页"
                  onClick={() => {
                    setSwitching(true);
                    configure({ mode: "direct", server: "" });
                  }}
                >
                  {switching ? "切换中…" : "切换到直连并重试"}
                </Button>
              )}
            </div>
            {page.errorCode && libraryData?.proxy.mode !== "direct" && (
              <small className={styles.scopeNote}>
                将把全部浏览页的代理改为直连，仅当前页会重新加载。
              </small>
            )}
            {!libraryData && (
              <Button variant="outline"
                type="button"
                onClick={() => library({ op: "library" }, () => setWarning("无法读取浏览器设置，请重试。"))}
              >
                检查代理设置
              </Button>
            )}
          </div>
        ) : (
          !url && (
            <div className={styles.message}>
              {isPrivate ? <Shield aria-hidden /> : <Globe aria-hidden />}
              <strong>{isPrivate ? "无痕浏览" : "打开网页"}</strong>
              <p>
                {isPrivate
                  ? "输入网址或关键词开始无痕浏览，此页不记录历史、收藏与下载。"
                  : "输入网址或关键词，按回车访问或搜索。"}
              </p>
              {libraryData && (
                <div className={styles.quick}>
                  {libraryData.bookmarks.slice(0, 6).map((b) => (
                    <Button variant="secondary"
                      key={b.url}
                      type="button"
                      onClick={() => {
                        const address = browserAddress(b.url);
                        if (address) navigate(address);
                      }}
                      title={b.url}
                    >
                      <bdi>{b.title.trim() || b.url}</bdi>
                    </Button>
                  ))}
                </div>
              )}
              {!isPrivate && workspaceProjectId && (
                <div className={styles.devServices}>
                  <DevServices
                    bridge={bridge}
                    projectId={workspaceProjectId}
                    onOpen={navigate}
                  />
                </div>
              )}
            </div>
          )
        )}
      </div>
    </section>
  );
}

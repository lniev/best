/// 匹配排序与菜单结构参考 Orca（MIT，desktop/third-party/orca-LICENSE.txt）
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  Bug,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Copy,
  Cookie,
  Download,
  ExternalLink,
  MessageSquarePlus,
  Minus,
  MousePointerSquareDashed,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  Settings2,
  Shield,
  SquareTerminal,
  Star,
  X,
  ZoomIn,
  type LucideIcon,
} from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import styles from "./sidebar-browser.module.css";

export type Library = NonNullable<import("@best/desktop-sdk").SidebarBrowserState["library"]>;
export type Entry = Library["history"][number];
export type Download = Library["downloads"][number];
export type Proxy = Library["proxy"];
export type MenuPanel = "main" | "history" | "bookmarks" | "downloads" | "browsers";
export type CookieImportStatus = NonNullable<
  import("@best/desktop-sdk").SidebarBrowserState["cookieImport"]
>;

function hostOf(url: string) {
  try {
    return new URL(url).host.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

// Orca 式分层：host 前缀 > 子串 > 标题 > URL 尾部，同级按最近访问。
export function matchLibrary(list: Entry[], raw: string, limit = 6): Entry[] {
  const q = raw.trim().toLowerCase();
  if (!q) return [];
  const ranked: { e: Entry; tier: number }[] = [];
  for (const e of list) {
    const url = e.url.toLowerCase();
    const host = hostOf(e.url);
    const tier =
      host.startsWith(q) || url.startsWith(q) ? 0
        : host.includes(q) ? 1
          : e.title.toLowerCase().includes(q) ? 2
            : url.includes(q) ? 3 : -1;
    if (tier >= 0) ranked.push({ e, tier });
  }
  return ranked
    .sort((a, b) => {
      const at = (x: Entry) => Math.min(Math.max(x.at, 0), 9e15);
      return a.tier - b.tier || at(b.e) - at(a.e) || a.e.url.localeCompare(b.e.url);
    })
    .slice(0, limit)
    .map((r) => r.e);
}

export function formatSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

const modKey = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
const shortcut = (key: string, shift = false) =>
  `${modKey}${shift ? (modKey === "⌘" ? "⇧" : "Shift+") : ""}${key}`;
const zoomText = (factor: number) => {
  const value = Number.isFinite(factor) ? factor : 1;
  return `${Math.round(Math.max(0.25, Math.min(5, value)) * 100)}%`;
};
const ago = (at: number) => new Date(at).toLocaleString("zh-CN");

type Props = {
  library?: Library;
  initialPanel?: MenuPanel;
  privateMode?: boolean;
  zoom: number;
  canZoom: boolean;
  canFind: boolean;
  canReload: boolean;
  canDevTools: boolean;
  committedUrl: string;
  showPick?: boolean;
  canPick: boolean;
  picking?: boolean;
  onPick?(): void;
  onReview?(): void;
  returnToChat?: boolean;
  reviewActive?: boolean;
  reviewDisabled?: boolean;
  onNewPrivate?(): void;
  onFind(): void;
  onZoom(direction: "in" | "out" | "reset"): void;
  onHardReload(): void;
  onDevTools(): void;
  onOpenExternal(): void;
  browserPicker?: ReactNode;
  onCopyUrl?(clipboard?: Clipboard): void;
  onShare?(): void;
  sharing?: boolean;
  onDebug?(): void;
  debugging?: boolean;
  onClosePage?(): void;
  canClosePage?: boolean;
  onExtensions?(): void;
  onSettings?(): void;
  onCommand(op: "library" | "clearHistory"): void;
  cookieImport?: CookieImportStatus | null;
  cookieBusy?: boolean;
  onImportCookies?(): void;
  onRefreshCookies?(): void;
  onDownload(d: Download, action: "cancel" | "show" | "remove"): void;
  onOpen(url: string): void;
  onRemoveBookmark(url: string): void;
  onClose(): void;
  onRetry(): void;
  error: boolean;
};

export function BrowserMenu(props: Props) {
  const {
    library, initialPanel = "main", privateMode = false, zoom, canZoom, canFind, canReload,
    canDevTools, committedUrl, showPick, canPick, picking, onPick, onReview, reviewActive,
    reviewDisabled, onNewPrivate, onFind, onZoom, onHardReload, onDevTools, onOpenExternal,
    onExtensions, onSettings, onCommand, onDownload, onOpen, onRemoveBookmark, onClose,
    onRetry, error, browserPicker, onCopyUrl, onShare, sharing, onDebug, debugging,
    onClosePage, canClosePage, cookieImport, cookieBusy, onImportCookies, onRefreshCookies, returnToChat,
  } = props;
  const [selected, setPanel] = useState<MenuPanel>(initialPanel);
  const canChooseBrowser = !privateMode && !!committedUrl && !!browserPicker;
  const panel = privateMode || (selected === "browsers" && !canChooseBrowser) ? "main" : selected;
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<MenuPanel>("main");
  const polling = library?.downloads.some((d) => d.status === "progress") ?? false;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-more-trigger][aria-expanded="true"]')) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [onClose]);

  // 仅菜单打开且存在进行中下载时轮询。
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => onCommand("library"), 1000);
    return () => clearInterval(timer);
  }, [polling, onCommand]);

  useEffect(() => {
    const back = panel === "main"
      ? ref.current?.querySelector<HTMLElement>(`[data-submenu="${previous.current}"]`)
      : undefined;
    (back ?? ref.current?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
    previous.current = panel;
  }, [panel]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (panel !== "main" && event.key === "ArrowLeft") {
      event.preventDefault();
      setPanel("main");
      return;
    }
    const buttons = Array.from(
      ref.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [],
    );
    if (!buttons.length) return;
    const active = ref.current?.ownerDocument.activeElement as HTMLElement | null;
    if (event.key === "ArrowRight" && panel === "main" && active?.dataset.submenu) {
      event.preventDefault();
      active.click();
      return;
    }
    const index = active ? buttons.indexOf(active) : -1;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons[(index + 1) % buttons.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  const run = (action?: () => void) => () => {
    onClose();
    action?.();
  };
  const zoomPct = zoomText(zoom);
  const canZoomIn = canZoom && zoom < 5 - 0.001;
  const canZoomOut = canZoom && zoom > 0.25 + 0.001;
  const hasPageTools = (!privateMode && (onNewPrivate || onReview || onShare)) || (showPick && onPick);
  const title = panel === "browsers" ? "选择浏览器打开"
    : panel === "history" ? "历史记录" : panel === "bookmarks" ? "收藏夹" : "下载";

  return (
    <div
      ref={ref}
      className={styles.popover}
      role="menu"
      aria-label="浏览器菜单"
      tabIndex={-1}
      data-browser-menu=""
      data-density="compact"
      onKeyDown={onKeyDown}
    >
      {panel === "main" ? (
        <>
          {!privateMode && onImportCookies && (
            <>
              <MenuItem
                icon={Cookie}
                label="导入浏览器 Cookie…"
                disabled={!!cookieBusy}
                onClick={run(onImportCookies)}
              />
              {cookieImport && onRefreshCookies && (
                <MenuItem
                  icon={RefreshCw}
                  label={`从 ${cookieImport.source.label}（${cookieImport.source.profileName}）刷新`}
                  disabled={!!cookieBusy}
                  onClick={run(onRefreshCookies)}
                />
              )}
              <div className={styles.menuSep} role="separator" />
            </>
          )}
          {onCopyUrl && (
            <MenuItem
              icon={Copy}
              label="复制网址"
              disabled={!committedUrl}
              onClick={() => {
                // A native menu has its own focused document and user gesture.
                const doc = ref.current?.ownerDocument;
                onCopyUrl(doc?.hasFocus() ? doc.defaultView?.navigator.clipboard : undefined);
                onClose();
              }}
            />
          )}
          {canChooseBrowser ? (
            <MenuItem
              icon={ExternalLink}
              label="选择浏览器打开"
              submenu="browsers"
              onClick={() => setPanel("browsers")}
            />
          ) : (
            <MenuItem
              icon={ExternalLink}
              label="在默认浏览器中打开"
              disabled={!committedUrl}
              onClick={run(onOpenExternal)}
            />
          )}
          <div className={styles.menuSep} role="separator" />
          {hasPageTools && (
            <>
              {!privateMode && onNewPrivate && (
                <MenuItem icon={Shield} label="新建无痕页" onClick={run(onNewPrivate)} />
              )}
              {!privateMode && onShare && (
                <MenuItem
                  icon={sharing ? CloudOff : Cloud}
                  label={returnToChat ? "移回主窗口后设置共享" : sharing ? "停止共享内置浏览器" : "向 Everon Cloud 共享工作区网页"}
                  disabled={!sharing && !committedUrl}
                  onClick={run(onShare)}
                />
              )}
              {showPick && onPick && (
                <MenuItem
                  icon={MousePointerSquareDashed}
                  label={returnToChat ? "移回主窗口后选择网页元素" : picking ? "取消选取网页元素" : "选择网页元素"}
                  disabled={!canPick && !picking}
                  onClick={run(onPick)}
                />
              )}
              {!privateMode && onReview && (
                <MenuItem
                  icon={MessageSquarePlus}
                  label={returnToChat ? "移回主窗口后提出修改要求" : reviewActive ? "取消选取修改元素" : "提出修改要求"}
                  disabled={reviewDisabled && !reviewActive}
                  onClick={run(onReview)}
                />
              )}
              <div className={styles.menuSep} role="separator" />
            </>
          )}
          <MenuItem
            icon={Search}
            label="在页面中查找"
            hint={shortcut("F")}
            disabled={!canFind}
            onClick={run(onFind)}
          />
          <div className={styles.zoomRow}>
            <ZoomIn className={styles.menuIcon} size={15} aria-hidden />
            <span className={styles.menuLabel}>缩放</span>
            <div className={styles.zoomControls} role="group" aria-label="页面缩放">
              <IconButton
                type="button"
                className={styles.zoomButton}
                aria-label="缩小网页"
                title="缩小"
                disabled={!canZoomOut}
                onClick={() => onZoom("out")}
              >
                <Minus size={13} aria-hidden />
              </IconButton>
              <Button variant="ghost"
                type="button"
                className={styles.zoomPercent}
                aria-label={`当前缩放 ${zoomPct}，点击重置为 100%`}
                title="重置为 100%"
                disabled={!canZoom}
                onClick={() => onZoom("reset")}
              >
                {zoomPct}
              </Button>
              <IconButton
                type="button"
                className={styles.zoomButton}
                aria-label="放大网页"
                title="放大"
                disabled={!canZoomIn}
                onClick={() => onZoom("in")}
              >
                <Plus size={13} aria-hidden />
              </IconButton>
              <IconButton
                type="button"
                className={styles.zoomButton}
                aria-label="重置缩放"
                title="重置缩放"
                disabled={!canZoom}
                onClick={() => onZoom("reset")}
              >
                <RotateCcw size={13} aria-hidden />
              </IconButton>
            </div>
          </div>
          <div className={styles.menuSep} role="separator" />
          <MenuItem
            icon={RotateCw}
            label="硬刷新"
            hint={shortcut("R", true)}
            disabled={!canReload}
            onClick={run(onHardReload)}
          />
          {!privateMode && onDebug && (
            <MenuItem
              icon={Bug}
              label={debugging ? "关闭调试面板" : "调试面板"}
              disabled={!committedUrl}
              onClick={run(onDebug)}
            />
          )}
          <MenuItem
            icon={SquareTerminal}
            label="打开浏览器开发工具"
            disabled={!canDevTools}
            onClick={run(onDevTools)}
          />
          {!privateMode && onExtensions && (
            <>
              <div className={styles.menuSep} role="separator" />
              <MenuItem
                icon={Puzzle}
                label="扩展程序"
                chevron
                onClick={run(onExtensions)}
              />
            </>
          )}
          {!privateMode && (
            <>
              <div className={styles.menuSep} role="separator" />
              <MenuItem
                icon={Star}
                label="收藏夹"
                submenu="bookmarks"
                onClick={() => setPanel("bookmarks")}
              />
              <MenuItem
                icon={Download}
                label="下载"
                submenu="downloads"
                onClick={() => setPanel("downloads")}
              />
              <MenuItem
                icon={Clock}
                label="历史记录"
                hint={shortcut("H")}
                submenu="history"
                onClick={() => setPanel("history")}
              />
            </>
          )}
          {onSettings && (
            <>
              <div className={styles.menuSep} role="separator" />
              <MenuItem
                icon={Settings2}
                label="浏览器设置…"
                chevron
                onClick={run(onSettings)}
              />
            </>
          )}
          {onClosePage && (
            <MenuItem
              icon={X}
              label="关闭当前页"
              disabled={!canClosePage}
              onClick={run(onClosePage)}
            />
          )}
        </>
      ) : (
        <>
          <div className={styles.menuSubHead}>
            <IconButton
              type="button"
              className={styles.menuBack}
              aria-label="返回浏览器菜单"
              title="返回"
              onClick={() => setPanel("main")}
            >
              <ChevronLeft size={15} aria-hidden />
            </IconButton>
            <strong>{title}</strong>
            {panel === "history" && (
              <Button variant="ghost"
                type="button"
                className={styles.menuTextButton}
                disabled={!library?.history.length}
                onClick={() => onCommand("clearHistory")}
              >
                清空
              </Button>
            )}
          </div>
          <div className={styles.menuSep} role="separator" />
          {panel === "browsers" ? browserPicker : error ? (
            <p role="alert" className={styles.menuError}>
              无法读取浏览器数据。
              <Button variant="ghost" type="button" onClick={onRetry}>重试</Button>
            </p>
          ) : !library ? (
            <p className={styles.menuEmpty}>正在读取浏览数据…</p>
          ) : panel === "history" ? (
            <EntryList list={library.history} empty="暂无历史记录" onOpen={onOpen} />
          ) : panel === "bookmarks" ? (
            <EntryList
              list={library.bookmarks}
              empty="暂无收藏"
              onOpen={onOpen}
              action={(e) => (
                <IconButton
                  type="button"
                  title="删除收藏"
                  aria-label="删除收藏"
                  onClick={() => onRemoveBookmark(e.url)}
                >
                  <X size={13} aria-hidden />
                </IconButton>
              )}
            />
          ) : library.downloads.length ? (
            <ul className={styles.menuList}>
              {library.downloads.map((d) => (
                <li key={d.id} className={styles.menuRow}>
                  <div className={styles.menuRowText}>
                    <bdi title={d.name}>{d.name || "未命名文件"}</bdi>
                    <small>
                      {d.status === "progress"
                        ? `下载中 ${formatSize(d.received)}${d.total ? ` / ${formatSize(d.total)}` : ""}`
                        : d.status === "completed" ? `已完成 · ${formatSize(d.total || d.received)}`
                          : d.status === "cancelled" ? "已取消" : "下载失败"}
                    </small>
                  </div>
                  <div className={styles.menuRowActions}>
                    {d.status === "progress" ? (
                      <Button variant="ghost" type="button" onClick={() => onDownload(d, "cancel")}>取消</Button>
                    ) : d.status === "completed" ? (
                      <Button variant="ghost" type="button" onClick={() => onDownload(d, "show")}>定位</Button>
                    ) : null}
                    <Button variant="ghost" type="button" onClick={() => onDownload(d, "remove")}>移除</Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.menuEmpty}>暂无下载</p>
          )}
        </>
      )}
    </div>
  );
}

function MenuItem({
  icon: Icon,
  label,
  hint,
  chevron,
  submenu,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  chevron?: boolean;
  submenu?: Exclude<MenuPanel, "main">;
  disabled?: boolean;
  onClick(): void;
}) {
  return (
    <Button variant="ghost"
      type="button"
      role="menuitem"
      data-submenu={submenu}
      aria-haspopup={submenu ? "menu" : undefined}
      className={styles.menuItem}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon className={styles.menuIcon} size={15} aria-hidden />
      <span className={styles.menuLabel}>{label}</span>
      {hint && <span className={styles.menuKey}>{hint}</span>}
      {(chevron || submenu) && <ChevronRight className={styles.menuChevron} size={13} aria-hidden />}
    </Button>
  );
}

function EntryList({ list, empty, onOpen, action }: {
  list: Entry[]; empty: string; onOpen(url: string): void; action?(e: Entry): ReactNode;
}) {
  if (!list.length) return <p className={styles.menuEmpty}>{empty}</p>;
  return (
    <ul className={styles.menuList}>
      {list.map((e) => (
        <li key={e.url} className={styles.menuRow}>
          <Button variant="ghost" type="button" className={styles.menuRowText} onClick={() => onOpen(e.url)} title={e.url}>
            <bdi>{e.title.trim() || hostOf(e.url) || e.url}</bdi>
            <small><bdi dir="ltr">{hostOf(e.url) || e.url}</bdi> · {ago(e.at)}</small>
          </Button>
          {action && <div className={styles.menuRowActions}>{action(e)}</div>}
        </li>
      ))}
    </ul>
  );
}

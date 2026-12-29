/// 扩展菜单交互思路参考 Orca（MIT，desktop/third-party/orca-LICENSE.txt）
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  FolderOpen,
  Package,
  Puzzle,
  RefreshCw,
  Settings2,
  Store,
  Trash2,
  X,
} from "lucide-react";
import type { LocalAgentBridge, SidebarBrowserState } from "@best/desktop-sdk";
import styles from "./browser-extensions.module.css";
import { LiveMenu } from "./live-menu";

type Extension = NonNullable<SidebarBrowserState["extensions"]>[number];
type ManageAction = "enable" | "disable" | "remove" | "popup";

const STORE_URL = "https://chromewebstore.google.com/";
const STORE_DETAIL_PATTERN =
  /^\/detail\/(?:[^/?#]+\/)?[a-p]{32}$/;

/** 仅接受无认证信息的 Chrome 网上应用店详情页链接。 */
export function isStoreDetailUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    if (url.hostname !== "chromewebstore.google.com") return false;
    if (url.username || url.password || url.port) return false;
    return STORE_DETAIL_PATTERN.test(url.pathname);
  } catch {
    return false;
  }
}

const sourceLabel = (source: Extension["source"]) =>
  source === "store" ? "网上应用店" : "本机文件夹";

type BrowserState = Awaited<ReturnType<LocalAgentBridge["browser"]>>;

function errorText(state: BrowserState | undefined, fallback: string) {
  const fail = state as unknown as
    | { errorCode?: string; error?: string }
    | undefined;
  if (fail?.errorCode === "EXTENSION_ERROR" && fail.error) return fail.error;
  return fail?.error || fallback;
}

function ExtensionRow({
  ext,
  busy,
  onManage,
}: {
  ext: Extension;
  busy: boolean;
  onManage: (action: ManageAction) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const timer = setTimeout(() => setConfirm(false), 4000);
    return () => clearTimeout(timer);
  }, [confirm]);
  const hasError = !!ext.error;
  return (
    <div className={styles.row} data-extension-id={ext.id}>
      <div className={styles.rowMain}>
        <span className={styles.rowName} title={ext.name}>
          {ext.name || "未命名扩展"}
          <span className={styles.badge}>{ext.version || "—"}</span>
          <span
            className={`${styles.badge} ${ext.enabled ? styles.badgeOn : styles.badgeOff}`}
          >
            {ext.enabled ? "已启用" : "已停用"}
          </span>
          {hasError && (
            <span className={`${styles.badge} ${styles.badgeErr}`}>异常</span>
          )}
        </span>
        <span className={styles.sub}>
          <span>来源：{sourceLabel(ext.source)}</span>
          {ext.popup && <span>含弹出窗口</span>}
        </span>
        {ext.permissions.length > 0 && (
          <span className={styles.perms}>
            {ext.permissions.map((perm) => (
              <span key={perm} className={styles.perm}>
                {perm}
              </span>
            ))}
          </span>
        )}
        {hasError && <span className={styles.err}>{ext.error}</span>}
      </div>
      <div className={styles.actions}>
        {ext.popup && (
          <button
            type="button"
            className={styles.btn}
            disabled={busy || !ext.enabled}
            title="打开弹出窗口"
            onClick={() => onManage("popup")}
          >
            弹出
          </button>
        )}
        <button
          type="button"
          className={styles.btn}
          disabled={busy}
          onClick={() => onManage(ext.enabled ? "disable" : "enable")}
        >
          {ext.enabled ? "停用" : "启用"}
        </button>
        {confirm ? (
          <span className={styles.confirm}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={busy}
              onClick={() => {
                setConfirm(false);
                onManage("remove");
              }}
            >
              确认移除
            </button>
            <button
              type="button"
              className={styles.btn}
              disabled={busy}
              onClick={() => setConfirm(false)}
            >
              取消
            </button>
          </span>
        ) : (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            disabled={busy}
            title="移除扩展"
            onClick={() => setConfirm(true)}
          >
            <Trash2 size={12} aria-hidden />
            移除
          </button>
        )}
      </div>
    </div>
  );
}

export function BrowserExtensions({
  bridge,
  pageId,
}: {
  bridge: LocalAgentBridge;
  pageId?: string;
}) {
  const [extensions, setExtensions] = useState<Extension[]>(
    [] as Extension[],
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  const read = useCallback(
    (state: BrowserState, fallback: string) => {
      if (state.errorCode === "EXTENSION_ERROR") {
        setMessage({ ok: false, text: errorText(state, fallback) });
        return false;
      }
      if (Array.isArray(state.extensions)) setExtensions(state.extensions);
      return true;
    },
    [],
  );

  const refresh = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const state = await bridge.browser({
          op: "extensions",
          ...(pageId ? { pageId } : {}),
        });
        if (state.errorCode === "EXTENSION_ERROR") {
          setMessage({
            ok: false,
            text: errorText(state, "无法读取扩展列表。"),
          });
        } else if (Array.isArray(state.extensions)) {
          setExtensions(state.extensions);
          if (!silent) setMessage(null);
        }
      } catch {
        if (!silent) setMessage({ ok: false, text: "无法读取扩展列表。" });
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [bridge, pageId],
  );

  useEffect(() => {
    const timer = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(timer);
  }, [refresh]);

  const run = async (
    command: Parameters<LocalAgentBridge["browser"]>[0],
    okText: string,
    failText: string,
  ) => {
    if (busy) return false;
    setBusy(true);
    setMessage(null);
    try {
      const state = await bridge.browser(command);
      if (!read(state, failText)) return false;
      setMessage({ ok: true, text: okText });
      return true;
    } catch {
      setMessage({ ok: false, text: failText });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const installStore = async () => {
    const value = query.trim();
    if (!value) return;
    const ok = await run(
      {
        op: "installExtension",
        storeUrl: value,
        ...(pageId ? { pageId } : {}),
      },
      "已从网上应用店安装扩展。",
      "安装扩展失败。",
    );
    if (ok) setQuery("");
  };

  const installFolder = () =>
    run(
      { op: "installExtension", ...(pageId ? { pageId } : {}) },
      "已从本机文件夹安装扩展。",
      "安装扩展失败。",
    );

  const manage = async (extensionId: string, action: ManageAction) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const state = await bridge.browser({
        op: "manageExtension",
        extensionId,
        action,
        ...(pageId ? { pageId } : {}),
      });
      if (action === "popup") {
        if (state.errorCode === "EXTENSION_ERROR")
          setMessage({
            ok: false,
            text: errorText(state, "无法打开扩展弹出窗口。"),
          });
        return;
      }
      if (Array.isArray(state.extensions)) setExtensions(state.extensions);
      if (state.errorCode === "EXTENSION_ERROR") {
        setMessage({ ok: false, text: errorText(state, "操作扩展失败。") });
        void refresh(true);
      }
    } catch {
      setMessage({ ok: false, text: "操作扩展失败。" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.wrap} data-browser-extensions="">
      <div className={styles.section}>
        <div className={styles.sectionTitle}>已安装的扩展</div>
        {loading ? (
          <div className={styles.empty}>正在读取扩展…</div>
        ) : extensions.length === 0 ? (
          <div className={styles.empty}>尚未安装任何扩展。</div>
        ) : (
          extensions.map((ext) => (
            <ExtensionRow
              key={ext.id}
              ext={ext}
              busy={busy}
              onManage={(action) => void manage(ext.id, action)}
            />
          ))
        )}
      </div>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>安装扩展</div>
        <div className={styles.installForm}>
          <div className={styles.inputRow}>
            <input
              className={styles.input}
              type="text"
              aria-label="商店链接或扩展 ID"
              placeholder="粘贴网上应用店链接或扩展 ID"
              value={query}
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void installStore();
                }
              }}
            />
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={busy || !query.trim()}
              onClick={() => void installStore()}
            >
              安装
            </button>
          </div>
          <div className={styles.inputRow}>
            <button
              type="button"
              className={styles.btn}
              disabled={busy}
              title="由系统选择已解压的扩展目录"
              onClick={() => void installFolder()}
            >
              <FolderOpen size={12} aria-hidden />
              从本机文件夹安装
            </button>
            <button
              type="button"
              className={styles.btn}
              disabled={loading}
              title="刷新扩展列表"
              onClick={() => void refresh()}
            >
              <RefreshCw size={12} aria-hidden />
              刷新
            </button>
          </div>
        </div>
      </div>
      {message && (
        <p
          className={`${styles.feedback} ${message.ok ? styles.feedbackOk : ""}`}
          role={message.ok ? "status" : "alert"}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}

export function ExtensionButton({
  bridge,
  pageId,
  currentUrl,
  onNavigate,
  open: controlledOpen,
  onOpenChange,
}: {
  bridge: LocalAgentBridge;
  pageId: string;
  currentUrl: string;
  onNavigate: (url: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const [manage, setManage] = useState(false);
  const [extensions, setExtensions] = useState<Extension[]>(
    [] as Extension[],
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const state = await bridge.browser({ op: "extensions", pageId });
      if (state.errorCode === "EXTENSION_ERROR") {
        setError(errorText(state, "无法读取扩展列表。"));
      } else if (Array.isArray(state.extensions)) {
        setExtensions(state.extensions);
      }
    } catch {
      setError("无法读取扩展列表。");
    } finally {
      setLoading(false);
    }
  }, [bridge, pageId]);

  const close = useCallback(() => {
    setOpen(false);
    setManage(false);
  }, [setOpen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [open, load]);

  const backToList = () => {
    setManage(false);
    setError("");
    void load();
  };

  const canInstallCurrent = isStoreDetailUrl(currentUrl);
  const installedIds = (list: Extension[]) => list.map((ext) => ext.id).join("|");

  const installCurrent = async () => {
    if (busy || !canInstallCurrent) return;
    setBusy(true);
    setError("");
    const before = installedIds(extensions);
    try {
      const state = await bridge.browser({
        op: "installExtension",
        pageId,
        storeUrl: currentUrl,
      });
      const failure = state as unknown as { ok?: boolean; canceled?: boolean };
      if (state.errorCode === "EXTENSION_ERROR" || failure.ok === false) {
        setError(errorText(state, "安装扩展失败。"));
        return;
      }
      await load();
      // 主进程取消确认时同样返回状态快照，列表未新增扩展则不算安装成功。
      const after = Array.isArray(state.extensions) ? state.extensions : [];
      if (failure.canceled || installedIds(after) === before) {
        setError("已取消安装或未安装扩展。");
      }
    } catch {
      setError("安装扩展失败。");
    } finally {
      setBusy(false);
    }
  };

  const openPopup = async (extensionId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const state = await bridge.browser({
        op: "manageExtension",
        extensionId,
        action: "popup",
        pageId,
      });
      if (state.errorCode === "EXTENSION_ERROR") {
        setError(errorText(state, "无法打开扩展弹出窗口。"));
      } else {
        close();
      }
    } catch {
      setError("无法打开扩展弹出窗口。");
    } finally {
      setBusy(false);
    }
  };

  const enabled = extensions.filter((ext) => ext.enabled);

  return (
    <>
      <button
        type="button"
        aria-label="扩展"
        title="扩展"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
      >
        <Puzzle aria-hidden />
      </button>
      {open && (
        <LiveMenu kind="extensions" pageId={pageId} onClose={close}>
        <div
          ref={ref}
          className={styles.popover}
          role="dialog"
          aria-label="扩展"
          aria-modal="true"
          tabIndex={-1}
          data-extensions-menu=""
        >
          <div className={styles.head}>
            <strong>{manage ? "管理扩展" : "扩展"}</strong>
            <div style={{ display: "flex", gap: 4 }}>
              {manage ? (
                <button
                  type="button"
                  aria-label="返回扩展菜单"
                  title="返回扩展菜单"
                  onClick={backToList}
                >
                  <ChevronLeft size={14} aria-hidden />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="管理扩展"
                  title="管理扩展"
                  onClick={() => setManage(true)}
                >
                  <Settings2 size={14} aria-hidden />
                </button>
              )}
              <button
                type="button"
                aria-label="关闭扩展菜单"
                title="关闭"
                onClick={close}
              >
                <X size={14} aria-hidden />
              </button>
            </div>
          </div>
          <div className={styles.body}>
            {manage ? (
              <BrowserExtensions bridge={bridge} pageId={pageId} />
            ) : (
              <>
                {loading ? (
                  <div className={styles.empty}>正在读取扩展…</div>
                ) : error ? (
                  <div className={styles.feedback} role="alert">
                    {error}
                    <button
                      type="button"
                      className={styles.btn}
                      style={{ marginLeft: 8 }}
                      onClick={() => void load()}
                    >
                      <RefreshCw size={12} aria-hidden />
                      重试
                    </button>
                  </div>
                ) : enabled.length === 0 ? (
                  <div className={styles.empty}>没有已启用的扩展。</div>
                ) : (
                  enabled.map((ext) => (
                    <button
                      key={ext.id}
                      type="button"
                      className={styles.menuItem}
                      disabled={busy || !ext.popup}
                      title={
                        ext.popup ? "打开扩展弹出窗口" : "该扩展没有弹出窗口"
                      }
                      onClick={() => void openPopup(ext.id)}
                    >
                      <Package size={14} aria-hidden />
                      <span>{ext.name || "未命名扩展"}</span>
                    </button>
                  ))
                )}
                {canInstallCurrent && (
                  <>
                    <div className={styles.divider} />
                    <button
                      type="button"
                      className={styles.menuItem}
                      disabled={busy}
                      title="从当前网上应用店页面安装扩展"
                      onClick={() => void installCurrent()}
                    >
                      <Package size={14} aria-hidden />
                      {busy ? "正在安装…" : "安装当前扩展"}
                    </button>
                  </>
                )}
                <div className={styles.divider} />
                <button
                  type="button"
                  className={styles.menuItem}
                  onClick={() => setManage(true)}
                >
                  <Settings2 size={14} aria-hidden />
                  管理扩展
                </button>
                <button
                  type="button"
                  className={styles.menuItem}
                  onClick={() => {
                    close();
                    onNavigate(STORE_URL);
                  }}
                >
                  <Store size={14} aria-hidden />
                  访问网上应用店
                </button>
              </>
            )}
          </div>
        </div>
        </LiveMenu>
      )}
    </>
  );
}

// 调试面板与本地服务面板。结构参考 Orca desktop 浏览器调试/服务列表面板，
// 许可见 desktop/third-party/orca-LICENSE.txt（MIT）。
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Check,
  AlertTriangle,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  Server,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type {
  LocalAgentBridge,
  SidebarBrowserState,
} from "@best/desktop-sdk";
import styles from "./browser-debug.module.css";

type Diagnostics = NonNullable<SidebarBrowserState["diagnostics"]>;
type Logs = Diagnostics["logs"];
type Requests = Diagnostics["requests"];
type Services = NonNullable<SidebarBrowserState["services"]>;

const POLL_MS = 1000;
const SERVICES_POLL_MS = 8000;
const MIN_HEIGHT = 140;

function formatTime(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return "-";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function statusTone(status: number): "error" | "warn" | "ok" | "muted" {
  if (status >= 500 || status <= 0) return "error";
  if (status >= 400) return "warn";
  if (status >= 300) return "muted";
  return "ok";
}

export function BrowserDebug({
  bridge,
  pageId,
  onClose,
}: {
  bridge: LocalAgentBridge;
  pageId: string;
  onClose: () => void;
}) {
  const [logs, setLogs] = useState<Logs>([]);
  const [requests, setRequests] = useState<Requests>([]);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<"console" | "network">("console");
  const [query, setQuery] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const copyTimer = useRef<number | undefined>(undefined);

  // 仅在挂载时按 ~1000ms 无重叠轮询 diagnostics；清空 clearDiagnostics。
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let busy = false;
    const tick = async () => {
      if (disposed || busy) return;
      busy = true;
      try {
        const state = await bridge.browser({ op: "diagnostics", pageId });
        if (disposed) return;
        setLogs(state.diagnostics?.logs ?? []);
        setRequests(state.diagnostics?.requests ?? []);
        setFailed(false);
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        busy = false;
        if (!disposed) timer = window.setTimeout(tick, POLL_MS);
      }
    };
    void tick();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [bridge, pageId]);

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const clear = useCallback(async () => {
    try {
      await bridge.browser({ op: "clearDiagnostics", pageId });
      setLogs([]);
      setRequests([]);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [bridge, pageId]);

  const copy = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(key);
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(null), 1500);
  }, []);

  const q = query.trim().toLowerCase();
  const visibleLogs = useMemo(() => {
    const rows = onlyErrors
      ? logs.filter((l) => l.level === "error" || l.level === "warn")
      : logs;
    if (!q) return rows;
    return rows.filter((l) =>
      [l.text, l.source, l.level, formatTime(l.at)]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [logs, onlyErrors, q]);
  const visibleRequests = useMemo(() => {
    const rows = onlyErrors
      ? requests.filter((r) => r.status >= 400 || r.status <= 0 || !!r.error)
      : requests;
    if (!q) return rows;
    return rows.filter((r) =>
      [r.method, r.url, String(r.status), r.type, r.error ?? "", formatTime(r.at)]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [requests, onlyErrors, q]);

  const count = tab === "console" ? visibleLogs.length : visibleRequests.length;
  const total = tab === "console" ? logs.length : requests.length;

  // 垂直拖动顶部手柄调整面板高度（向上拖动增高）。
  const onResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const startY = event.clientY;
      const rect = listRef.current?.parentElement?.getBoundingClientRect();
      const startH = height ?? rect?.height ?? 260;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDragging(true);
      const onMove = (e: PointerEvent) => {
        const next = startH + (startY - e.clientY);
        const max = Math.max(MIN_HEIGHT, Math.floor(window.innerHeight * 0.75));
        setHeight(Math.min(max, Math.max(MIN_HEIGHT, Math.round(next))));
      };
      const onUp = () => {
        setDragging(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [height],
  );

  const onResizeKey = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const base = e.currentTarget.parentElement?.getBoundingClientRect().height ?? 260;
      setHeight((prev) => {
        const cur = prev ?? base;
        return Math.max(MIN_HEIGHT, cur + (e.key === "ArrowUp" ? 40 : -40));
      });
    }
  }, []);

  return (
    <section
      className={`${styles.panel} ${dragging ? styles.dragging : ""}`}
      aria-label="页面调试"
      style={{ flex: "0 0 auto", height: height ?? "33%", minHeight: MIN_HEIGHT }}
    >
      <div
        className={styles.handle}
        role="separator"
        aria-orientation="horizontal"
        aria-label="拖动调整调试面板高度"
        tabIndex={0}
        onPointerDown={onResizeStart}
        onKeyDown={onResizeKey}
      >
        <span className={styles.grip} />
      </div>
      <div className={styles.toolbar}>
        <div className={styles.tabs} role="tablist" aria-label="调试类型">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "console"}
            className={`${styles.tab} ${tab === "console" ? styles.tabActive : ""}`}
            onClick={() => setTab("console")}
          >
            Console
            <span className={styles.tabCount}>{logs.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "network"}
            className={`${styles.tab} ${tab === "network" ? styles.tabActive : ""}`}
            onClick={() => setTab("network")}
          >
            Network
            <span className={styles.tabCount}>{requests.length}</span>
          </button>
        </div>
        <div className={styles.actions}>
          <label className={styles.search}>
            <Search size={13} aria-hidden />
            <input
              type="text"
              value={query}
              placeholder="检索…"
              aria-label="检索调试内容"
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <button
            type="button"
            className={`${styles.textBtn} ${onlyErrors ? styles.textBtnActive : ""}`}
            title="只看错误与警告"
            aria-label="只看错误"
            aria-pressed={onlyErrors}
            onClick={() => setOnlyErrors((v) => !v)}
          >
            <AlertTriangle size={13} aria-hidden />
            仅错误
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title="清空"
            aria-label="清空调试内容"
            onClick={() => void clear()}
          >
            <Trash2 size={14} aria-hidden />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            title="关闭"
            aria-label="关闭调试面板"
            onClick={onClose}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      </div>

      {failed && (
        <div className={styles.notice} role="alert">
          加载调试信息失败，正在重试…
        </div>
      )}

      <div className={styles.list} role="tabpanel" ref={listRef}>
        {count === 0 ? (
          <div className={styles.empty}>
            {total === 0
              ? tab === "console"
                ? "暂无控制台日志"
                : "暂无网络请求"
              : "没有匹配的结果"}
          </div>
        ) : tab === "console" ? (
          visibleLogs.map((log, i) => (
            <div
              key={`${log.at}-${i}`}
              className={`${styles.row} ${styles.rowLog} ${styles[`tone_${log.level}`] ?? ""}`}
            >
              <time className={styles.time}>{formatTime(log.at)}</time>
              <span className={styles.level}>{log.level}</span>
              <span className={styles.source} title={log.source}>
                {log.source}
              </span>
              <span className={styles.message}>{log.text}</span>
            </div>
          ))
        ) : (
          visibleRequests.map((req, i) => {
            const tone = statusTone(req.status);
            const key = `${req.at}-${i}`;
            return (
              <div key={key} className={`${styles.row} ${styles.rowNet} ${styles[`tone_${tone}`] ?? ""}`}>
                <div className={styles.line}>
                  <time className={styles.time}>{formatTime(req.at)}</time>
                  <span className={styles.method}>{req.method}</span>
                  <span
                    className={`${styles.status} ${styles[`status_${tone}`]}`}
                  >
                    {req.status > 0 ? req.status : "失败"}
                  </span>
                  <span className={styles.url} title={req.url}>
                    {req.url}
                  </span>
                </div>
                <div className={styles.line}>
                  {req.error && <span className={styles.reqError}>{req.error}</span>}
                  <span className={styles.meta}>
                    {req.type} · {formatMs(req.ms)}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className={styles.footer}>
        <span className={styles.footerCount}>
          {count} / {total}
        </span>
        <button
          type="button"
          className={styles.footerBtn}
          disabled={count === 0}
          onClick={() => {
            const text =
              tab === "console"
                ? visibleLogs
                    .map(
                      (l) =>
                        `[${formatTime(l.at)}] [${l.level}] ${l.source}: ${l.text}`,
                    )
                    .join("\n")
                : visibleRequests
                    .map(
                      (r) =>
                        `[${formatTime(r.at)}] ${r.method} ${r.url} ${r.status} ${formatMs(r.ms)} ${r.type}${r.error ? ` ${r.error}` : ""}`,
                    )
                    .join("\n");
            copy(tab, text);
          }}
        >
          {copied === tab ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          {copied === tab ? "已复制" : "复制当前内容"}
        </button>
      </div>
    </section>
  );
}

export function DevServices({
  bridge,
  projectId,
  onOpen,
}: {
  bridge: LocalAgentBridge;
  projectId: string;
  onOpen: (url: string) => void;
}) {
  const [services, setServices] = useState<Services>([]);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const requestSeq = useRef(0);
  const mountedId = useId();
  const activeProject = useRef(projectId);

  const load = useCallback(
    async (manual: boolean) => {
      if (!projectId) return;
      const seq = ++requestSeq.current;
      const pid = projectId;
      if (manual) setLoading(true);
      try {
        const state = await bridge.browser({ op: "services", projectId: pid });
        // 丢弃过期/跨项目响应，确保不残留其它项目数据。
        if (seq !== requestSeq.current || activeProject.current !== pid) return;
        setServices(state.services ?? []);
        setFailed(false);
      } catch {
        if (seq === requestSeq.current && activeProject.current === pid) {
          setFailed(true);
        }
      } finally {
        if (manual && seq === requestSeq.current) setLoading(false);
      }
    },
    [bridge, projectId],
  );

  // 项目变化时立即清空，避免旧项目服务或错误残留。
  useEffect(() => {
    activeProject.current = projectId;
    requestSeq.current += 1;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      setServices([]);
      setFailed(false);
      setLoading(false);
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let disposed = false;
    let timer: number | undefined;
    const tick = async () => {
      if (disposed) return;
      await load(false);
      if (!disposed) timer = window.setTimeout(tick, SERVICES_POLL_MS);
    };
    void tick();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [load, projectId, mountedId]);

  return (
    <section className={styles.services} aria-label="本地服务">
      <header className={styles.servicesHeader}>
        <span className={styles.servicesTitle}>
          <Server size={14} aria-hidden />
          本地服务
        </span>
        <button
          type="button"
          className={styles.iconBtn}
          title="刷新"
          aria-label="刷新本地服务"
          disabled={loading || !projectId}
          onClick={() => void load(true)}
        >
          <RefreshCw size={14} aria-hidden />
        </button>
      </header>
      {failed && (
        <div className={styles.notice} role="alert">
          加载本地服务失败
        </div>
      )}
      {services.length === 0 ? (
        <div className={styles.empty}>
          {!projectId
            ? "未选择项目"
            : failed
              ? "暂无法获取本地服务"
              : "未发现本地服务"}
        </div>
      ) : (
        <ul className={styles.serviceList}>
          {services.map((svc, i) => (
            <li key={`${svc.url}-${i}`} className={styles.serviceItem}>
              <span className={styles.serviceSource} title={svc.source}>
                {svc.source === "process" ? (
                  <Server size={12} aria-hidden />
                ) : (
                  <Terminal size={12} aria-hidden />
                )}
                {svc.source === "process" ? "进程" : "终端"}
              </span>
              <span className={styles.serviceUrl} title={svc.url}>
                {svc.url}
              </span>
              <button
                type="button"
                className={styles.openBtn}
                onClick={() => onOpen(svc.url)}
              >
                <ExternalLink size={13} aria-hidden />
                打开
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

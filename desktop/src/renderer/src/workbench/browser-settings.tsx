/// <reference types="vite/client" />
import { Check, CircleAlert, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  LocalAgentBridge,
  SidebarBrowserState,
} from "@best/desktop-sdk";
import styles from "./browser-settings.module.css";
import { BrowserExtensions } from "./browser-extensions";

type BrowserLibrary = NonNullable<SidebarBrowserState["library"]>;
type ProxyMode = BrowserLibrary["proxy"]["mode"];
type ProxyRule = NonNullable<BrowserLibrary["proxy"]["rules"]>[number];
type ProxyRuleMode = ProxyRule["mode"];
type RuleDraft = { host: string; mode: ProxyRuleMode; server: string };
const MAX_RULES = 64;
const ruleModes: { id: ProxyRuleMode; label: string }[] = [
  { id: "direct", label: "直连" },
  { id: "manual", label: "指定代理" },
];
type Pending = "save" | "history" | "site";
type Feedback = {
  area: "proxy" | "data";
  ok: boolean;
  text: string;
};

const proxyModes: { id: ProxyMode; label: string; hint: string }[] = [
  { id: "system", label: "系统代理", hint: "跟随操作系统当前的代理设置。" },
  { id: "direct", label: "直连", hint: "不使用代理，直接连接目标网站。" },
  {
    id: "manual",
    label: "自定义代理",
    hint: "通过指定的主机和端口转发内置网页请求。",
  },
];

function validProxyServer(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return false;
  const value = trimmed.replace(/^(?:https?|socks5):\/\//i, "");
  if (!value) return false;
  if (/[\s/?#@\\\p{Cc}\p{Cf}]/u.test(value)) return false;
  let host: string;
  let port: string;
  if (value.startsWith("[")) {
    const match = /^\[([0-9a-fA-F:.]+)\]:(\d{1,5})$/.exec(value);
    if (!match) return false;
    host = match[1];
    port = match[2];
    if (!host.includes(":") || !URL.canParse(`http://[${host}]:${port}/`))
      return false;
  } else {
    const parts = value.split(":");
    if (parts.length !== 2) return false;
    [host, port] = parts;
    if (!host || !/^\d{1,5}$/.test(port)) return false;
    if (/^\d+(?:\.\d+){3}$/.test(host)) {
      if (
        host
          .split(".")
          .some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)
      )
        return false;
    } else if (/^[\d.]+$/.test(host)) {
      return false;
    } else if (
      !/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
        host,
      )
    )
      return false;
  }
  const number = Number(port);
  return /^\d{1,5}$/.test(port) && number >= 1 && number <= 65535;
}

function Status({ value }: { value?: Feedback }) {
  if (!value) return null;
  const Icon = value.ok ? Check : CircleAlert;
  return (
    <p
      className={styles.feedback}
      role={value.ok ? "status" : "alert"}
      data-ok={value.ok}
    >
      <Icon size={15} aria-hidden />
      <span>{value.text}</span>
    </p>
  );
}

function normalizeRuleHost(raw: string) {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function validRuleHost(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 253 || /[\p{Cc}\p{Cf}\p{Cs}\s]/u.test(trimmed))
    return false;
  const host = normalizeRuleHost(raw);
  if (!host || host.length > 253) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return host
      .split(".")
      .every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
  }
  // 与主进程 desktop/src/main/browser/routing.ts 的 HOST_LABEL 规则保持一致。
  return host
    .split(".")
    .every((label) =>
      /^[A-Za-z0-9](?:[0-9A-Za-z-]{0,61}[A-Za-z0-9])?$/.test(label),
    );
}

function normalizeRules(rules: RuleDraft[]) {
  return rules.map((rule) => ({
    host: normalizeRuleHost(rule.host),
    mode: rule.mode,
    server: rule.mode === "manual" ? rule.server.trim() : "",
  }));
}

function rulesEqual(a: RuleDraft[], b: RuleDraft[]) {
  const left = normalizeRules(a);
  const right = normalizeRules(b);
  return (
    left.length === right.length &&
    left.every(
      (rule, index) =>
        rule.host === right[index].host &&
        rule.mode === right[index].mode &&
        rule.server === right[index].server,
    )
  );
}

export function BrowserSettings({ bridge }: { bridge: LocalAgentBridge }) {
  const [library, setLibrary] = useState<BrowserLibrary>();
  const [mode, setMode] = useState<ProxyMode>("system");
  const [server, setServer] = useState("");
  const [rules, setRules] = useState<RuleDraft[]>([]);
  const [savedRules, setSavedRules] = useState<RuleDraft[]>([]);
  const [newHost, setNewHost] = useState("");
  const [newMode, setNewMode] = useState<ProxyRuleMode>("direct");
  const [newServer, setNewServer] = useState("");
  const [ruleError, setRuleError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState<Pending>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [confirmSite, setConfirmSite] = useState(false);
  const [touched, setTouched] = useState(false);
  const mounted = useRef(true);
  const initialized = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void bridge
      .browser({ op: "library" })
      .then(
        (next) => {
          if (!active) return;
          if (!next.library) {
            setLoadError("无法读取浏览器设置，请重试。");
            return;
          }
          setLibrary(next.library);
          if (!initialized.current) {
            initialized.current = true;
              setMode(next.library.proxy.mode);
              setServer(next.library.proxy.server);
              const loadedRules = (next.library.proxy.rules ?? []).map(
                (rule) => ({
                  host: rule.host,
                  mode: rule.mode,
                  server: rule.server,
                }),
              );
              setRules(loadedRules);
              setSavedRules(loadedRules);
            }
        },
        () => {
          if (active) setLoadError("无法读取浏览器设置，请重试。");
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [bridge, reload]);

  async function refreshLibrary() {
    try {
      const next = await bridge.browser({ op: "library" });
      if (mounted.current && next.library) setLibrary(next.library);
    } catch {
      // Keep the last known library when a follow-up read fails.
    }
  }

  async function saveProxy() {
    if (pending) return;
    const value = server.trim();
    if (mode === "manual" && !validProxyServer(value)) {
      setTouched(true);
      setFeedback({
        area: "proxy",
        ok: false,
        text: "请输入有效的主机:端口（端口范围 1–65535）。",
      });
      return;
    }
    const seen = new Set<string>();
    for (const rule of rules) {
      const host = normalizeRuleHost(rule.host);
      if (!validRuleHost(host)) {
        setFeedback({
          area: "proxy",
          ok: false,
          text: `域名规则“${rule.host || "(空)"}”无效，请输入有效域名。`,
        });
        return;
      }
      if (seen.has(host)) {
        setFeedback({
          area: "proxy",
          ok: false,
          text: `域名规则“${host}”重复。`,
        });
        return;
      }
      seen.add(host);
      if (rule.mode === "manual" && !validProxyServer(rule.server)) {
        setFeedback({
          area: "proxy",
          ok: false,
          text: `域名“${host}”的代理地址无效，请输入主机:端口（端口范围 1–65535）。`,
        });
        return;
      }
    }
    const payloadRules: RuleDraft[] = rules.map((rule) => ({
      host: normalizeRuleHost(rule.host),
      mode: rule.mode,
      server: rule.mode === "manual" ? rule.server.trim() : "",
    }));
    setPending("save");
    setFeedback(undefined);
    try {
      const next = await bridge.browser({
        op: "configure",
        proxy: { mode, server: value, rules: payloadRules },
      });
      if (!mounted.current) return;
      if (next.library) {
        setLibrary(next.library);
        setMode(next.library.proxy.mode);
        setServer(next.library.proxy.server);
        const loadedRules = (next.library.proxy.rules ?? []).map((rule) => ({
          host: rule.host,
          mode: rule.mode,
          server: rule.server,
        }));
        setRules(loadedRules);
        setSavedRules(loadedRules);
      } else {
        setSavedRules(payloadRules.map((rule) => ({ ...rule })));
        setRules(payloadRules.map((rule) => ({ ...rule })));
        await refreshLibrary();
      }
      if (!mounted.current) return;
      setTouched(false);
      setFeedback({
        area: "proxy",
        ok: true,
        text: "代理设置已保存。仅影响内置网页，已打开的页面需要刷新后生效。",
      });
    } catch {
      if (mounted.current)
        setFeedback({ area: "proxy", ok: false, text: "保存失败，请重试。" });
    } finally {
      if (mounted.current) setPending(undefined);
    }
  }

  async function clearHistory() {
    if (pending) return;
    setPending("history");
    setFeedback(undefined);
    try {
      const next = await bridge.browser({ op: "clearHistory" });
      if (!mounted.current) return;
      if (next.library) setLibrary(next.library);
      else await refreshLibrary();
      if (!mounted.current) return;
      setFeedback({ area: "data", ok: true, text: "已清除浏览历史。" });
    } catch {
      if (mounted.current)
        setFeedback({ area: "data", ok: false, text: "清除失败，请重试。" });
    } finally {
      if (mounted.current) setPending(undefined);
    }
  }

  async function clearSiteData() {
    if (pending) return;
    setPending("site");
    setFeedback(undefined);
    try {
      const next = await bridge.browser({ op: "clearSiteData" });
      if (!mounted.current) return;
      if (next.library) setLibrary(next.library);
      else await refreshLibrary();
      if (!mounted.current) return;
      setConfirmSite(false);
      setFeedback({
        area: "data",
        ok: true,
        text: "已清除站点数据，网页中的登录状态已退出。",
      });
    } catch {
      if (mounted.current)
        setFeedback({ area: "data", ok: false, text: "清除失败，请重试。" });
    } finally {
      if (mounted.current) setPending(undefined);
    }
  }

  const heading = (
    <header className={styles.heading}>
      <div>
        <h1>浏览器</h1>
        <p>管理内置网页的代理、浏览数据与隔离方式。</p>
      </div>
    </header>
  );

  if (!library) {
    return (
      <section className={styles.page} aria-label="浏览器设置">
        <div className={styles.content}>
          {heading}
          {loading ? (
            <p className={styles.notice} role="status">
              正在读取浏览器设置…
            </p>
          ) : (
            <div className={styles.failure}>
              <p role="alert">{loadError || "无法读取浏览器设置，请重试。"}</p>
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setLoadError("");
                  setReload((n) => n + 1);
                }}
              >
                <RefreshCw size={15} aria-hidden />
                重试
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  const manual = mode === "manual";
  const invalidServer = manual && touched && !validProxyServer(server);
  const rulesDirty = !rulesEqual(rules, savedRules);
  const dirty = mode !== library.proxy.mode ||
    server !== library.proxy.server ||
    rulesDirty;
  const modeHint = proxyModes.find((item) => item.id === mode)?.hint;
  const proxyFeedback = feedback?.area === "proxy" ? feedback : undefined;
  const dataFeedback = feedback?.area === "data" ? feedback : undefined;
  const existingHosts = new Set(
    rules
      .map((rule) => normalizeRuleHost(rule.host))
      .filter((host) => host.length > 0),
  );

  function addRule() {
    if (pending || rules.length >= MAX_RULES) return;
    const host = normalizeRuleHost(newHost);
    if (!validRuleHost(host)) {
      setRuleError("请输入有效域名，例如 example.com。");
      return;
    }
    if (existingHosts.has(host)) {
      setRuleError(`域名“${host}”已存在。`);
      return;
    }
    if (newMode === "manual" && !validProxyServer(newServer)) {
      setRuleError("请输入有效的代理地址，格式为主机:端口，端口范围 1–65535。");
      return;
    }
    const rule: RuleDraft = {
      host,
      mode: newMode,
      server: newMode === "manual" ? newServer.trim() : "",
    };
    setRules((old) => [...old, rule]);
    setNewHost("");
    setNewServer("");
    setRuleError("");
    setFeedback((old) => (old?.area === "proxy" ? undefined : old));
  }

  function updateRule(index: number, patch: Partial<RuleDraft>) {
    setRules((old) =>
      old.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    );
    setFeedback((old) => (old?.area === "proxy" ? undefined : old));
  }

  function removeRule(index: number) {
    setRules((old) => old.filter((_, i) => i !== index));
    setFeedback((old) => (old?.area === "proxy" ? undefined : old));
  }

  return (
    <section className={styles.page} aria-label="浏览器设置">
      <div className={styles.content}>
        {heading}
        <section
          className={styles.section}
          aria-labelledby="browser-proxy-heading"
        >
          <div className={styles.intro}>
            <h2 id="browser-proxy-heading">代理</h2>
            <p>
              选择内置网页的网络连接方式。设置项不会改变系统或其他应用的代理。
            </p>
          </div>
          <div className={styles.panel}>
            <label className={styles.field}>
              <span>代理模式</span>
              <select
                value={mode}
                disabled={!!pending}
                onChange={(event) => {
                  const next = proxyModes.find(
                    (item) => item.id === event.target.value,
                  );
                  if (!next) return;
                  setMode(next.id);
                  setTouched(false);
                  setFeedback((old) =>
                    old?.area === "proxy" ? undefined : old,
                  );
                }}
              >
                {proxyModes.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            {modeHint && <p className={styles.hint}>{modeHint}</p>}
            {manual && (
              <label className={styles.field}>
                <span>代理服务器</span>
                <input
                  type="text"
                  value={server}
                  maxLength={300}
                  placeholder="例如 127.0.0.1:7890"
                  dir="ltr"
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="none"
                  disabled={!!pending}
                  aria-invalid={invalidServer}
                  aria-describedby="browser-proxy-server-hint"
                  onChange={(event) => {
                    setServer(event.target.value);
                    setFeedback((old) =>
                      old?.area === "proxy" ? undefined : old,
                    );
                  }}
                  onBlur={() => setTouched(true)}
                />
              </label>
            )}
            {manual && (
              <p
                id="browser-proxy-server-hint"
                className={invalidServer ? styles.error : styles.hint}
              >
                {invalidServer
                  ? "请输入有效的代理地址，格式为主机:端口，端口范围 1–65535。"
                  : "格式：主机:端口，端口范围 1–65535。"}
              </p>
            )}
            <div className={styles.rules} aria-labelledby="browser-proxy-rules-heading">
              <div className={styles.rulesHead}>
                <h3 id="browser-proxy-rules-heading">域名代理规则</h3>
                <span className={styles.count}>{`${rules.length}/${MAX_RULES}`}</span>
              </div>
              <p className={styles.hint}>
                {mode === "system"
                  ? "系统代理模式下规则暂停生效，但仍可编辑并随代理设置一起保存。"
                  : "按域名分流：子域名继承规则，最长匹配的域名优先。未匹配的请求使用当前代理模式。"}
              </p>
              {rules.length > 0 && (
                <ul className={styles.ruleList} aria-label="已保存的域名代理规则">
                  {rules.map((rule, index) => (
                    <li key={`${rule.host}-${index}`} className={styles.ruleRow}>
                      <input
                        type="text"
                        value={rule.host}
                        maxLength={300}
                        dir="ltr"
                        spellCheck={false}
                        autoComplete="off"
                        autoCapitalize="none"
                        aria-label={`规则 ${index + 1} 域名`}
                        disabled={!!pending}
                        onChange={(event) =>
                          updateRule(index, { host: event.target.value })
                        }
                      />
                      <select
                        value={rule.mode}
                        aria-label={`规则 ${index + 1} 连接方式`}
                        disabled={!!pending}
                        onChange={(event) =>
                          updateRule(index, {
                            mode: event.target.value as ProxyRuleMode,
                          })
                        }
                      >
                        {ruleModes.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                      {rule.mode === "manual" ? (
                        <input
                          type="text"
                          value={rule.server}
                          maxLength={300}
                          placeholder="127.0.0.1:7890"
                          dir="ltr"
                          spellCheck={false}
                          autoComplete="off"
                          autoCapitalize="none"
                          aria-label={`规则 ${index + 1} 代理地址`}
                          disabled={!!pending}
                          onChange={(event) =>
                            updateRule(index, { server: event.target.value })
                          }
                        />
                      ) : (
                        <span className={styles.ruleDirect}>直连</span>
                      )}
                      <button
                        type="button"
                        className={styles.remove}
                        disabled={!!pending}
                        aria-label={`删除规则 ${rule.host || index + 1}`}
                        onClick={() => removeRule(index)}
                      >
                        删除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {rules.length < MAX_RULES ? (
                <form
                  className={styles.ruleAdd}
                  onSubmit={(event) => {
                    event.preventDefault();
                    addRule();
                  }}
                >
                  <input
                    type="text"
                    value={newHost}
                    maxLength={300}
                    placeholder="域名，例如 example.com"
                    dir="ltr"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="none"
                    aria-label="新规则域名"
                    disabled={!!pending}
                    onChange={(event) => {
                      setNewHost(event.target.value);
                      setRuleError("");
                    }}
                  />
                  <select
                    value={newMode}
                    aria-label="新规则连接方式"
                    disabled={!!pending}
                    onChange={(event) => {
                      setNewMode(event.target.value as ProxyRuleMode);
                      setRuleError("");
                    }}
                  >
                    {ruleModes.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                  {newMode === "manual" && (
                    <input
                      type="text"
                      value={newServer}
                      maxLength={300}
                      placeholder="127.0.0.1:7890"
                      dir="ltr"
                      spellCheck={false}
                      autoComplete="off"
                      autoCapitalize="none"
                      aria-label="新规则代理地址"
                      disabled={!!pending}
                      onChange={(event) => {
                        setNewServer(event.target.value);
                        setRuleError("");
                      }}
                    />
                  )}
                  <button
                    type="submit"
                    disabled={!!pending}
                  >
                    添加规则
                  </button>
                </form>
              ) : (
                <p className={styles.hint}>已达到 64 条规则上限。</p>
              )}
              {ruleError && (
                <p className={styles.error} role="alert">
                  {ruleError}
                </p>
              )}
            </div>
            {dirty && <p className={styles.hint}>有未保存的代理设置更改。</p>}
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.primary}
                disabled={!!pending}
                onClick={() => void saveProxy()}
              >
                {pending === "save" ? "正在保存…" : "保存代理设置"}
              </button>
            </div>
            <p className={styles.note}>
              仅影响内置网页中的网络请求；已打开的页面需要刷新后才会使用新的代理设置。
            </p>
            <Status value={proxyFeedback} />
          </div>
        </section>

        <section
          className={styles.section}
          aria-labelledby="browser-data-heading"
        >
          <div className={styles.intro}>
            <h2 id="browser-data-heading">浏览数据</h2>
            <p>
              清理内置浏览器保存的本地数据。清除站点数据会退出所有网页的登录状态。
            </p>
          </div>
          <div className={styles.panel}>
            <p className={styles.summary}>
              {`当前保存 ${library.history.length} 条历史记录、${library.bookmarks.length} 个书签、${library.downloads.length} 项下载记录。`}
            </p>
            <div className={styles.row}>
              <div>
                <h3>浏览历史</h3>
                <p>清除已保存的访问记录，不影响书签和登录状态。</p>
              </div>
              <button
                type="button"
                disabled={!!pending}
                onClick={() => void clearHistory()}
              >
                {pending === "history" ? "正在清除…" : "清除浏览历史"}
              </button>
            </div>
            <div className={styles.row}>
              <div>
                <h3>站点数据</h3>
                <p>清除 Cookie、缓存和本地存储，所有网页需要重新登录。</p>
              </div>
              <button
                type="button"
                className={styles.danger}
                disabled={!!pending}
                onClick={() => {
                  setConfirmSite(true);
                  setFeedback((old) =>
                    old?.area === "data" ? undefined : old,
                  );
                }}
              >
                清除站点数据
              </button>
            </div>
            {confirmSite && (
              <div
                className={styles.confirm}
                role="group"
                aria-label="确认清除站点数据"
              >
                <p>
                  确定清除所有内置网页的站点数据吗？已登录的网站会退出登录，此操作无法撤销。
                </p>
                <div className={styles.actions}>
                  <button
                    type="button"
                    disabled={pending === "site"}
                    onClick={() => setConfirmSite(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className={styles.danger}
                    disabled={pending === "site"}
                    onClick={() => void clearSiteData()}
                  >
                    {pending === "site" ? "正在清除…" : "确认清除"}
                  </button>
                </div>
              </div>
            )}
            <Status value={dataFeedback} />
          </div>
        </section>

        <section
          className={styles.section}
          aria-labelledby="browser-isolation-heading"
        >
          <div className={styles.intro}>
            <h2 id="browser-isolation-heading">普通与无痕浏览</h2>
          </div>
          <div className={styles.panel}>
            <p className={styles.isolation}>
              普通标签页与无痕标签页使用相互隔离的会话。普通页面会保存浏览历史、书签和下载记录；无痕页面不会写入这些记录，关闭后清除本次浏览的站点数据。
            </p>
          </div>
        </section>
        <section
          className={styles.section}
          aria-labelledby="browser-extensions-heading"
        >
          <div className={styles.intro}>
            <h2 id="browser-extensions-heading">扩展</h2>
            <p>管理已安装的 Chrome 扩展，可从网上应用店或本地目录安装。</p>
          </div>
          <div className={styles.panel}>
            <BrowserExtensions bridge={bridge} />
          </div>
        </section>
      </div>
    </section>
  );
}

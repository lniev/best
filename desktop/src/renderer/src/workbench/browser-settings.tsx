/// <reference types="vite/client" />
import { RefreshCw } from "lucide-react";
import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { Dialog } from "@best/ui/dialog";
import {
  ManagementBadge,
  ManagementHeader,
  ManagementNotice,
  ManagementPage,
  ManagementRow,
  ManagementSelect,
} from "@best/workspace/management";
import { useEffect, useRef, useState } from "react";
import type {
  LocalAgentBridge,
  SidebarBrowserState,
} from "@best/desktop-sdk";
import styles from "./browser-settings.module.css";
import { BrowserExtensions } from "./browser-extensions";
import { cookieImportFeedback, refreshFeedback, type CookieConfirmation } from "./cookie-feedback";
import { CookieImportDialog, CookieSourcePicker, cookieSourceChoices } from "./cookie-import-dialog";

type BrowserLibrary = NonNullable<SidebarBrowserState["library"]>;
type BrowserProfiles = NonNullable<SidebarBrowserState["browserProfiles"]>;
type BrowserPasswords = NonNullable<SidebarBrowserState["browserPasswords"]>;
type BrowserDataResult = NonNullable<SidebarBrowserState["browserDataImportResult"]>;
type ProxyMode = BrowserLibrary["proxy"]["mode"];
type ProxyRule = NonNullable<BrowserLibrary["proxy"]["rules"]>[number];
type ProxyRuleMode = ProxyRule["mode"];
type RuleDraft = { host: string; mode: ProxyRuleMode; server: string };
const MAX_RULES = 64;
const ruleModes: { id: ProxyRuleMode; label: string }[] = [
  { id: "direct", label: "直连" },
  { id: "manual", label: "指定代理" },
];
type Pending = "save" | "history" | "site" | "cookies" | "google";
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

type SettingFeedback = Pick<Feedback, "ok" | "text">;

function Status({ value }: { value?: SettingFeedback | null }) {
  if (!value) return null;
  return (
    <ManagementNotice tone={value.ok ? "success" : "danger"}>
      {value.text}
    </ManagementNotice>
  );
}

function ConfirmRemoval({
  title, description, action, busy, feedback, cancel, confirm,
}: {
  title: string;
  description: string;
  action: string;
  busy: boolean;
  feedback?: SettingFeedback | null;
  cancel(): void;
  confirm(): void;
}) {
  const initial = useRef<HTMLButtonElement>(null);
  const [previous] = useState(feedback);
  return (
    <Dialog
      title={title}
      description={description}
      busy={busy}
      size="sm"
      initialFocus={initial}
      showClose={false}
      onClose={cancel}
      footer={
        <>
          <Button type="button" variant="outline" ref={initial} disabled={busy} onClick={cancel}>
            取消
          </Button>
          <Button type="button" variant="destructive" loading={busy} onClick={confirm}>
            {action}
          </Button>
        </>
      }
    >
      {feedback && feedback !== previous && !feedback.ok && <Status value={feedback} />}
    </Dialog>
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
  const [confirmCookies, setConfirmCookies] = useState(false);
  const [confirmGoogle, setConfirmGoogle] = useState(false);
  const [touched, setTouched] = useState(false);
  const [cookieImport, setCookieImport] = useState<SidebarBrowserState["cookieImport"]>(undefined);
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const [cookieBusy, setCookieBusy] = useState(false);
  const [cookieFeedback, setCookieFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [cookieKept, setCookieKept] = useState<CookieConfirmation | null>(null);
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfiles>([]);
  const [browserProfileId, setBrowserProfileId] = useState("default");
  const [newProfileName, setNewProfileName] = useState("");
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmProfile, setConfirmProfile] = useState<string | null>(null);
  const [dataSources, setDataSources] = useState<ReturnType<typeof cookieSourceChoices> | null>(null);
  const [dataScan, setDataScan] = useState(0);
  const [dataKey, setDataKey] = useState("");
  const [dataScanFailed, setDataScanFailed] = useState(false);
  const [importHistory, setImportHistory] = useState(true);
  const [importPasswords, setImportPasswords] = useState(true);
  const [importExtensions, setImportExtensions] = useState(false);
  const [dataBusy, setDataBusy] = useState(false);
  const [dataResult, setDataResult] = useState<BrowserDataResult | null>(null);
  const [importFeedback, setImportFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [browserPasswords, setBrowserPasswords] = useState<BrowserPasswords>([]);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordFeedback, setPasswordFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [revealed, setRevealed] = useState<{ id: string; password: string } | null>(null);
  const [confirmPassword, setConfirmPassword] = useState<string | null>(null);
  const [confirmClearPasswords, setConfirmClearPasswords] = useState(false);
  const [extensionsVersion, setExtensionsVersion] = useState(0);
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

  useEffect(() => {
    let active = true;
    function finish(next?: SidebarBrowserState) {
      if (!active) return;
      const failed = !next || !!next.error;
      const choices = cookieSourceChoices(failed ? [] : next.cookieSources ?? [], dataScan === 0);
      setDataScanFailed(failed);
      setDataSources(choices);
      setDataKey(choices.defaultKey);
    }
    void bridge.browser({ op: "cookieSources" }).then(finish, () => finish());
    return () => {
      active = false;
    };
  }, [bridge, reload, dataScan]);

  useEffect(() => {
    let active = true;
    void bridge.browser({ op: "browserPasswords" }).then(
      (next) => {
        if (active && next.browserPasswords) setBrowserPasswords(next.browserPasswords);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [bridge, reload]);

  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), 30_000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  useEffect(() => {
    let active = true;
    void bridge.browser({ op: "browserProfiles" }).then(
      (next) => {
        if (!active) return;
        if (next.browserProfiles) setBrowserProfiles(next.browserProfiles);
        if (next.browserProfileId) setBrowserProfileId(next.browserProfileId);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [bridge, reload]);

  useEffect(() => {
    let active = true;
    void bridge.browser({ op: "cookieImportStatus" }).then(
      (next) => {
        if (active && next.cookieImport !== undefined) setCookieImport(next.cookieImport);
      },
      () => undefined,
    );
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
    setCookieKept(null);
    setCookieFeedback(null);
    setFeedback(undefined);
    try {
      const next = await bridge.browser({ op: "clearSiteData" });
      if (!mounted.current) return;
      if (next.error) {
        setFeedback({ area: "data", ok: false, text: next.error });
        return;
      }
      setCookieImport(null);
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

  async function clearCookies() {
    if (pending) return;
    setPending("cookies");
    setCookieKept(null);
    setCookieFeedback(null);
    setFeedback(undefined);
    try {
      const next = await bridge.browser({ op: "clearCookies" });
      if (!mounted.current) return;
      if (next.error) {
        setFeedback({ area: "data", ok: false, text: next.error });
        return;
      }
      if (next.library) setLibrary(next.library);
      else await refreshLibrary();
      if (!mounted.current) return;
      if (next.cookieImport !== undefined) setCookieImport(next.cookieImport);
      setConfirmCookies(false);
      setFeedback({ area: "data", ok: true, text: "已清除内置浏览器的 Cookie 和导入记录。" });
    } catch {
      if (mounted.current)
        setFeedback({ area: "data", ok: false, text: "清除 Cookie 失败，请重试。" });
    } finally {
      if (mounted.current) setPending(undefined);
    }
  }

  async function clearGoogleCookies() {
    if (pending) return;
    setPending("google");
    setCookieKept(null);
    setCookieFeedback(null);
    setFeedback(undefined);
    try {
      const next = await bridge.browser({ op: "clearGoogleCookies" });
      if (!mounted.current) return;
      if (next.error) {
        setFeedback({ area: "data", ok: false, text: next.error });
        return;
      }
      if (next.cookieImport !== undefined) setCookieImport(next.cookieImport);
      setConfirmGoogle(false);
      setFeedback({
        area: "data",
        ok: true,
        text: next.notice ?? "已清除 Google Cookie。",
      });
    } catch {
      if (mounted.current)
        setFeedback({ area: "data", ok: false, text: "清除 Google Cookie 失败，请重试。" });
    } finally {
      if (mounted.current) setPending(undefined);
    }
  }

  async function refreshCookies(confirmationId?: string) {
    if (cookieBusy || profileBusy || pending) return;
    setCookieBusy(true);
    setCookieFeedback(null);
    setCookieKept(null);
    try {
      const next = await bridge.browser({
        op: "cookieRefresh",
        ...(confirmationId ? { confirmationId } : {}),
      });
      if (!mounted.current) return;
      if (next.error) {
        setCookieFeedback({ ok: false, text: next.error });
        return;
      }
      if (next.cookieImport !== undefined) setCookieImport(next.cookieImport);
      const feedback = refreshFeedback(next.cookieImportResult);
      setCookieKept(feedback.confirmation ?? null);
      setCookieFeedback({ ok: feedback.ok, text: feedback.text });
    } catch {
      if (mounted.current) setCookieFeedback({ ok: false, text: "Cookie 刷新失败，请重试。" });
    } finally {
      if (mounted.current) setCookieBusy(false);
    }
  }

  const heading = (
    <ManagementHeader title="浏览器" description="管理内置网页的代理、浏览数据与隔离方式。" />
  );

  if (!library) {
    return (
      <ManagementPage aria-label="浏览器设置">
        {heading}
        {loading ? (
          <ManagementNotice tone="progress">正在读取浏览器设置…</ManagementNotice>
        ) : (
          <ManagementNotice
            tone="danger"
            actions={
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setLoading(true);
                  setLoadError("");
                  setReload(n => n + 1);
                }}
              >
                <RefreshCw aria-hidden />重试
              </Button>
            }
          >
            {loadError || "无法读取浏览器设置，请重试。"}
          </ManagementNotice>
        )}
      </ManagementPage>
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

  async function createProfile() {
    const name = newProfileName.trim();
    if (profileBusy || !name) return;
    setProfileBusy(true);
    setProfileFeedback(null);
    try {
      const next = await bridge.browser({ op: "createBrowserProfile", name });
      if (!mounted.current) return;
      if (next.browserProfiles) setBrowserProfiles(next.browserProfiles);
      if (next.browserProfileId) setBrowserProfileId(next.browserProfileId);
      if (next.error) setProfileFeedback({ ok: false, text: next.error });
      else {
        setNewProfileName("");
        setProfileFeedback({ ok: true, text: `已创建浏览器配置「${name}」。` });
      }
    } catch {
      if (mounted.current) setProfileFeedback({ ok: false, text: "创建浏览器配置失败，请重试。" });
    } finally {
      if (mounted.current) setProfileBusy(false);
    }
  }

  async function switchProfile(id: string) {
    if (profileBusy || cookieBusy || cookieDialogOpen) return;
    setCookieKept(null);
    setCookieFeedback(null);
    setProfileBusy(true);
    setProfileFeedback(null);
    setConfirmProfile(null);
    try {
      const next = await bridge.browser({ op: "switchBrowserProfile", profileId: id });
      if (!mounted.current) return;
      if (next.browserProfiles) setBrowserProfiles(next.browserProfiles);
      if (next.browserProfileId) setBrowserProfileId(next.browserProfileId);
      if (next.error) setProfileFeedback({ ok: false, text: next.error });
      else {
        setCookieImport(undefined);
        const name = next.browserProfiles?.find((item) => item.id === id)?.name ?? "所选配置";
        const status = await bridge
          .browser({ op: "cookieImportStatus" })
          .catch(() => undefined);
        if (!mounted.current) return;
        if (status?.cookieImport !== undefined) {
          setCookieImport(status.cookieImport);
        }
        setProfileFeedback({
          ok: true,
          text: `已切换到「${name}」。新打开的页面使用该配置，已打开的页面保持原配置。`,
        });
      }
    } catch {
      if (mounted.current) setProfileFeedback({ ok: false, text: "切换浏览器配置失败，请重试。" });
    } finally {
      if (mounted.current) setProfileBusy(false);
    }
  }

  async function removeProfile(id: string) {
    if (profileBusy || cookieBusy || cookieDialogOpen) return;
    setCookieKept(null);
    setCookieFeedback(null);
    setProfileBusy(true);
    setProfileFeedback(null);
    try {
      const next = await bridge.browser({ op: "removeBrowserProfile", profileId: id });
      if (!mounted.current) return;
      if (next.browserProfiles) setBrowserProfiles(next.browserProfiles);
      if (next.browserProfileId) setBrowserProfileId(next.browserProfileId);
      if (next.error) setProfileFeedback({ ok: false, text: next.error });
      else {
        setConfirmProfile(null);
        setProfileFeedback({ ok: true, text: "已删除浏览器配置及其站点数据。" });
      }
    } catch {
      if (mounted.current) setProfileFeedback({ ok: false, text: "删除浏览器配置失败，请重试。" });
    } finally {
      if (mounted.current) setProfileBusy(false);
    }
  }

  const selectedData = dataSources?.options.find((item) => item.key === dataKey)?.source;
  function chooseDataSource(key: string) {
    setDataKey(key);
    setImportFeedback(null);
    setDataResult(null);
  }

  async function importBrowserData() {
    if (dataBusy || !selectedData) return;
    const kinds: Array<"history" | "passwords" | "extensions"> = [];
    if (importHistory) kinds.push("history");
    if (importPasswords) kinds.push("passwords");
    if (importExtensions) kinds.push("extensions");
    if (kinds.length === 0) {
      setImportFeedback({ ok: false, text: "请至少选择一种要导入的数据。" });
      return;
    }
    setDataBusy(true);
    setImportFeedback(null);
    setDataResult(null);
    try {
      const next = await bridge.browser({
        op: "importBrowserData",
        source: { family: selectedData.family, profile: selectedData.profile },
        kinds,
      });
      if (!mounted.current) return;
      if (next.error) {
        setImportFeedback({ ok: false, text: next.error });
        return;
      }
      if (next.library) setLibrary(next.library);
      if (next.browserPasswords) setBrowserPasswords(next.browserPasswords);
      if (next.browserDataImportResult) {
        if (next.browserDataImportResult.extensionCount > 0) {
          setExtensionsVersion((value) => value + 1);
        }
        setDataResult(next.browserDataImportResult);
        setImportFeedback({
          ok: true,
          text: `已导入 ${next.browserDataImportResult.historyCount} 条历史记录、${next.browserDataImportResult.passwordCount} 个密码、${next.browserDataImportResult.extensionCount} 个扩展。`,
        });
      }
    } catch {
      if (mounted.current) setImportFeedback({ ok: false, text: "导入浏览器数据失败，请重试。" });
    } finally {
      if (mounted.current) setDataBusy(false);
    }
  }

  async function revealPassword(id: string) {
    if (passwordBusy) return;
    setPasswordBusy(true);
    setPasswordFeedback(null);
    try {
      const next = await bridge.browser({ op: "revealBrowserPassword", id });
      if (!mounted.current) return;
      if (next.browserPasswords) setBrowserPasswords(next.browserPasswords);
      if (next.error) setPasswordFeedback({ ok: false, text: next.error });
      else if (next.browserPasswordReveal) setRevealed(next.browserPasswordReveal);
    } catch {
      if (mounted.current) setPasswordFeedback({ ok: false, text: "无法读取该密码，请重试。" });
    } finally {
      if (mounted.current) setPasswordBusy(false);
    }
  }

  async function copyPassword(id: string) {
    if (passwordBusy) return;
    setPasswordBusy(true);
    setPasswordFeedback(null);
    try {
      const next = await bridge.browser({ op: "revealBrowserPassword", id });
      if (!mounted.current) return;
      if (next.error || !next.browserPasswordReveal) {
        setPasswordFeedback({ ok: false, text: next.error ?? "无法读取该密码。" });
        return;
      }
      await navigator.clipboard.writeText(next.browserPasswordReveal.password);
      if (!mounted.current) return;
      setRevealed(null);
      setPasswordFeedback({ ok: true, text: "密码已复制到剪贴板。" });
    } catch {
      if (mounted.current) setPasswordFeedback({ ok: false, text: "复制密码失败，请检查剪贴板权限。" });
    } finally {
      if (mounted.current) setPasswordBusy(false);
    }
  }

  async function removePassword(id: string) {
    if (passwordBusy) return;
    setPasswordBusy(true);
    setPasswordFeedback(null);
    try {
      const next = await bridge.browser({ op: "removeBrowserPassword", id });
      if (!mounted.current) return;
      if (next.browserPasswords) setBrowserPasswords(next.browserPasswords);
      if (next.error) setPasswordFeedback({ ok: false, text: next.error });
      else {
        setConfirmPassword(null);
        setRevealed((current) => (current?.id === id ? null : current));
        setPasswordFeedback({ ok: true, text: "已删除该密码。" });
      }
    } catch {
      if (mounted.current) setPasswordFeedback({ ok: false, text: "删除密码失败，请重试。" });
    } finally {
      if (mounted.current) setPasswordBusy(false);
    }
  }

  async function clearPasswords() {
    if (passwordBusy) return;
    setPasswordBusy(true);
    setPasswordFeedback(null);
    try {
      const next = await bridge.browser({ op: "clearBrowserPasswords" });
      if (!mounted.current) return;
      if (next.browserPasswords) setBrowserPasswords(next.browserPasswords);
      if (next.error) setPasswordFeedback({ ok: false, text: next.error });
      else {
        setConfirmClearPasswords(false);
        setRevealed(null);
        setPasswordFeedback({ ok: true, text: "已清除保存的密码。" });
      }
    } catch {
      if (mounted.current) setPasswordFeedback({ ok: false, text: "清除密码失败，请重试。" });
    } finally {
      if (mounted.current) setPasswordBusy(false);
    }
  }

  return (
    <ManagementPage aria-label="浏览器设置">
      {heading}
      <section
        className={styles.section}
        aria-labelledby="browser-profiles-heading"
      >
        <div className={styles.intro}>
          <h2 id="browser-profiles-heading">浏览器配置</h2>
          <p>
            为不同账号或用途隔离 Cookie、站点数据、缓存和 Cookie 导入记录。切换配置后，新打开的页面使用新配置，已打开的页面保持原配置。
          </p>
        </div>
        <div className={styles.panel}>
          <ul className={styles.profileList} aria-label="浏览器配置列表">
            {browserProfiles.map((item) => {
              const active = item.id === browserProfileId;
              return (
                <li key={item.id} className={styles.profileRow}>
                  <span className={styles.profileName}>
                    {item.name}
                    {active && <ManagementBadge tone="success">使用中</ManagementBadge>}
                  </span>
                  {!active && (
                    <Button
                      variant="outline"
                      type="button"
                      disabled={profileBusy}
                      onClick={() => void switchProfile(item.id)}
                    >
                      切换
                    </Button>
                  )}
                  {item.id !== "default" && !active && (
                    <Button
                      variant="destructive"
                      type="button"
                      disabled={profileBusy}
                      onClick={() => setConfirmProfile(item.id)}
                    >
                      删除
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {confirmProfile && (
            <ConfirmRemoval
              title="确认删除浏览器配置"
              action="确认删除"
              description={`确定删除配置「${browserProfiles.find(item => item.id === confirmProfile)?.name ?? ""}」吗？其中的 Cookie、站点数据和导入记录都会被清除，且无法恢复。`}
              busy={profileBusy}
              feedback={profileFeedback}
              cancel={() => setConfirmProfile(null)}
              confirm={() => void removeProfile(confirmProfile)}
            />
          )}
          <form
            className={styles.profileForm}
            onSubmit={(event) => {
              event.preventDefault();
              void createProfile();
            }}
          >
            <Input
              type="text"
              value={newProfileName}
              maxLength={40}
              placeholder="新配置名称，例如工作账号"
              aria-label="新浏览器配置名称"
              disabled={profileBusy}
              onChange={(event) => {
                setNewProfileName(event.target.value);
                setProfileFeedback(null);
              }}
            />
            <Button
              variant="outline"
              type="submit"
              disabled={profileBusy || !newProfileName.trim()}
            >
              {profileBusy ? "处理中…" : "新建配置"}
            </Button>
          </form>
          <Status value={profileFeedback} />
          <p className={styles.note}>
            浏览器扩展当前随「主配置」加载，其他配置中的页面不支持扩展；登录状态、缓存、Cookie 导入来源和会话 Cookie 快照按配置隔离。
          </p>
        </div>
      </section>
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
            <ManagementSelect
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
            </ManagementSelect>
          </label>
          {modeHint && <p className={styles.hint}>{modeHint}</p>}
          {manual && (
            <label className={styles.field}>
              <span>代理服务器</span>
              <Input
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
                  <li key={index} className={styles.ruleRow}>
                    <Input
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
                    <ManagementSelect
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
                    </ManagementSelect>
                    {rule.mode === "manual" ? (
                      <Input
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
                    <Button
                      variant="destructive"
                      type="button"
                      disabled={!!pending}
                      aria-label={`删除规则 ${rule.host || index + 1}`}
                      onClick={() => removeRule(index)}
                    >
                      删除
                    </Button>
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
                <Input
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
                <ManagementSelect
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
                </ManagementSelect>
                {newMode === "manual" && (
                  <Input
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
                <Button
                  variant="outline"
                  type="submit"
                  disabled={!!pending}
                >
                  添加规则
                </Button>
              </form>
            ) : (
              <p className={styles.hint}>已达到 64 条规则上限。</p>
            )}
            {ruleError && (
              <ManagementNotice tone="danger">{ruleError}</ManagementNotice>
            )}
          </div>
          {dirty && <p className={styles.hint}>有未保存的代理设置更改。</p>}
          <div className={styles.actions}>
            <Button
              variant="default"
              type="button"
              disabled={!!pending}
              onClick={() => void saveProxy()}
            >
              {pending === "save" ? "正在保存…" : "保存代理设置"}
            </Button>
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
          <ManagementRow
            title="浏览历史"
            description="清除已保存的访问记录，不影响书签和登录状态。"
            actions={
              <Button
                variant="outline"
                type="button"
                disabled={!!pending}
                onClick={() => void clearHistory()}
              >
                {pending === "history" ? "正在清除…" : "清除浏览历史"}
              </Button>
            }
          />
          <ManagementRow
            title="Cookie"
            description="清除所有内置网页的 Cookie，并同时清除 Cookie 导入记录和已保存的会话 Cookie。书签和浏览历史保留。"
            actions={
              <Button
                variant="destructive"
                type="button"
                disabled={!!pending}
                onClick={() => {
                  setConfirmCookies(true);
                  setFeedback((old) =>
                    old?.area === "data" ? undefined : old,
                  );
                }}
              >
                清除 Cookie
              </Button>
            }
          />
          {confirmCookies && (
            <ConfirmRemoval
              title="确认清除 Cookie"
              action="确认清除"
              description="确定清除所有内置网页的 Cookie 吗？已登录的网站会退出登录，Cookie 导入来源也会被清除，此操作无法撤销。"
              busy={pending === "cookies"}
              feedback={dataFeedback}
              cancel={() => setConfirmCookies(false)}
              confirm={() => void clearCookies()}
            />
          )}
          <ManagementRow
            title="Google Cookie"
            description="只清除 google.com 及其子域的 Cookie，其他网站保持登录。Google 登录异常时可单独清理后重新登录。"
            actions={
              <Button
                variant="destructive"
                type="button"
                disabled={!!pending}
                onClick={() => {
                  setConfirmGoogle(true);
                  setFeedback((old) =>
                    old?.area === "data" ? undefined : old,
                  );
                }}
              >
                清除 Google Cookie
              </Button>
            }
          />
          {confirmGoogle && (
            <ConfirmRemoval
              title="确认清除 Google Cookie"
              action="确认清除"
              description="确定清除 google.com 及其子域的 Cookie 吗？Everon 中的 Google 登录会退出，其他网站不受影响。"
              busy={pending === "google"}
              feedback={dataFeedback}
              cancel={() => setConfirmGoogle(false)}
              confirm={() => void clearGoogleCookies()}
            />
          )}
          <ManagementRow
            title="站点数据"
            description="清除 Cookie、缓存和本地存储，所有网页需要重新登录。"
            actions={
              <Button
                variant="destructive"
                type="button"
                disabled={!!pending}
                onClick={() => {
                  setConfirmSite(true);
                  setFeedback((old) =>
                    old?.area === "data" ? undefined : old,
                  );
                }}
              >
                清除站点数据
              </Button>
            }
          />
          {confirmSite && (
            <ConfirmRemoval
              title="确认清除站点数据"
              action="确认清除"
              description="确定清除所有内置网页的站点数据吗？已登录的网站会退出登录，此操作无法撤销。"
              busy={pending === "site"}
              feedback={dataFeedback}
              cancel={() => setConfirmSite(false)}
              confirm={() => void clearSiteData()}
            />
          )}
          <Status value={dataFeedback} />
        </div>
      </section>

      <section
        className={styles.section}
        aria-labelledby="browser-cookie-import-heading"
      >
        <div className={styles.intro}>
          <h2 id="browser-cookie-import-heading">Cookie 导入</h2>
          <p>
            从本机 Chrome、Edge、Arc、Brave、Chromium、Vivaldi、Firefox 或 Safari 复用网站登录状态。导入的会话 Cookie 默认使用系统安全存储加密保存。
          </p>
        </div>
        <div className={styles.panel}>
          <p className={styles.summary}>
            {cookieImport
              ? `来源：${cookieImport.source.label}（${cookieImport.source.profileName}） · ${cookieImport.siteCount} 个网站 · 上次导入 ${new Date(cookieImport.lastImportAt).toLocaleString("zh-CN")}`
              : `当前配置「${browserProfiles.find((item) => item.id === browserProfileId)?.name ?? "主配置"}」尚未从其他浏览器导入 Cookie。`}
          </p>
          <ManagementRow
            title="浏览器登录状态"
            description="导入后可在这里或浏览器「更多」菜单刷新；刷新默认保留在 Everon 中已更改过的网站。"
            actions={
              <div className={styles.actions}>
                <Button
                  variant="outline"
                  type="button"
                  disabled={cookieBusy || profileBusy || !!pending}
                  onClick={() => setCookieDialogOpen(true)}
                >
                  {cookieImport ? "重新选择来源…" : "导入浏览器 Cookie…"}
                </Button>
                {cookieImport && (
                  <Button
                    variant="outline"
                    type="button"
                    disabled={cookieBusy || profileBusy || !!pending}
                    onClick={() => void refreshCookies()}
                  >
                    {cookieBusy ? "正在刷新…" : "刷新"}
                  </Button>
                )}
              </div>
            }
          />
          {cookieKept && (
            <div className={styles.confirm} role="status">
              <p className={styles.cookieSites}>
                已保留本地更改 · {cookieKept.sites.join("、")}
              </p>
              <div className={styles.actions}>
                <Button
                  variant="outline"
                  type="button"
                  disabled={cookieBusy || profileBusy || !!pending}
                  onClick={() => void refreshCookies(cookieKept.id)}
                >
                  覆盖以上网站
                </Button>
              </div>
            </div>
          )}
          <Status value={cookieFeedback} />
        </div>
      </section>
      <section
        className={styles.section}
        aria-labelledby="browser-data-import-heading"
      >
        <div className={styles.intro}>
          <h2 id="browser-data-import-heading">历史、密码与扩展导入</h2>
          <p>
            从其他浏览器的配置中导入浏览历史、保存的密码和已安装扩展。密码会使用系统安全存储加密，不会以明文写入配置或日志。
          </p>
        </div>
        <div className={styles.panel}>
          <CookieSourcePicker
            label="来源浏览器配置"
            emptyHint=""
            choices={dataSources}
            value={dataKey}
            importing={dataBusy}
            sitesLoading={false}
            failed={dataScanFailed}
            choose={chooseDataSource}
            retry={() => {
              chooseDataSource("");
              setDataSources(null);
              setDataScan((version) => version + 1);
            }}
          />
          {dataSources?.options.some((item) => item.source) && (
            <>
              <div className={styles.importKinds} aria-label="要导入的数据">
                <label className={styles.importOption}>
                  <input
                    type="checkbox"
                    checked={importHistory}
                    disabled={dataBusy}
                    onChange={(event) => {
                      setImportHistory(event.target.checked);
                      setImportFeedback(null);
                    }}
                  />
                  <span>浏览历史</span>
                </label>
                <label className={styles.importOption}>
                  <input
                    type="checkbox"
                    checked={importPasswords}
                    disabled={dataBusy}
                    onChange={(event) => {
                      setImportPasswords(event.target.checked);
                      setImportFeedback(null);
                    }}
                  />
                  <span>保存的密码</span>
                </label>
                <label className={styles.importOption}>
                  <input
                    type="checkbox"
                    checked={importExtensions}
                    disabled={dataBusy}
                    onChange={(event) => {
                      setImportExtensions(event.target.checked);
                      setImportFeedback(null);
                    }}
                  />
                  <span>已安装扩展</span>
                </label>
              </div>
              <div className={styles.actions}>
                <Button
                  variant="outline"
                  type="button"
                  disabled={
                    dataBusy ||
                    !selectedData ||
                    (!importHistory && !importPasswords && !importExtensions)
                  }
                  onClick={() => void importBrowserData()}
                >
                  {dataBusy ? "正在导入…" : "导入所选数据"}
                </Button>
              </div>
              <p className={styles.note}>
                历史记录支持 Chromium 系浏览器和 Firefox；密码仅支持 Chromium 系浏览器；扩展仅支持 Chromium 系浏览器。导入扩展时，每个扩展都会单独显示权限确认。Firefox 和 Safari 的密码暂不支持导入。
              </p>
            </>
          )}
          <Status value={importFeedback} />
          {dataResult && dataResult.warnings.length > 0 && (
            <ul className={styles.warnings} aria-label="导入警告">
              {dataResult.warnings.map((warning, index) => (
                <li key={`${warning}-${index}`}>{warning}</li>
              ))}
            </ul>
          )}
          <div className={styles.rules}>
            <div className={styles.rulesHead}>
              <h3>已保存的密码</h3>
              <span className={styles.count}>{`${browserPasswords.length} 个`}</span>
            </div>
            {browserPasswords.length > 0 ? (
              <>
                <p className={styles.hint}>
                  密码仅保存在本机并使用系统安全存储加密。显示或复制操作不会保存到导入记录中，显示的密码会在 30 秒后自动隐藏。
                </p>
                <ul className={styles.passwordList} aria-label="已保存的密码">
                  {browserPasswords.slice(0, 100).map((item) => (
                    <li key={item.id} className={styles.passwordRow}>
                      <div className={styles.passwordMeta}>
                        <span dir="ltr">{item.origin}</span>
                        <span className={styles.passwordUser} dir="auto">
                          {item.username || "（无用户名）"}
                        </span>
                        {revealed?.id === item.id && (
                          <code className={styles.passwordValue}>{revealed.password}</code>
                        )}
                      </div>
                      <div className={styles.passwordActions}>
                        <Button
                          variant="outline"
                          type="button"
                          disabled={passwordBusy}
                          onClick={() =>
                            revealed?.id === item.id
                              ? setRevealed(null)
                              : void revealPassword(item.id)
                          }
                        >
                          {revealed?.id === item.id ? "隐藏" : "显示"}
                        </Button>
                        <Button
                          variant="outline"
                          type="button"
                          disabled={passwordBusy}
                          onClick={() => void copyPassword(item.id)}
                        >
                          复制
                        </Button>
                        <Button
                          variant="destructive"
                          type="button"
                          disabled={passwordBusy}
                          onClick={() => setConfirmPassword(item.id)}
                        >
                          删除
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
                {browserPasswords.length > 100 && (
                  <p className={styles.hint}>
                    仅显示最近更新的 100 个密码，共 {browserPasswords.length} 个。
                  </p>
                )}
              </>
            ) : (
              <p className={styles.summary}>尚未保存密码。</p>
            )}
            {confirmPassword && (
              <ConfirmRemoval
                title="确认删除密码"
                action="确认删除"
                description="确定删除这条保存的密码吗？此操作无法撤销。"
                busy={passwordBusy}
                feedback={passwordFeedback}
                cancel={() => setConfirmPassword(null)}
                confirm={() => void removePassword(confirmPassword)}
              />
            )}
            {browserPasswords.length > 0 && (
              <div className={styles.actions}>
                <Button
                  variant="destructive"
                  type="button"
                  disabled={passwordBusy}
                  onClick={() => setConfirmClearPasswords(true)}
                >
                  清除所有密码
                </Button>
              </div>
            )}
            {confirmClearPasswords && (
              <ConfirmRemoval
                title="确认清除所有密码"
                action="确认清除"
                description="确定清除所有保存的密码吗？此操作无法撤销，且不会退出已登录的网站。"
                busy={passwordBusy}
                feedback={passwordFeedback}
                cancel={() => setConfirmClearPasswords(false)}
                confirm={() => void clearPasswords()}
              />
            )}
            <Status value={passwordFeedback} />
          </div>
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
          <BrowserExtensions key={extensionsVersion} bridge={bridge} />
        </div>
      </section>
      {cookieDialogOpen && (
        <CookieImportDialog
          bridge={bridge}
          pageHost=""
          onClose={() => setCookieDialogOpen(false)}
          onImported={(result, status) => {
            if (status !== undefined) setCookieImport(status);
            setCookieFeedback({ ok: true, text: cookieImportFeedback(result) });
            setCookieKept(null);
          }}
        />
      )}
    </ManagementPage>
  );
}

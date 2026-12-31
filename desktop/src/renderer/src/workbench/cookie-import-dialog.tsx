import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Cookie } from "lucide-react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { CookieImportView, CookieSourceField } from "@best/workspace/cookie-import-view";
import type { LocalAgentBridge, SidebarBrowserCommand, SidebarBrowserState } from "@best/desktop-sdk";
import { browserSourceReason } from "./browser-source-status";
import styles from "./cookie-import-dialog.module.css";

type CookieSource = NonNullable<SidebarBrowserState["cookieSources"]>[number];
type CookieSite = NonNullable<SidebarBrowserState["cookieSourceSites"]>["sites"][number];
type CookieSummary = NonNullable<SidebarBrowserState["cookieImportResult"]>;
type CookieStatus = NonNullable<SidebarBrowserState["cookieImport"]>;
type CookieScope = Extract<SidebarBrowserCommand, { op: "cookieImport" }>["scope"];
type SiteList = NonNullable<SidebarBrowserState["cookieSourceSites"]>;
type SourceOption = { key: string; label: string; source?: SiteList["source"] };

export function cookieSourceChoices(sources: CookieSource[], initial: boolean) {
  const options: SourceOption[] = [];
  const unavailable = new Map<string, string[]>();
  let preferred: string | undefined;
  for (const { family, label, profiles, selectedProfile, unavailable: reason } of sources) {
    if (reason || !profiles.length) {
      const text = browserSourceReason(reason ?? "no-profile");
      options.push({ key: family, label: `${label}（${text}）` });
      const names = unavailable.get(text) ?? [];
      names.push(label);
      unavailable.set(text, names);
      continue;
    }
    for (const profile of profiles) {
      const key = `${family}:${profile.id}`;
      if (profile.id === selectedProfile) preferred ??= key;
      options.push({ key, label: `${label}（${profile.name}）`, source: { family, profile: profile.id } });
    }
  }
  // Never fall through to reading a different browser after a failed scan.
  const defaultKey = initial && !unavailable.size ? preferred ?? options[0]?.key ?? "" : "";
  return { options, unavailable, defaultKey };
}

type Choices = ReturnType<typeof cookieSourceChoices>;

export function CookieSourcePicker({
  choices, value, importing, sitesLoading, failed, choose, retry,
  label = "来源", emptyHint = "选择网站范围后可从文件导入。",
}: {
  choices: Choices | null;
  value: string;
  label?: string;
  emptyHint?: string;
  importing: boolean;
  sitesLoading: boolean;
  failed: boolean;
  choose(key: string): void;
  retry(): void;
}) {
  const options = choices?.options ?? [];
  const prompt = !choices ? "正在查找本机浏览器…" : failed ? "检测失败" :
    !options.length ? "未找到支持的浏览器" :
      options.some((option) => option.source) ? "请选择来源" : "暂无可用来源";
  return (
    <CookieSourceField
      label={label}
      value={value}
      options={options.map(item => ({ key: item.key, label: item.label, disabled: !item.source }))}
      prompt={prompt}
      loading={!choices}
      failed={failed}
      disabled={importing || !options.length}
      retryDisabled={!choices || sitesLoading || importing}
      choose={choose}
      retry={retry}
    >
      {!!choices?.unavailable.size && (
        <div role="status">
          {[...choices.unavailable].map(([reason, names]) => (
            <p key={reason}><bdi>{names.join("、")}</bdi> {reason}</p>
          ))}
        </div>
      )}
      {choices && !failed && !options.length && emptyHint && <p>{emptyHint}</p>}
    </CookieSourceField>
  );
}

type SiteRead = { source: SiteList["source"]; sites?: CookieSite[]; error?: string };
export function cookieSiteRead(
  source: SiteList["source"],
  next?: Pick<SidebarBrowserState, "cookieSourceSites" | "error" | "errorCode">,
): SiteRead {
  if (next?.errorCode === "safari-full-disk-access") return { source, error: "Safari 没有读取权限" };
  const list = next?.cookieSourceSites;
  if (next?.error || next?.errorCode || !Array.isArray(list?.sites) ||
      list.source?.family !== source.family || list.source.profile !== source.profile)
    return { source, error: next?.error || "无法读取该浏览器的站点列表。" };
  return { source, sites: list.sites };
}

export function cookieSiteStatus(
  source: SiteList["source"] | undefined, response: SiteRead | undefined,
  scope: CookieScope["kind"], currentSite?: string,
) {
  // A rescan may reuse a profile ID. Only accept the option from the scan
  // that issued the read, so a late response cannot re-enable an old choice.
  const read = response?.source === source ? response : undefined;
  const sites = read?.sites;
  const missingSite = scope === "page" && !!sites && !sites.some(({ site }) => site === currentSite);
  return {
    sites, missingSite, error: read?.error,
    sitesLoading: !!source && !read,
    ready: !!source && !!sites && !missingSite,
  };
}

function selectedScope(kind: CookieScope["kind"], currentSite: string | undefined, sites: Set<string>): CookieScope | undefined {
  switch (kind) {
    case "page":
      return currentSite ? { kind, site: currentSite } : undefined;
    case "chosen":
      return sites.size ? { kind, sites: [...sites] } : undefined;
    case "all":
      return { kind };
  }
}

function warningText(warning: NonNullable<CookieSummary["warnings"]>[number]) {
  switch (warning.code) {
    case "app-bound-encryption":
      return `${warning.count} 个 Cookie 使用了应用绑定加密，无法导入。请先在 Everon 中重新登录对应网站。`;
    case "undecryptable":
      return `${warning.count} 个 Cookie 无法解密，已跳过。`;
    case "keyring-unavailable":
      return `${warning.count} 个 Cookie 因系统钥匙串不可用而跳过。`;
    case "partition-skipped":
      return `${warning.count} 个 Cookie 的站点分区无法读取，已跳过。`;
    case "write-rejected":
      return `${warning.count} 个 Cookie 无法写入浏览器会话。`;
    case "google-cookies-skipped":
      return `已跳过 ${warning.count} 个 Google 设备绑定 Cookie，请在 Everon 中直接登录 Google。`;
    default:
      return null;
  }
}

type DialogProps = {
  bridge: Pick<LocalAgentBridge, "browser">;
  pageId?: string;
  pageHost: string;
  onClose(): void;
  onImported(result: CookieSummary, status: CookieStatus | null): void;
  onReload?: () => void;
};

export function CookieImportDialog(props: DialogProps) {
  // A tab or host change invalidates the previous choice, including an explicit "all".
  return <ImportForm key={JSON.stringify([props.pageId, props.pageHost])} {...props} />;
}

function ImportForm({ bridge, pageId, onClose, onImported, onReload }: DialogProps) {
  const [scan, setScan] = useState(0);
  const [choices, setChoices] = useState<Choices | null>(null);
  const [target, setTarget] = useState<{ id: string; name: string; site?: string }>();
  const [sourceKey, setSourceKey] = useState("");
  const [siteRead, setSiteRead] = useState<SiteRead>();
  const [scope, setScope] = useState<CookieScope["kind"]>("chosen");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const operation = useRef<string | null>(null);
  const [result, setResult] = useState<CookieSummary | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(false);
  useLayoutEffect(() => {
    if (wasBusy.current && !importing) cancelRef.current?.focus({ preventScroll: true });
    wasBusy.current = importing;
  }, [importing]);
  const page = useMemo(() => (pageId ? { pageId } : {}), [pageId]);

  const selectedSource = choices?.options.find((item) => item.key === sourceKey)?.source;
  const currentSite = target?.site;
  const { sites, sitesLoading, missingSite, error: siteError, ready } =
    cookieSiteStatus(selectedSource, siteRead, scope, currentSite);
  const selection = selectedScope(scope, currentSite, selected);
  const canImport = !importing && !!target && !!selection;
  const canImportBrowser = canImport && ready;
  const problem = error || siteError;

  function chooseSource(key: string) {
    setSourceKey(key);
    setScope(currentSite ? "page" : "chosen");
    setSiteRead(undefined);
    setSelected(new Set());
    setQuery("");
    setError("");
  }

  function detectAgain() {
    if (!choices || sitesLoading || importing || operation.current) return;
    chooseSource("");
    setChoices(null);
    setTarget(undefined);
    setScan((previous) => previous + 1);
  }

  useEffect(() => {
  }, []);

  useEffect(() => {
    let alive = true;
    void bridge.browser({ op: "cookieSources", ...page }).then(
      (next) => {
        if (!alive) return;
        const profile = next.browserProfiles?.find((item) => item.id === next.browserProfileId);
        if (next.error || !profile) {
          setError(next.error || "无法确认目标浏览器配置，请重新检测。");
          setChoices(cookieSourceChoices([], false));
          return;
        }
        setTarget({ id: profile.id, name: profile.name, site: next.cookieSite });
        setScope(next.cookieSite ? "page" : "chosen");
        // Opening the menu only requests source names. Reading a site's
        // availability requires an explicit choice in this dialog.
        setChoices(cookieSourceChoices(next.cookieSources ?? [], false));
        setSourceKey("");
      },
      () => {
        if (alive) {
          setError("无法查找本机浏览器。");
          setChoices(cookieSourceChoices([], false));
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [bridge, page, scan]);

  useEffect(() => {
    return () => {
      const operationId = operation.current;
      operation.current = null;
      if (operationId) {
        void bridge.browser({ op: "cookieImportCancel", ...page, operationId }).catch(() => undefined);
      }
    };
  }, [bridge, page]);

  useEffect(() => {
    if (!selectedSource) return;
    let alive = true;
    void bridge.browser({
      op: "cookieSourceSites",
      ...page,
      source: selectedSource,
    }).then(
      (next) => {
        if (alive) setSiteRead(cookieSiteRead(selectedSource, next));
      },
      () => {
        if (alive) setSiteRead(cookieSiteRead(selectedSource));
      },
    );
    return () => {
      alive = false;
    };
  }, [bridge, page, selectedSource]);

  const filteredSites = useMemo(() => {
    const value = query.trim().toLowerCase();
    const all = sites ?? [];
    return (value ? all.filter((item) => item.site.includes(value)) : all).slice(0, 200);
  }, [sites, query]);

  async function startImport(method: "browser" | "file") {
    if (!target || !selection || operation.current) return;
    const operationId = crypto.randomUUID();
    const destination = { ...page, profileId: target.id, scope: selection, operationId };
    let command: SidebarBrowserCommand;
    if (method === "file") {
      command = { op: "cookieImportFile", ...destination };
    } else {
      if (!selectedSource || !canImportBrowser) return;
      command = {
        op: "cookieImport",
        ...destination,
        source: { family: selectedSource.family, profile: selectedSource.profile },
      };
    }
    operation.current = operationId;
    setError("");
    setImporting(true);
    try {
      const next = await bridge.browser(command);
      if (operation.current !== operationId) return;
      const summary = next.cookieImportResult;
      setError(next.error ?? (!summary && method === "browser" ? "Cookie 导入失败，请重试。" : ""));
      if (summary) {
        setResult(summary);
        if (summary.importedCookies > 0) onImported(summary, next.cookieImport ?? null);
      }
    } catch {
      if (operation.current === operationId) setError("无法确认导入结果，请检查目标网站。");
    } finally {
      if (operation.current === operationId) {
        operation.current = null;
        setCancelling(false);
        setImporting(false);
      }
    }
  }

  async function cancelImport() {
    const operationId = operation.current;
    if (!operationId || cancelling) return;
    setCancelling(true);
    try {
      const next = await bridge.browser({ op: "cookieImportCancel", ...page, operationId });
      if (operation.current === operationId && next.error) setError(next.error);
    } catch {
      if (operation.current === operationId) {
        setError("取消请求发送失败，请重试或等待导入结果。");
        setCancelling(false);
      }
    }
  }

  function toggleSite(site: string, checked: boolean) {
    setSelected((old) => {
      const next = new Set(old);
      if (checked) {
        if (next.size >= 200) return old;
        next.add(site);
      } else next.delete(site);
      return next;
    });
  }

  return (
    <Dialog
      className={styles.dialog}
      title={<span className={styles.title}><Cookie aria-hidden />导入浏览器 Cookie</span>}
      initialFocus={cancelRef}
      onClose={onClose}
      busy={importing}
      footer={result ? (
        <>
          {onReload && result.importedCookies > 0 && (
            <Button type="button" variant="outline" onClick={onReload}>重新加载当前页</Button>
          )}
          <Button type="button" ref={cancelRef} onClick={onClose}>关闭</Button>
        </>
      ) : (
        <>
          <Button type="button" variant="ghost" className={styles.fileButton}
            disabled={!canImport} onClick={() => void startImport("file")}>
            从文件导入…
          </Button>
          <Button
            type="button"
            ref={cancelRef}
            variant="outline"
            disabled={cancelling}
            onClick={() => {
              if (importing) void cancelImport();
              else onClose();
            }}
          >
            {cancelling ? "等待结果…" : importing ? "取消导入" : "取消"}
          </Button>
          <Button type="button" disabled={!canImportBrowser} loading={importing}
            onClick={() => void startImport("browser")}>
            {importing ? "正在导入…" : "导入"}
          </Button>
        </>
      )}
    >
      <CookieImportView
        target={target?.name}
        busy={importing}
        error={result ? error : problem}
        source={
          <CookieSourcePicker
            choices={choices}
            value={sourceKey}
            importing={importing}
            sitesLoading={sitesLoading}
            failed={!target && !!error}
            choose={chooseSource}
            retry={detectAgain}
          />
        }
        selection={target ? {
          scope, currentSite, hasSource: !!selectedSource, missing: !!missingSite, loading: sitesLoading,
          unavailable: !!siteError, query, sites: filteredSites, selected,
          onToggle: toggleSite, onScope: setScope, onQuery: setQuery, onEscape: onClose,
        } : undefined}
        result={result ? {
          imported: result.importedCookies,
          skipped: result.skippedCookies,
          domains: result.domains,
          warnings: result.warnings.map(warningText).filter((text): text is string => !!text),
          partial: !!(result.skippedCookies || result.warnings.length || error),
        } : undefined}
      />
    </Dialog>
  );
}

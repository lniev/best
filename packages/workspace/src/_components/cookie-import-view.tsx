import { Children, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@best/ui/button";
import { Cookie, RefreshCw } from "lucide-react";
import type { SidebarBrowserCommand } from "@best/contracts";
import { FeedbackState } from "./feedback";
import { ManagementSearch, ManagementSelect } from "./management";
import css from "./cookie-import-view.module.css";

type Scope = Extract<SidebarBrowserCommand, { op: "cookieImport" }>["scope"]["kind"];
type SourceOption = { key: string; label: string; disabled?: boolean };

export function CookieSourceField({
  label, value, options, prompt, loading, failed, disabled, retryDisabled, choose, retry, children,
}: {
  label: string;
  value: string;
  options: readonly SourceOption[];
  prompt: string;
  loading: boolean;
  failed: boolean;
  disabled: boolean;
  retryDisabled: boolean;
  choose(key: string): void;
  retry(): void;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className={css.field}>
      <label htmlFor={id}>{label}</label>
      <div className={css.source}>
        <ManagementSelect id={id} value={value} aria-busy={loading} aria-invalid={failed || undefined}
          title={options.find(option => option.key === value)?.label}
          disabled={disabled} onChange={event => choose(event.currentTarget.value)}>
          {!value && <option value="" disabled>{prompt}</option>}
          {options.map(option => (
            <option key={option.key} value={option.key} disabled={option.disabled}>{option.label}</option>
          ))}
        </ManagementSelect>
        <Button type="button" variant="outline" disabled={retryDisabled} onClick={retry}>
          <RefreshCw aria-hidden />重新检测
        </Button>
      </div>
      {loading && <FeedbackState compact tone="loading" title={prompt} />}
      {Children.toArray(children).length > 0 && <div className={css.hint}>{children}</div>}
    </div>
  );
}

type Selection = {
  currentSite?: string;
  scope: Scope;
  hasSource: boolean;
  loading: boolean;
  missing: boolean;
  unavailable: boolean;
  sites: readonly { site: string; cookies: number }[];
  selected: ReadonlySet<string>;
  query: string;
  onScope(scope: Scope): void;
  onQuery(value: string): void;
  onToggle(site: string, checked: boolean): void;
  onEscape?(): void;
};

type Outcome = {
  imported: number;
  skipped: number;
  domains: readonly string[];
  warnings: readonly string[];
  partial: boolean;
};

type FormProps = {
  example?: false;
  target?: string;
  source: ReactNode;
  selection?: Selection;
  busy?: boolean;
  error?: string;
  result?: Outcome;
};

function Sites({ selection, disabled }: { selection: Selection; disabled: boolean }) {
  const { currentSite, scope, hasSource, loading, missing, unavailable, sites, selected, query } = selection;
  const countId = useId();
  const allSites = scope === "all";
  return (
    <>
      <div className={css.field}>
        <span>网站范围</span>
        <div className={css.scope} role="group" aria-label="导入的网站范围">
          {currentSite && (
            <Button variant="ghost" type="button" aria-pressed={scope === "page"}
              aria-label={"当前网站（" + currentSite + "）"} title={currentSite}
              disabled={disabled} onClick={() => selection.onScope("page")}>
              当前网站
            </Button>
          )}
          <Button variant="ghost" type="button" aria-pressed={scope === "chosen"}
            disabled={disabled || !hasSource} onClick={() => selection.onScope("chosen")}>
            选择网站
          </Button>
          <Button variant="ghost" type="button" aria-pressed={allSites}
            disabled={disabled} onClick={() => selection.onScope("all")}>
            所有网站
          </Button>
        </div>
        {scope === "page" && currentSite && <bdi className={css.site}>{currentSite}</bdi>}
        {scope === "page" && hasSource && (loading || missing) && (
          <FeedbackState compact tone={loading ? "loading" : "empty"}
            title={loading ? "正在核对当前网站…" : "所选浏览器中未找到当前网站的 Cookie。"} />
        )}
        {scope === "chosen" && hasSource && !unavailable && (
          <>
            <ManagementSearch className={css.search} label="搜索网站" value={query}
              disabled={disabled} onChange={selection.onQuery} onEscape={selection.onEscape} />
            <div className={css.sites} role="group" aria-label="选择网站" aria-busy={loading} aria-describedby={countId}>
              {loading ? <FeedbackState compact tone="loading" title="正在读取网站…" /> :
                !sites.length ? <FeedbackState compact tone="empty" title="没有匹配的网站" /> :
                  sites.map(({ site, cookies }) => (
                    <label key={site} className={css.row}>
                      <input type="checkbox" checked={selected.has(site)}
                        disabled={disabled || (selected.size >= 200 && !selected.has(site))}
                        onChange={event => selection.onToggle(site, event.currentTarget.checked)} />
                      <bdi>{site}</bdi>
                      <small>{cookies} 个 Cookie</small>
                    </label>
                  ))}
            </div>
            <span id={countId} role="status" className={css.hint}>已选择 {selected.size} 个网站（最多 200 个）。</span>
          </>
        )}
      </div>
      <div className={css.policy}>
        <FeedbackState compact tone={allSites ? "warning" : "info"}
          title={allSites ? "可能覆盖多个网站的登录状态" : "可能覆盖现有登录状态"}
          description={allSites ? "将导入所选浏览器配置或文件中的所有网站。" :
            "在本机读取来源数据，只向 Everon 写入所选网站及其子域的 Cookie。"} />
        <p>已获网页访问授权的 Agent 也可能使用这些登录状态。会话 Cookie 默认在本机加密保存，重启 Everon 后恢复。</p>
      </div>
    </>
  );
}

function Form({ source, target, selection, busy = false, error, result }: FormProps) {
  const feedback = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const note = feedback.current;
    if (note?.closest("dialog[open]") && (error || busy)) note.scrollIntoView({ block: "nearest" });
  }, [busy, error]);
  return (
    <div className={css.content}>
      {target && <div className={css.target}>导入到 Everon 浏览器配置 <bdi>{target}</bdi></div>}
      {result ? (
        <>
          <FeedbackState compact
            tone={!result.imported || result.partial ? "warning" : "success"}
            title={!result.imported ? "未导入 Cookie" : result.partial ? "部分导入" : "导入完成"}
            description={"已写入 " + result.imported + " 个 Cookie，跳过 " + result.skipped + " 个。"} />
          {!!result.domains.length && (
            <p className={css.hint}><bdi>{result.domains.slice(0, 12).join("、")}</bdi>{result.domains.length > 12 && " 等"}</p>
          )}
          {result.warnings.map((text, i) => <FeedbackState compact key={i} tone="warning" title={text} />)}
          {result.imported > 0 && <p className={css.hint}>请重新加载网页，确认实际登录状态。</p>}
        </>
      ) : (
        <>
          {source}
          {selection && <Sites selection={selection} disabled={busy} />}
        </>
      )}
      {(busy || error) && (
        <div ref={feedback}>
          {busy && <FeedbackState compact tone="loading" title="正在导入…" />}
          {error && <FeedbackState compact tone="error" title={error} />}
        </div>
      )}
    </div>
  );
}

type ExampleProps = {
  example: true;
  initialState?: "ready" | "loading" | "error" | "partial" | "done";
  onClose?(): void;
};

// The design lab is a fixture-only presentation. It has no browser bridge,
// profile references, file picker or import callback.
function Example({ initialState = "ready", onClose }: ExampleProps) {
  const [phase, change] = useState(initialState);
  const [scope, setScope] = useState<Scope>("page");
  const [value, choose] = useState("demo");
  const [query, search] = useState("");
  const [picked, pick] = useState<readonly string[]>(["docs.example.invalid"]);
  const sites = [
    { site: "docs.example.invalid", cookies: 3 },
    { site: "app.example.invalid", cookies: 2 },
  ];
  const loading = phase === "loading";
  const failed = phase === "error";
  const result = phase === "done" || phase === "partial";
  const selected = scope === "all" ? sites : scope === "page" ? sites.slice(0, 1) :
    sites.filter(item => picked.includes(item.site));
  const partial = phase === "partial";
  const total = selected.reduce((count, item) => count + item.cookies, 0);
  return (
    <section className={css.example} aria-label="Cookie 导入示例">
      <header><Cookie aria-hidden />导入浏览器 Cookie</header>
      <p className={css.hint}>仅使用示例数据，不会读取浏览器或更改登录状态。</p>
      <Form
        target={failed || loading ? undefined : "示例配置"}
        source={
          <CookieSourceField label="来源" value={failed || loading ? "" : value}
            options={failed || loading ? [] : [
              { key: "demo", label: "示例浏览器（工作）" },
              { key: "sample", label: "示例浏览器（个人）" },
            ]}
            prompt={failed ? "检测失败" : "正在查找本机浏览器…"}
            loading={loading} failed={failed} disabled={failed || loading}
            retryDisabled={loading} retry={() => change(failed ? "ready" : "loading")} choose={choose} />
        }
        selection={loading || failed ? undefined : {
          currentSite: sites[0].site, scope, hasSource: true, loading: false, missing: false, unavailable: false,
          sites: sites.filter(item => item.site.includes(query.trim().toLowerCase())),
          selected: new Set(picked), query, onQuery: search, onScope: setScope,
          onToggle(site, checked) { pick(checked ? [...picked, site] : picked.filter(item => item !== site)); },
        }}
        error={failed ? "未能读取示例来源，请重新检测。" : undefined}
        result={result ? {
          imported: total - Number(partial), skipped: Number(partial),
          domains: selected.map(site => site.site), partial, warnings: partial ? ["一条示例记录不可用。"] : [],
        } : undefined}
      />
      <footer>
        {onClose && <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>}
        {result || loading ? (
          <Button type="button" variant="outline" onClick={() => change("ready")}>返回示例</Button>
        ) : (
          <Button type="button" disabled={failed || !selected.length}
            onClick={() => change(value === "demo" ? "partial" : "done")}>模拟导入</Button>
        )}
      </footer>
    </section>
  );
}

export function CookieImportView(props: FormProps | ExampleProps) {
  return props.example ? <Example key={props.initialState} {...props} /> : <Form {...props} />;
}

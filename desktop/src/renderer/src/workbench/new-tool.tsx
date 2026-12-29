/// <reference types="vite/client" />
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Menu } from "@base-ui/react/menu";
import {
  Activity,
  BookOpenText,
  Ellipsis,
  FileText,
  Files,
  Globe,
  Info,
  ListChecks,
  MessageCirclePlus,
  MonitorCog,
  Search,
  SquareTerminal,
  X,
} from "lucide-react";
import type { LocalAgentBridge, LocalProject } from "@best/desktop-sdk";
import { browserAddress } from "./sidebar-browser";
import { DevServices } from "./browser-debug";
import styles from "./new-tool.module.css";

const tiles = [
  ["side", "侧边聊天", MessageCirclePlus],
  ["changes", "变更", ListChecks],
  ["terminal", "终端", SquareTerminal],
  ["browser", "页面", Globe],
] as const;

const more = [
  ["files", "文件树", Files],
  ["info", "会话信息", Info],
  ["progress", "执行进度", Activity],
  ["computer", "电脑操作", MonitorCog],
] as const;

type Props = {
  active: boolean;
  disabled: boolean;
  project?: LocalProject;
  canOpenGuide: boolean;
  bridge: LocalAgentBridge;
  open(
    kind:
      | (typeof tiles)[number][0]
      | (typeof more)[number][0]
      | "guide",
    url?: string,
  ): void;
  file(path: string): void;
};

type Target = { kind: "browser" | "file"; value: string };

// Bare source paths can look like host names. Never send a filename to the
// network merely because the project search returned no matches.
const extension =
  /\.(?:[cm]?[jt]sx?|mdx?|markdown|txt|rst|jsonc?|ya?ml|toml|lock|ini|conf|config|env|log|xml|html?|vue|svelte|css|less|s[ac]ss|sql|prisma|graphql|go|rs|py|rb|java|kt|swift|c|cpp|cc|h|hpp|cs|php|sh|bash|zsh|ps1|svg|png|jpe?g|gif|webp|pdf|csv|map|wasm|zip)$/i;
export function toolTarget(raw: string): Target | undefined {
  const value = raw.trim();
  if (!value) return;
  const explicit =
    /^(?:https?:\/\/|www\.|(?:localhost|127(?:\.\d+){3}|\[::1\])(?:[:/?#]|$))/i.test(
      value,
    );
  const url = browserAddress(value);
  if (explicit) return url ? { kind: "browser", value: url } : undefined;
  if (/^(?:[\w+.-]+:|\/\/)/.test(value) || /[?#]/.test(value)) {
    if (url && !/^[\w+.-]+:[^\d]/.test(value))
      return { kind: "browser", value: url };
    return;
  }
  const first = value.split("/", 1)[0];
  if (url && !first.startsWith(".") && !extension.test(first))
    return { kind: "browser", value: url };
  const path = value.replace(/^\.\//, "");
  if (path && path.length <= 256) return { kind: "file", value: path };
}

export function rankedFiles(
  query: string,
  matches: Awaited<ReturnType<LocalAgentBridge["searchContext"]>>,
) {
  const lower = query.toLowerCase();
  function rank(path: string) {
    if (path === query) return 0;
    if (path.toLowerCase() === lower) return 1;
    return path.split("/").at(-1)?.toLowerCase() === lower ? 2 : 3;
  }
  return matches
    .filter((row) => row.kind === "file")
    .map((row) => row.path)
    .sort((a, b) => rank(a) - rank(b));
}

export function NewTool(props: Props) {
  // Switching projects must never carry a query or delayed Enter to the other project.
  return <Launcher key={props.project?.id} {...props} />;
}

function Launcher({
  active,
  project,
  canOpenGuide,
  bridge,
  disabled,
  open,
  file,
}: Props) {
  const [draft, setDraft] = useState("");
  const [result, setResult] = useState<{
    query: string;
    paths: string[];
    failed?: boolean;
  }>();
  const [cursor, setCursor] = useState(0);
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const submit = useRef<string | null>(null);
  const blocked = !active || disabled;
  const target = toolTarget(draft);
  const url = target?.kind === "browser" ? target.value : undefined;
  const query = target?.kind === "file" ? target.value : "";
  const owner = !blocked && project?.authorized ? project.id : undefined;
  const matches =
    owner && query && result?.query === query ? result : undefined;
  const paths = matches?.paths ?? [];
  const loading = !!owner && !!query && !matches;
  const count = url ? 1 : paths.length;
  const selected = Math.min(cursor, Math.max(0, count - 1));
  const receive = useEffectEvent(
    (projectId: string, term: string, paths: string[], failed = false) => {
      if (projectId !== owner || term !== query) return;
      setResult({ query: term, paths, failed });
      if (
        submit.current === term &&
        paths.length &&
        document.activeElement === input.current
      )
        file(paths[0]);
      submit.current = null;
    },
  );
  if (blocked && portal) setPortal(null);
  if (result && (!owner || result.query !== query)) setResult(undefined);
  useEffect(() => {
    if (!owner || !query) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const entries = await bridge.searchContext(owner, query);
        if (!stale) receive(owner, query, rankedFiles(query, entries));
      } catch {
        if (!stale) receive(owner, query, [], true);
      }
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
      if (submit.current === query) submit.current = null;
    };
  }, [owner, query, bridge]);

  function change(value: string) {
    submit.current = null;
    setDraft(value);
    setCursor(0);
    list.current?.scrollTo(0, 0);
  }
  function choose(index: number) {
    if (blocked) return;
    if (url) open("browser", url);
    else if (paths[index]) file(paths[index]);
    else if (loading) submit.current = query;
  }
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || blocked)
      return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) choose(selected);
    } else if (event.key === "Escape" && draft) {
      event.preventDefault();
      event.stopPropagation();
      change("");
    } else if (
      count &&
      (event.key === "ArrowDown" || event.key === "ArrowUp")
    ) {
      event.preventDefault();
      const next =
        (selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count;
      setCursor(next);
      list.current?.children[next]?.scrollIntoView({ block: "nearest" });
    }
  }
  const notice =
    !draft.trim() || count || blocked
      ? ""
      : !target
        ? "请检查文件名或网址。"
        : !owner
          ? "选择并授权项目后即可搜索文件。"
          : loading
            ? "正在搜索文件…"
            : matches?.failed
              ? "暂时无法搜索文件。"
              : "未找到匹配的文件";

  return (
    <section className={styles.root} aria-label="新标签页">
      <div className={styles.launch}>
        <div className={styles.find}>
          <Search aria-hidden />
          <input
            aria-label="搜索文件或输入 URL"
            placeholder="搜索文件或输入 URL"
            autoComplete="off"
            spellCheck={false}
            maxLength={8192}
            ref={input}
            value={draft}
            role="combobox"
            aria-autocomplete="list"
            aria-controls={count ? id : undefined}
            aria-expanded={!!count}
            aria-activedescendant={count ? id + "-" + selected : undefined}
            disabled={blocked}
            onKeyDown={keyDown}
            onBlur={() => {
              submit.current = null;
            }}
            onChange={(event) => change(event.target.value)}
          />
          {draft && (
            <button
              aria-label="清空搜索"
              type="button"
              disabled={blocked}
              onClick={() => {
                change("");
                input.current?.focus();
              }}
            >
              <X aria-hidden />
            </button>
          )}
        </div>
        {!!count && (
          <div
            id={id}
            className={styles.results}
            ref={list}
            role="listbox"
            aria-label="搜索结果"
          >
            {(url ? [url] : paths).map((value, index) => (
              <button
                type="button"
                key={value}
                role="option"
                id={id + "-" + index}
                tabIndex={-1}
                aria-selected={selected === index}
                title={value}
                disabled={blocked}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(index)}
              >
                {url ? <Globe aria-hidden /> : <FileText aria-hidden />}
                <bdi>{value}</bdi>
              </button>
            ))}
          </div>
        )}
        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        <div className={styles.header}>
          打开
          <Menu.Root
            open={!!portal}
            onOpenChange={(next) =>
              setPortal(
                next
                  ? (input.current?.closest<HTMLElement>("[data-desktop]") ??
                      document.body)
                  : null,
              )
            }
          >
            <Menu.Trigger
              type="button"
              title="更多打开方式"
              aria-label="更多打开方式"
              disabled={blocked}
            >
              <Ellipsis aria-hidden />
            </Menu.Trigger>
            <Menu.Portal container={portal}>
              <Menu.Positioner
                align="end"
                sideOffset={5}
                collisionPadding={8}
                className={styles.float}
              >
                <Menu.Popup className={styles.menu} aria-label="更多打开方式">
                  {more.map(([kind, label, Icon]) => (
                    <Menu.Item key={kind} onClick={() => open(kind)}>
                      <Icon aria-hidden />
                      {label}
                    </Menu.Item>
                  ))}
                  {canOpenGuide && owner && (
                    <Menu.Item key="guide" onClick={() => open("guide")}>
                      <BookOpenText aria-hidden />
                      代码导读
                    </Menu.Item>
                  )}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
        <div className={styles.tiles}>
          {tiles.map(([kind, label, Icon]) => (
            <button
              key={kind}
              type="button"
              disabled={blocked}
              onClick={() => open(kind)}
            >
              <Icon aria-hidden />
              {label}
            </button>
          ))}
        </div>
        {project && !draft.trim() && (
          <DevServices
            bridge={bridge}
            projectId={project.id}
            onOpen={(url) => open("browser", url)}
          />
        )}
      </div>
    </section>
  );
}

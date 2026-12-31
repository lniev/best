"use client";

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { parsePatch, type StructuredPatchHunk } from "diff";
import {
  ChevronRight,
  ChevronsDownUp,
  Columns2,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  RefreshCw,
  Rows2,
} from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { escapeSummaryControls as display } from "../../chat/_lib/summary-text";
import { ManagementNotice } from "../management";
import { ToolToolbar } from "../tool-panel";
import styles from "./review.module.css";

type DirectoryListing = {
  entries: readonly { name: string; kind: "directory" | "file" }[];
  truncated?: boolean;
};
type FileTreeProps = {
  title: string;
  load(path: string): Promise<DirectoryListing>;
  onOpen(path: string): void;
  rootPath?: string;
  defaultExpanded?: readonly string[];
  active?: boolean;
  revision?: string | number;
  onRefresh?(): void;
  refreshDisabled?: boolean;
  density?: "compact" | "inherit";
};

// Adapted from Orca 1.4.214 right-sidebar/file-explorer/selection/
// file-explorer-keyboard-navigation.ts and tree/file-explorer-indent.ts.
// MIT, desktop/third-party/orca-LICENSE.txt.
function navigate(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  )
    return;
  const focused = event.target;
  if (!(focused instanceof HTMLButtonElement) || focused.role !== "treeitem") return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="treeitem"]'),
  );
  const index = rows.indexOf(focused);
  if (index < 0) return;
  const expanded = focused.getAttribute("aria-expanded");
  const level = Number(focused.getAttribute("aria-level"));
  const page = Math.max(1, Math.floor(event.currentTarget.clientHeight / focused.offsetHeight));
  let target = index;
  switch (event.key) {
    case "ArrowDown":
      target++;
      break;
    case "ArrowUp":
      target--;
      break;
    case "Home":
      target = 0;
      break;
    case "End":
      target = rows.length - 1;
      break;
    case "PageDown":
      target += page;
      break;
    case "PageUp":
      target -= page;
      break;
    case "ArrowRight":
      if (expanded === "false") focused.click();
      else if (expanded && Number(rows[index + 1]?.getAttribute("aria-level")) > level) target++;
      break;
    case "ArrowLeft":
      if (expanded === "true") focused.click();
      else if (level > 1) {
        while (target > 0 && Number(rows[target].getAttribute("aria-level")) >= level) target--;
      }
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  rows[Math.max(0, Math.min(rows.length - 1, target))].focus();
}

type DirectoryProps = Pick<FileTreeProps, "load" | "onOpen" | "revision"> & {
  path: string;
  depth: number;
  selected?: string;
  expanded: ReadonlySet<string>;
  focus(path?: string): void;
  toggle(path: string): void;
};

function Directory(props: DirectoryProps) {
  const { load, revision, path, depth, selected, focus, onOpen, expanded, toggle } = props;
  const [retry, retryRead] = useState(0);
  const key = JSON.stringify([path, revision, retry]);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    data?: DirectoryListing;
    error?: string;
  }>();
  const read = useEffectEvent(load);
  useEffect(() => {
    let current = true;
    async function list() {
      try {
        const data = await read(path);
        if (current) setSnapshot({ key, data });
      } catch (cause) {
        if (current)
          setSnapshot({
            key,
            error: (cause instanceof Error && cause.message) || "无法读取目录，请重试。",
          });
      }
    }
    void list();
    return () => {
      current = false;
    };
  }, [key, path]);

  const data = snapshot?.key === key ? snapshot.data : undefined;
  const error = snapshot?.key === key ? snapshot.error : undefined;
  // A removed item, a folder turned into a file, or an unreadable subtree
  // must not leave the whole list without a keyboard entry point.
  useLayoutEffect(() => {
    if (!selected || (!data && !error)) return;
    const prefix = path ? path + "/" : "";
    if (!selected.startsWith(prefix)) return;
    const [name, child] = selected.slice(prefix.length).split("/", 2);
    const match = data?.entries.find((entry) => entry.name === name);
    if (!match) focus(depth ? path : undefined);
    else if (child && match.kind !== "directory") focus(prefix + name);
  }, [data, error, depth, focus, path, selected]);

  if (error)
    return (
      <ManagementNotice
        tone="danger"
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => retryRead((n) => n + 1)}>
            重试
          </Button>
        }
      >
        {error}
      </ManagementNotice>
    );
  if (!data)
    return (
      <p className={styles.note} role="status">
        正在读取目录…
      </p>
    );
  if (!data.entries.length && !data.truncated) {
    return (
      <p className={styles.note} style={{ paddingInlineStart: 16 + Math.min(depth, 10) * 12 }}>
        空文件夹
      </p>
    );
  }
  return (
    <ul role="group">
      {data.entries.map(({ name, kind }, index) => {
        const relative = path ? path + "/" + name : name;
        const folder = kind === "directory";
        const open = folder && expanded.has(relative);
        const Icon = folder
          ? open
            ? FolderOpen
            : Folder
          : /\.(?:[cm]?[jt]sx?|json|py|sh|html|css|rs|go|java|sql|c|cpp)$/i.test(name)
            ? FileCode2
            : FileText;
        return (
          <li key={relative} role="none">
            <Button
              variant="ghost"
              type="button"
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={selected === relative}
              aria-expanded={folder ? open : undefined}
              tabIndex={selected === relative || (!selected && !depth && !index) ? 0 : -1}
              className={styles.node}
              title={display(relative)}
              style={{
                paddingInlineStart: `min(calc(var(--ev-space-2) + ${Math.min(depth, 12)} * var(--ev-space-3)), 40%)`,
              }}
              onFocus={() => focus(relative)}
              onClick={() => {
                focus(relative);
                if (folder) toggle(relative);
                else onOpen(relative);
              }}
            >
              <ChevronRight className={styles.caret} aria-hidden />
              <Icon aria-hidden />
              <bdi>{display(name)}</bdi>
            </Button>
            {open && <Directory {...props} path={relative} depth={depth + 1} />}
          </li>
        );
      })}
      {data.truncated && (
        <li role="none" className={styles.note}>
          目录过大，仅显示部分条目。
        </li>
      )}
    </ul>
  );
}

export function FileTreeView({
  rootPath = "",
  title,
  defaultExpanded,
  active = true,
  density = "compact",
  onRefresh,
  refreshDisabled,
  ...props
}: FileTreeProps) {
  const [expanded, setExpanded] = useState(() => new Set(defaultExpanded));
  const [selected, focus] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  function toggle(path: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  return (
    <div className={styles.treeView} data-density={density === "inherit" ? undefined : density}>
      <ToolToolbar
        className={styles.treeHeader}
        density="inherit"
        actions={
          <>
            <IconButton
              type="button"
              title="全部折叠"
              aria-label="全部折叠"
              disabled={!active || !expanded.size}
              onClick={() => {
                focus(undefined);
                setExpanded(new Set());
                root.current?.scrollTo(0, 0);
                root.current
                  ?.querySelector<HTMLButtonElement>('[role="treeitem"]')
                  ?.focus({ preventScroll: true });
              }}
            >
              <ChevronsDownUp aria-hidden />
            </IconButton>
            {onRefresh && (
              <IconButton
                type="button"
                title="刷新文件树"
                aria-label="刷新文件树"
                disabled={!active || refreshDisabled}
                onClick={onRefresh}
              >
                <RefreshCw aria-hidden />
              </IconButton>
            )}
          </>
        }
      >
        <bdi title={display(title)}>{display(title)}</bdi>
      </ToolToolbar>
      <div
        className={styles.tree}
        ref={root}
        role="tree"
        aria-label={rootPath ? "目录内容" : "项目文件"}
        onKeyDown={navigate}
      >
        {active && (
          <Directory
            key={rootPath}
            {...props}
            path={rootPath}
            depth={0}
            selected={selected}
            expanded={expanded}
            focus={focus}
            toggle={toggle}
          />
        )}
      </div>
    </div>
  );
}

type Line = {
  before?: number;
  after?: number;
  text: string;
  noNewline?: boolean;
};
type Pair = { left?: Line; right?: Line };
type Counts = { additions?: number; deletions?: number };

// Orca 1.4.214 right-sidebar/source-control/listing/diff-line-counts.tsx
// and editor/combined-diff/review-controls/combined-diff-toolbar.tsx.
// MIT, desktop/third-party/orca-LICENSE.txt.
export function DiffLineCounts({ additions, deletions }: Counts) {
  if (additions === undefined && deletions === undefined) return null;
  const labels = [
    additions !== undefined && "新增 " + additions + " 行",
    deletions !== undefined && "删除 " + deletions + " 行",
  ].filter(Boolean);
  return (
    <span className={styles.counts}>
      <span className="sr-only">{labels.join("，")}</span>
      {additions !== undefined && (
        <span aria-hidden className={styles.added}>
          +{additions}
        </span>
      )}
      {deletions !== undefined && (
        <span aria-hidden className={styles.deleted}>
          −{deletions}
        </span>
      )}
    </span>
  );
}

export function DiffMode({ split, toggle }: { split: boolean; toggle(): void }) {
  const label = split ? "逐行显示" : "并排显示";
  const Icon = split ? Rows2 : Columns2;
  return (
    <Button
      type="button"
      variant="ghost"
      className={styles.mode}
      title={label}
      aria-label={label}
      onClick={toggle}
    >
      <Icon aria-hidden />
      <span>{split ? "逐行" : "并排"}</span>
    </Button>
  );
}

function parseFiles(patch: string) {
  try {
    const files = parsePatch(patch);
    if (!files.length || files.some((file) => !file.hunks.length)) return null;
    return files.map((file) => {
      let additions = 0;
      let deletions = 0;
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line[0] === "+") additions++;
          if (line[0] === "-") deletions++;
        }
      }
      const path = file.newFileName === "/dev/null" ? file.oldFileName : file.newFileName;
      return { path: path ?? file.oldFileName, hunks: file.hunks, additions, deletions };
    });
  } catch {
    // Preserve metadata-only or unsupported patches as inert text.
    return null;
  }
}

// Per-file callers such as the turn summary should never count a whole
// multi-file attachment against a single path.
export function parseDiff(patch: string) {
  const files = parseFiles(patch);
  if (files?.length !== 1) return null;
  const { hunks, additions, deletions } = files[0];
  return { hunks, additions, deletions };
}

function hunkLines(hunk: StructuredPatchHunk) {
  const lines: Line[] = [];
  let before = hunk.oldStart;
  let after = hunk.newStart;
  for (const raw of hunk.lines) {
    const last = lines.at(-1);
    if (raw[0] === "\\") {
      if (last) last.noNewline = true;
      continue;
    }
    lines.push({
      before: raw[0] !== "+" ? before++ : undefined,
      after: raw[0] !== "-" ? after++ : undefined,
      text: display(raw.slice(1).replace(/\r$/, "")),
    });
  }
  return lines;
}

// Match removed and added lines within one edit only. Each context line
// starts a new pair, even when the previous edit has unequal side lengths.
function align(lines: Line[]) {
  const pairs: Pair[] = [];
  let left = 0;
  let right = 0;
  for (const line of lines) {
    if (line.before !== undefined && line.after !== undefined) {
      pairs.push({ left: line, right: line });
      left = right = pairs.length;
    } else if (line.before !== undefined) {
      (pairs[left++] ??= {}).left = line;
    } else {
      (pairs[right++] ??= {}).right = line;
    }
  }
  return pairs;
}

function Cell({ line, side }: { line?: Line; side?: "left" | "right" }) {
  if (!line) return <div className={styles.blank} aria-hidden />;
  const mark = line.before === undefined ? "+" : line.after === undefined ? "-" : " ";
  return (
    <div className={styles.cell} data-mark={mark}>
      {side !== "right" && <span aria-hidden>{line.before}</span>}
      {side !== "left" && <span aria-hidden>{line.after}</span>}
      <span aria-hidden>{mark}</span>
      {mark !== " " && <b className="sr-only">{mark === "+" ? "新增" : "删除"}</b>}
      <code>
        {line.text}
        {line.noNewline && <em>行末无换行</em>}
      </code>
    </div>
  );
}

function Hunk({ hunk, split }: { hunk: StructuredPatchHunk; split: boolean }) {
  const [limit, show] = useState(400);
  const lines = useMemo(() => hunkLines(hunk), [hunk]);
  const pairs = useMemo(() => (split ? align(lines) : undefined), [split, lines]);
  const length = pairs?.length ?? lines.length;
  const oldStart = hunk.oldLines ? hunk.oldStart : hunk.oldStart - 1;
  const newStart = hunk.newLines ? hunk.newStart : hunk.newStart - 1;
  return (
    <details className={styles.hunk} open>
      <summary>
        @@ -{oldStart},{hunk.oldLines} +{newStart},{hunk.newLines} @@
      </summary>
      <div
        className={styles.code}
        role="region"
        tabIndex={0}
        aria-label={`差异内容，修改前第 ${oldStart} 行，修改后第 ${newStart} 行`}
      >
        {pairs && (
          <div className={styles.pair}>
            <span>修改前</span>
            <span>修改后</span>
          </div>
        )}
        {pairs
          ? pairs.slice(0, limit).map(({ left, right }, index) => (
              <div key={index} className={styles.pair}>
                <Cell line={left} side="left" />
                <Cell line={right} side="right" />
              </div>
            ))
          : lines.slice(0, limit).map((line, index) => <Cell key={index} line={line} />)}
      </div>
      {length > limit && (
        <Button type="button" variant="ghost" onClick={() => show(limit + 400)}>
          继续显示 · 还有 {length - limit} 行
        </Button>
      )}
    </details>
  );
}

function FileHunks({ hunks, split }: { hunks: StructuredPatchHunk[]; split: boolean }) {
  const [limit, show] = useState(40);
  return (
    <>
      {hunks.slice(0, limit).map((hunk, index) => (
        <Hunk key={index} hunk={hunk} split={split} />
      ))}
      {hunks.length > limit && (
        <Button type="button" variant="ghost" onClick={() => show(limit + 40)}>
          显示更多变更段
        </Button>
      )}
    </>
  );
}

export function Patch({
  patch,
  split,
  showCounts = true,
}: {
  patch: string;
  split: boolean;
  showCounts?: boolean;
}) {
  const files = useMemo(() => parseFiles(patch), [patch]);
  const [limit, show] = useState(8);
  if (!patch.trim())
    return (
      <p className={styles.note} role="status">
        当前没有可显示的文本差异。
      </p>
    );
  if (!files)
    return (
      <pre className={styles.raw} tabIndex={0}>
        {display(patch)}
      </pre>
    );
  return (
    <div className={styles.patch} data-split={split}>
      {files.slice(0, limit).map((file, index) => (
        <div key={index}>
          {(showCounts || files.length > 1) && (
            <div className={styles.totals}>
              {files.length > 1 && (
                <bdi>{file.path ? display(file.path) : `文件 ${index + 1}`}</bdi>
              )}
              {showCounts && <DiffLineCounts {...file} />}
            </div>
          )}
          <FileHunks hunks={file.hunks} split={split} />
        </div>
      ))}
      {files.length > limit && (
        <Button type="button" variant="ghost" onClick={() => show(limit + 8)}>
          显示更多文件 · 还有 {files.length - limit} 项
        </Button>
      )}
    </div>
  );
}

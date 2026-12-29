/// <reference types="vite/client" />
import { useRef, useState, type KeyboardEvent } from "react";
import {
  ChevronRight,
  ChevronsDownUp,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
} from "lucide-react";
import { display, useReview, type Open, type ReviewContext } from "./review";
import styles from "./review.module.css";

// Adapted from Orca 1.4.214 right-sidebar/file-explorer/selection/
// file-explorer-keyboard-navigation.ts and tree/file-explorer-indent.ts.
// MIT, desktop/third-party/orca-LICENSE.txt.
function navigate(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const focused = event.target;
  if (!(focused instanceof HTMLButtonElement) || focused.role !== "treeitem")
    return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      '[role="treeitem"]',
    ),
  );
  const index = rows.indexOf(focused);
  if (index < 0) return;
  const expanded = focused.getAttribute("aria-expanded");
  const level = Number(focused.getAttribute("aria-level"));
  const page = Math.max(
    1,
    Math.floor(event.currentTarget.clientHeight / focused.offsetHeight),
  );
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
      else if (
        expanded &&
        Number(rows[index + 1]?.getAttribute("aria-level")) > level
      )
        target++;
      break;
    case "ArrowLeft":
      if (expanded === "true") focused.click();
      else if (level > 1) {
        while (
          target > 0 &&
          Number(rows[target].getAttribute("aria-level")) >= level
        )
          target--;
      }
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  rows[Math.max(0, Math.min(rows.length - 1, target))].focus();
}

type TreeProps = {
  context: Pick<ReviewContext, "project" | "active" | "fileVersion" | "review">;
  revision: number;
  onOpen: Open;
};

type DirectoryProps = TreeProps & {
  path: string;
  depth: number;
  selected: string | undefined;
  expanded: Set<string>;
  focus(path: string): void;
  toggle(path: string): void;
};

function Directory(props: DirectoryProps) {
  const { context, path, depth, expanded, selected, focus, onOpen, toggle } =
    props;
  const [retry, setRetry] = useState(0);
  const { data, error } = useReview(
    context,
    {
      op: "tree",
      projectId: context.project.id,
      path,
    },
    props.revision + retry,
  );
  if (error)
    return (
      <p className={styles.note} role="alert">
        {error}
        <button type="button" onClick={() => setRetry((n) => n + 1)}>
          重试
        </button>
      </p>
    );
  if (!data)
    return (
      <p className={styles.note} role="status">
        正在读取目录…
      </p>
    );
  if (!data.entries.length && !data.truncated)
    return (
      <p className={styles.note} style={{ paddingLeft: 16 + depth * 12 }}>
        空文件夹
      </p>
    );
  return (
    <ul role="group">
      {data.entries.map(({ name, kind }, index) => {
        const relative = path ? path + "/" + name : name;
        const directory = kind === "directory";
        const open = directory && expanded.has(relative);
        const Icon = directory
          ? open
            ? FolderOpen
            : Folder
          : /\.(?:[cm]?[jt]sx?|json|py|sh|html|css|rs|go|java|sql|c|cpp)$/i.test(
                name,
              )
            ? FileCode2
            : FileText;
        return (
          <li key={relative} role="none">
            <button
              type="button"
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={selected === relative}
              aria-expanded={directory ? open : undefined}
              tabIndex={
                selected === relative || (!selected && !depth && !index)
                  ? 0
                  : -1
              }
              className={styles.node}
              title={display(relative)}
              style={{ paddingLeft: 8 + Math.min(12, depth) * 12 }}
              onFocus={() => focus(relative)}
              onClick={() => {
                focus(relative);
                if (directory) toggle(relative);
                else onOpen({ kind: "file", path: relative });
              }}
            >
              <ChevronRight size={13} className={styles.caret} aria-hidden />
              <Icon size={15} aria-hidden />
              <bdi>{display(name)}</bdi>
            </button>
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

export function FileTree({
  rootPath = "",
  ...props
}: TreeProps & { rootPath?: string }) {
  const { project } = props.context;
  const [expanded, setExpanded] = useState(new Set<string>());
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
    <>
      <div className={styles.tools}>
        <strong title={project.name}>{project.alias || project.name}</strong>
        <button
          type="button"
          title="全部折叠"
          aria-label="全部折叠"
          disabled={!expanded.size}
          onClick={() => {
            focus(undefined);
            setExpanded(new Set());
            root.current?.scrollTo(0, 0);
          }}
        >
          <ChevronsDownUp size={15} aria-hidden />
        </button>
      </div>
      <div
        className={styles.tree}
        role="tree"
        aria-label={rootPath ? "目录内容" : "项目文件"}
        ref={root}
        onKeyDown={navigate}
      >
        <Directory
          {...props}
          expanded={expanded}
          toggle={toggle}
          selected={selected}
          focus={focus}
          path={rootPath}
          depth={0}
        />
      </div>
    </>
  );
}

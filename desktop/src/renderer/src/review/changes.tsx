/// <reference types="vite/client" />
import { Fragment, useMemo, useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { ManagementNotice } from "@best/workspace/management";
import type { GitChange, LocalTask } from "@best/desktop-sdk";
import {
  Check,
  ChevronRight,
  Folder,
  List,
  ListTree,
  Maximize2,
  Minus,
  Plus,
  Undo2,
} from "lucide-react";
import { DiffLineCounts, DiffMode, parseDiff, Patch } from "./diff";
import {
  display,
  stageLabels,
  useReview,
  type Open,
  type ReviewContext,
  type ReviewTarget,
} from "./review";
import { changeTarget, findChangeTask, type Change } from "./turn-changes";
import styles from "./review.module.css";

type Local = { task: LocalTask; change: Change };
type Target = Extract<ReviewTarget, { kind: "change" | "diff" }>;
type Row = GitChange | Local;
type View = "list" | "tree";

const status = {
  added: { letter: "A", label: "新增" },
  deleted: { letter: "D", label: "删除" },
  modified: { letter: "M", label: "修改" },
  renamed: { letter: "R", label: "重命名" },
  conflict: { letter: "!", label: "冲突" },
  untracked: { letter: "U", label: "未跟踪" },
};

// Orca 1.4.214 combined-diff-section-identity.ts distinguishes entries by
// area and path. Best also keeps separate writes to the same path distinct.
// MIT, desktop/third-party/orca-LICENSE.txt.
function sectionKey(target: Target) {
  return target.kind === "diff"
    ? target.stage + ":" + target.path
    : target.taskId + ":" + target.changeId;
}

function localChanges({ tasks, project }: ReviewContext): Local[] {
  return tasks
    .filter((task) => task.projectId === project.id)
    .flatMap((task) => task.changes.map((change) => ({ task, change })))
    .reverse();
}

type PatchProps = {
  context: ReviewContext;
  target: Target;
  split: boolean;
  revision: number;
  showCounts: boolean;
};

function GitPatch({
  context,
  target,
  split,
  revision,
  showCounts,
}: PatchProps & {
  target: Extract<Target, { kind: "diff" }>;
}) {
  const { data, error } = useReview(
    context,
    {
      op: "diff",
      path: target.path,
      stage: target.stage,
      projectId: context.project.id,
    },
    revision,
  );
  if (error)
    return (
      <p className={styles.note} role="alert">
        {error}
      </p>
    );
  if (!data)
    return (
      <p className={styles.note} role="status">
        正在读取差异…
      </p>
    );
  return <Patch patch={data.patch} split={split} showCounts={showCounts} />;
}

export function ChangePreview(props: PatchProps) {
  const { context, target, split, revision } = props;
  if (target.kind === "diff") return <GitPatch {...props} target={target} />;
  const task = findChangeTask(context.tasks, context.project.id, target);
  if (!task)
    return (
      <p role="status" className={styles.note}>
        这条变更记录已不可用。
      </p>
    );
  // Show the selected file first, with the other edits from just this turn
  // available in the same tab. No Git status or live file reads are needed.
  const selected = task.changes.find((c) => c.id === target.changeId)!;
  const changes = [selected, ...task.changes.filter((c) => c !== selected)];
  return (
    <section aria-label="本轮文件变更">
      {task.changeNotice && (
        <p className={styles.note} role="status">
          {display(task.changeNotice)}
        </p>
      )}
      {changes.map((change) => (
        <ChangeEntry
          key={change.id}
          item={{ task, change }}
          context={context}
          split={split}
          revision={revision}
          initialOpen={change === selected}
        />
      ))}
    </section>
  );
}

function LocalPatch({
  item: { task, change },
  context,
  split,
}: {
  item: Local;
  context: ReviewContext;
  split: boolean;
}) {
  return (
    <>
      <div className={styles.changeInfo}>
        <time>{new Date(task.createdAt).toLocaleString("zh-CN")}</time>
        {context.project.authorized && change.canUndo && !change.undone ? (
          <Button
            type="button"
            variant="outline"
            disabled={!context.active || context.busy}
            onClick={() => context.undo(task.id, change.id)}
          >
            <Undo2 aria-hidden /> 撤销本次修改
          </Button>
        ) : (
          <span>{change.undone ? "已撤销" : "历史差异 · 只读"}</span>
        )}
      </div>
      <Patch patch={change.diff} split={split} showCounts={false} />
    </>
  );
}

type EntryProps = {
  context: ReviewContext;
  item: GitChange | Local;
  split: boolean;
  revision: number;
  onOpen?: Open;
  initialOpen?: boolean;
};

function ChangeEntry({
  context,
  item,
  split,
  revision,
  onOpen,
  initialOpen = false,
}: EntryProps) {
  const [expanded, setExpanded] = useState(initialOpen);
  const target = targetOf(item);
  const patch = "change" in item ? item.change.diff : undefined;
  const counts = useMemo(() => patch && parseDiff(patch), [patch]);
  const stats: Pick<GitChange, "additions" | "deletions"> =
    "change" in item ? counts || {} : item;
  const title =
    "change" in item
      ? item.change.undone
        ? "已撤销"
        : "Agent 修改"
      : stageLabels[item.stage] + " · " + status[item.status].label;
  const path = target.path;
  const base = path.slice(path.lastIndexOf("/") + 1);
  const previous = "previousPath" in item && item.previousPath;
  const conflict = "status" in item && item.status === "conflict";
  const staged = "stage" in item && item.stage === "staged";
  const action = staged ? "取消暂存" : "暂存文件";
  const projectId = context.project.id;
  return (
    <section className={styles.section}>
      <div className={styles.file}>
        <Button
          type="button"
          variant="ghost"
          className={styles.disclosure}
          title={display(path)}
          aria-label={title + " " + display(path)}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronRight className={styles.caret} size={14} aria-hidden />
          <span>
            <bdi>{display(base)}</bdi>
            <small>
              {title}
              {base !== path && " · " + display(path.slice(0, -base.length))}
            </small>
          </span>
          <DiffLineCounts {...stats} />
        </Button>
        {"stage" in item && !conflict && (
          <IconButton
            type="button"
            title={action}
            aria-label={action + " " + display(path)}
            disabled={context.busy}
            onClick={() =>
              void context.git({
                op: staged ? "unstage" : "stage",
                path,
                projectId,
              })
            }
          >
            {staged ? <Minus aria-hidden /> : <Plus aria-hidden />}
          </IconButton>
        )}
        {onOpen && (
          <IconButton
            type="button"
            title="在标签页中打开差异"
            aria-label={"在标签页中打开差异 " + display(path)}
            onClick={() => onOpen(target)}
          >
            <Maximize2 size={14} aria-hidden />
          </IconButton>
        )}
      </div>
      {conflict && onOpen && (
        <div className={styles.conflict}>
          <Button
            type="button"
            variant="outline"
            title="保留当前分支版本并暂存"
            disabled={context.busy}
            onClick={() =>
              void context.git({
                op: "resolve",
                projectId,
                path,
                choice: "ours",
              })
            }
          >
            用当前版本
          </Button>
          <Button
            type="button"
            variant="outline"
            title="保留合入分支版本并暂存"
            disabled={context.busy}
            onClick={() =>
              void context.git({
                op: "resolve",
                projectId,
                path,
                choice: "theirs",
              })
            }
          >
            用传入版本
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpen({ kind: "file", path })}
          >
            打开文件
          </Button>
          <Button
            type="button"
            variant="outline"
            title="已手工编辑并保存，标记为已解决"
            disabled={context.busy}
            onClick={() =>
              void context.git({
                op: "resolve",
                projectId,
                path,
                choice: "manual",
              })
            }
          >
            标记解决
          </Button>
        </div>
      )}
      {expanded && (
        <>
          {previous && (
            <p className={styles.note}>
              原路径 <bdi>{display(previous)}</bdi>
            </p>
          )}
          {"change" in item ? (
            <LocalPatch item={item} context={context} split={split} />
          ) : (
            <GitPatch
              context={context}
              target={{ kind: "diff", path: item.path, stage: item.stage }}
              revision={revision}
              split={split}
              showCounts={
                stats.additions === undefined || stats.deletions === undefined
              }
            />
          )}
        </>
      )}
    </section>
  );
}

function targetOf(item: GitChange | Local): Target {
  return "change" in item
    ? changeTarget(item.task, item.change)
    : { kind: "diff", stage: item.stage, path: item.path };
}

function pathParts(path: string) {
  const index = path.lastIndexOf("/");
  return index < 0
    ? { dir: "", base: path }
    : { dir: path.slice(0, index + 1), base: path.slice(index + 1) };
}

type TreeFolder = {
  folders: Map<string, TreeFolder>;
  files: { item: Row; base: string }[];
};

type TreeRow =
  | { kind: "folder"; key: string; label: string; depth: number; count: number }
  | { kind: "file"; item: Row; depth: number; base: string };

function isLocal(item: Row): item is Local {
  return "change" in item;
}

function buildTree(items: Row[]): TreeFolder {
  const root: TreeFolder = { folders: new Map(), files: [] };
  for (const item of items) {
    const parts = targetOf(item).path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let child = node.folders.get(part);
      if (!child) {
        child = { folders: new Map(), files: [] };
        node.folders.set(part, child);
      }
      node = child;
    }
    node.files.push({ item, base: parts.at(-1)! });
  }
  return root;
}

function countFiles(node: TreeFolder): number {
  let total = node.files.length;
  for (const child of node.folders.values()) total += countFiles(child);
  return total;
}

function treeRows(
  node: TreeFolder,
  groupKey: string,
  prefix: string,
  depth: number,
  collapsed: ReadonlySet<string>,
  rows: TreeRow[],
) {
  const folders = [...node.folders.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const files = [...node.files].sort((a, b) => a.base.localeCompare(b.base));
  for (const [rawName, rawChild] of folders) {
    // Collapse single-child folder chains into one row.
    let label = rawName;
    let child = rawChild;
    while (!child.files.length && child.folders.size === 1) {
      const [nextName, nextChild] = child.folders.entries().next().value!;
      label += "/" + nextName;
      child = nextChild;
    }
    const folderPath = prefix ? prefix + "/" + rawName : rawName;
    const key = groupKey + ":" + folderPath;
    rows.push({ kind: "folder", key, label, depth, count: countFiles(child) });
    if (!collapsed.has(key))
      treeRows(child, groupKey, folderPath, depth + 1, collapsed, rows);
  }
  for (const file of files)
    rows.push({ kind: "file", item: file.item, depth, base: file.base });
}

function ChangeRow({
  item,
  context,
  revision,
  split,
  expanded,
  onToggle,
  tree,
  depth = 0,
}: {
  item: Row;
  context: ReviewContext;
  revision: number;
  split: boolean;
  expanded: boolean;
  onToggle(): void;
  tree?: boolean;
  depth?: number;
}) {
  const target = targetOf(item);
  const path = target.path;
  const { dir, base } = pathParts(path);
  const local = isLocal(item);
  const patch = local ? item.change.diff : undefined;
  const counts = useMemo(() => (patch ? parseDiff(patch) : undefined), [patch]);
  const stats: Pick<GitChange, "additions" | "deletions"> = local
    ? counts || {}
    : item;
  const meta = local
    ? { letter: "M", label: item.change.undone ? "已撤销" : "Agent 修改" }
    : status[item.status];
  const statusKey = local ? "modified" : item.status;
  const staged = !local && item.stage === "staged";
  const conflict = !local && item.status === "conflict";
  const action = staged ? "取消暂存" : "暂存文件";
  const previous = !local && item.previousPath;
  return (
    <Fragment>
      <div
        className={styles.changeRow}
        data-status={statusKey}
        data-expanded={expanded || undefined}
      >
        <Button
          type="button"
          variant="ghost"
          className={styles.rowMain}
          title={meta.label + " · " + display(path)}
          aria-expanded={expanded}
          onClick={onToggle}
          style={tree ? { paddingLeft: 6 + depth * 14 } : undefined}
        >
          <span className={styles.badge} data-status={statusKey} aria-hidden>
            {meta.letter}
          </span>
          <span className={styles.path} title={display(path)}>
            {tree ? (
              <span className={styles.base}>{display(base)}</span>
            ) : (
              <>
                <span className={styles.dir}>{display(dir)}</span>
                <span className={styles.base}>{display(base)}</span>
              </>
            )}
          </span>
          <DiffLineCounts {...stats} />
        </Button>
        {!local && !conflict && (
          <IconButton
            type="button"
            className={styles.stageAction}
            title={action}
            aria-label={action + " " + display(path)}
            disabled={context.busy}
            onClick={() =>
              void context.git({
                op: staged ? "unstage" : "stage",
                path: item.path,
                projectId: context.project.id,
              })
            }
          >
            {staged ? <Minus aria-hidden /> : <Plus aria-hidden />}
          </IconButton>
        )}
      </div>
      {expanded && (
        <div className={styles.rowDetails}>
          {previous && (
            <p className={styles.note}>
              原路径 <bdi>{display(previous)}</bdi>
            </p>
          )}
          {local ? (
            <LocalPatch item={item} context={context} split={split} />
          ) : (
            <GitPatch
              context={context}
              target={{ kind: "diff", path: item.path, stage: item.stage }}
              revision={revision}
              split={split}
              showCounts={
                stats.additions === undefined || stats.deletions === undefined
              }
            />
          )}
        </div>
      )}
    </Fragment>
  );
}

type ChangeGroup = {
  key: string;
  label: string;
  items: Row[];
  stageable: boolean;
};

function toggleKey(
  previous: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  const next = new Set(previous);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function Changes({
  context,
  revision,
}: {
  context: ReviewContext;
  revision: number;
  onOpen: Open;
  onRefresh?(): void;
  refreshDisabled?: boolean;
}) {
  const { project } = context;
  const canCheckGit = project.authorized && project.kind === "worktree";
  const local = !canCheckGit;
  const summaryReview = context.summaryReview;
  const [view, setView] = useState<View>("list");
  const [split, setSplit] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [collapsedFolders, setCollapsedFolders] = useState<
    ReadonlySet<string>
  >(new Set());
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const { data, error } = useReview(
    { ...context, active: context.active && !local },
    { op: "status", projectId: project.id },
    revision,
  );
  const changes = localChanges(context);
  const localRows = summaryReview
    ? changes.filter(
        ({ task, change }) =>
          task.conversationId === summaryReview.conversationId &&
          !change.undone,
      )
    : changes;
  const groups: ChangeGroup[] = local
    ? [
        {
          key: "local",
          label: summaryReview ? "本会话变更" : "Agent 变更",
          items: localRows,
          stageable: false,
        },
      ]
    : (["staged", "unstaged", "untracked"] as const).flatMap((stage) => {
        const items = (data?.files ?? []).filter(
          (item) => item.stage === stage,
        );
        return items.length
          ? [
              {
                key: stage,
                label: stageLabels[stage],
                items,
                stageable: stage !== "staged",
              },
            ]
          : [];
      });
  const count = local ? localRows.length : (data?.files.length ?? 0);

  async function stageAll(items: Row[]) {
    for (const item of items) {
      if (!("stage" in item) || item.status === "conflict") continue;
      if (item.stage === "staged") continue;
      const ok = await context.git({
        op: "stage",
        path: item.path,
        projectId: project.id,
      });
      if (!ok) break;
    }
  }

  function renderItem(item: Row, tree?: boolean, depth?: number) {
    const target = targetOf(item);
    const key = sectionKey(target);
    return (
      <ChangeRow
        key={key}
        item={item}
        context={context}
        revision={revision}
        split={split}
        expanded={expandedFiles.has(key)}
        onToggle={() =>
          setExpandedFiles((previous) => toggleKey(previous, key))
        }
        tree={tree}
        depth={depth}
      />
    );
  }

  function renderGroupItems(group: ChangeGroup) {
    if (view === "list") return group.items.map((item) => renderItem(item));
    const rows: TreeRow[] = [];
    treeRows(
      buildTree(group.items),
      group.key,
      "",
      0,
      collapsedFolders,
      rows,
    );
    return rows.map((row) => {
      if (row.kind === "file") return renderItem(row.item, true, row.depth);
      const collapsed = collapsedFolders.has(row.key);
      return (
        <Button
          key={row.key}
          type="button"
          variant="ghost"
          className={styles.folderRow}
          aria-expanded={!collapsed}
          style={{ paddingLeft: 8 + row.depth * 14 }}
          onClick={() =>
            setCollapsedFolders((previous) =>
              toggleKey(previous, row.key),
            )
          }
        >
          <ChevronRight className={styles.folderCaret} size={13} aria-hidden />
          <Folder size={14} aria-hidden />
          <span className={styles.folderName} title={display(row.label)}>
            {display(row.label)}
          </span>
          <span className={styles.folderCount}>{row.count}</span>
        </Button>
      );
    });
  }

  function renderBody() {
    if (!local && error)
      return <ManagementNotice tone="danger">{error}</ManagementNotice>;
    if (!local && !data)
      return <ManagementNotice tone="progress">正在读取 Git 变更…</ManagementNotice>;
    if (!local && !data?.git)
      return <ManagementNotice>当前项目没有 Git 工作树。</ManagementNotice>;
    if (!groups.some((group) => group.items.length))
      return (
        <div className={styles.empty} role="status">
          <span className={styles.emptyIcon}>
            <Check size={18} aria-hidden />
          </span>
          <p>工作区干净，无改动</p>
        </div>
      );
    return (
      <>
        {groups.map((group) => {
          if (!group.items.length) return null;
          const collapsed = collapsedGroups.has(group.key);
          return (
            <section
              key={group.key}
              className={styles.changeGroup}
              aria-label={group.label}
            >
              <div className={styles.groupHead}>
                <Button
                  type="button"
                  variant="ghost"
                  className={styles.groupToggle}
                  aria-expanded={!collapsed}
                  onClick={() =>
                    setCollapsedGroups((previous) =>
                      toggleKey(previous, group.key),
                    )
                  }
                >
                  <ChevronRight aria-hidden />
                  <span className={styles.groupName}>{group.label}</span>
                  <span className={styles.groupCount}>
                    {group.items.length}
                  </span>
                </Button>
                {group.stageable && (
                  <IconButton
                    type="button"
                    className={styles.stageAll}
                    title="暂存全部"
                    aria-label={"暂存全部 " + group.label}
                    disabled={context.busy}
                    onClick={() => void stageAll(group.items)}
                  >
                    <Plus aria-hidden />
                  </IconButton>
                )}
              </div>
              {!collapsed && renderGroupItems(group)}
            </section>
          );
        })}
        {!local && data?.truncated && (
          <p className={styles.note}>变更较多，仅列出部分文件。</p>
        )}
      </>
    );
  }

  return (
    <>
      <header className={styles.changesHeader}>
        <span
          className={styles.projectTitle}
          title={display(project.alias || project.name)}
        >
          <Folder aria-hidden />
          <bdi>{display(project.alias || project.name)}</bdi>
        </span>
        <span className={styles.fileCount}>{count} 个文件</span>
        <span className={styles.headerSpacer} />
        <DiffMode split={split} toggle={() => setSplit(!split)} />
        <div className={styles.viewToggle} role="group" aria-label="展示方式">
          <Button
            type="button"
            variant="ghost"
            aria-pressed={view === "list"}
            title="列表"
            onClick={() => setView("list")}
          >
            <List aria-hidden />
            <span>列表</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-pressed={view === "tree"}
            title="树形"
            onClick={() => setView("tree")}
          >
            <ListTree aria-hidden />
            <span>树形</span>
          </Button>
        </div>
      </header>
      <div className={styles.changesBody}>{renderBody()}</div>
    </>
  );
}

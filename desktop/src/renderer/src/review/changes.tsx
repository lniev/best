/// <reference types="vite/client" />
import { useMemo, useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { Textarea } from "@best/ui/textarea";
import {
  ManagementSearch,
  ManagementSelect,
  ManagementNotice,
} from "@best/workspace/management";
import { ToolToolbar } from "@best/workspace/tool-panel";
import type { GitChange, LocalTask } from "@best/desktop-sdk";
import {
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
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
import { getCommitMessageTextareaRows } from "./commit-message-rows";
import styles from "./review.module.css";

type Local = { task: LocalTask; change: Change };
type Target = Extract<ReviewTarget, { kind: "change" | "diff" }>;
type Scope = GitChange["stage"] | "git" | "local" | "conversation";

const status = {
  added: "新增",
  deleted: "删除",
  modified: "修改",
  renamed: "重命名",
  conflict: "冲突",
  untracked: "新文件",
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
      : stageLabels[item.stage] + " · " + status[item.status];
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

export function Changes({
  context,
  revision,
  onOpen,
  onRefresh,
  refreshDisabled,
}: {
  context: ReviewContext;
  revision: number;
  onOpen: Open;
  onRefresh?(): void;
  refreshDisabled?: boolean;
}) {
  const { project } = context;
  const canCheckGit = project.authorized && project.kind === "worktree";
  const summaryReview = context.summaryReview;
  const [filter, setFilter] = useState<Scope>(
    summaryReview ? "conversation" : canCheckGit ? "git" : "local",
  );
  const source = !canCheckGit
    ? filter === "conversation"
      ? "conversation"
      : "local"
    : filter;
  const local = source === "local" || source === "conversation";
  const [split, setSplit] = useState(false);
  const [search, setSearch] = useState("");
  const { data, error } = useReview(
    { ...context, active: context.active && !local },
    { op: "status", projectId: project.id },
    revision,
  );
  const changes = localChanges(context);
  const conversationChanges = summaryReview
    ? changes.filter(
        ({ task, change }) =>
          task.conversationId === summaryReview.conversationId &&
          !change.undone,
      )
    : [];
  const staged =
    data?.files.filter((item) => item.stage === "staged").length ?? 0;
  const conflicts = data?.conflicts ?? 0;
  const rows =
    source === "conversation"
      ? conversationChanges
      : local
        ? changes
        : (data?.files ?? []).filter(
            (item) => source === "git" || item.stage === source,
          );
  const canCommit =
    !context.busy &&
    !!data?.git &&
    !data.truncated &&
    !conflicts &&
    !!(staged || data.merging) &&
    !!context.message.trim();
  function commit() {
    if (canCommit)
      void context.git({
        op: "commit",
        projectId: project.id,
        message: context.message,
      });
  }
  const query = search.trim().toLowerCase();
  const shown = query
    ? rows.filter((item) => targetOf(item).path.toLowerCase().includes(query))
    : rows;
  return (
    <>
      <ToolToolbar
        className={styles.tools}
        actions={
          <>
            <DiffMode split={split} toggle={() => setSplit(!split)} />
            {onRefresh && (
              <IconButton
                type="button"
                title="刷新变更"
                aria-label="刷新变更"
                disabled={refreshDisabled || !canCheckGit}
                onClick={onRefresh}
              >
                <RefreshCw aria-hidden />
              </IconButton>
            )}
          </>
        }
      >
        <ManagementSelect
          value={source}
          aria-label="变更范围"
          onChange={(event) => setFilter(event.target.value as Scope)}
        >
          {canCheckGit && <option value="git">全部 Git 变更</option>}
          {canCheckGit &&
            Object.entries(stageLabels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          {summaryReview && (
            <option value="conversation">
              本会话变更 · {conversationChanges.length}
            </option>
          )}
          <option value="local">Agent 变更 · {changes.length}</option>
        </ManagementSelect>
      </ToolToolbar>
      <div className={styles.search}>
        <ManagementSearch
          label="筛选变更文件"
          maxLength={256}
          value={search}
          onChange={setSearch}
        />
        {(local || data?.git) && <span role="status">{shown.length} 项</span>}
      </div>
      {!local && data?.merging && (
        <div className={styles.mergeInfo}>
          <strong>
            {conflicts
              ? "正在合并 · " + conflicts + " 个冲突"
              : "已解决所有冲突，请提交合并"}
          </strong>
          <Button
            type="button"
            variant="outline"
            disabled={context.busy}
            onClick={() =>
              void context.git({ op: "abortMerge", projectId: project.id })
            }
          >
            取消合并
          </Button>
        </div>
      )}
      <div className={styles.list}>
        <div className={styles.branch}>
          <bdi title={display(project.name)}>
            {display(project.alias || project.name)}
          </bdi>
          {!local && data?.branch && (
            <>
              <GitBranch aria-hidden />
              <bdi title={display(data.branch)}>{display(data.branch)}</bdi>
            </>
          )}
        </div>
        {!local && error ? (
          <ManagementNotice tone="danger">{error}</ManagementNotice>
        ) : !local && !data ? (
          <ManagementNotice tone="progress">
            正在读取 Git 变更…
          </ManagementNotice>
        ) : !local && !data?.git ? (
          <ManagementNotice>当前项目没有 Git 工作树。</ManagementNotice>
        ) : !shown.length ? (
          <ManagementNotice
            actions={
              query && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setSearch("")}
                >
                  清空筛选
                </Button>
              )
            }
          >
            {query ? "没有匹配的变更。" : "暂无变更。"}
          </ManagementNotice>
        ) : (
          shown.map((item) => (
            <ChangeEntry
              key={sectionKey(targetOf(item))}
              item={item}
              context={context}
              split={split}
              revision={revision}
              onOpen={onOpen}
            />
          ))
        )}
        {!local && data?.truncated && (
          <p className={styles.note}>变更较多，仅列出部分文件。</p>
        )}
      </div>
      {!local && data?.git && (
        <div className={styles.commit}>
          <Textarea
            rows={Math.min(5, getCommitMessageTextareaRows(context.message))}
            aria-label="提交说明"
            placeholder={data.merging ? "填写合并提交说明" : "填写提交说明"}
            value={context.message}
            maxLength={4096}
            disabled={context.busy}
            onChange={(e) => context.editMessage(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                (e.metaKey || e.ctrlKey) &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229 &&
                !e.repeat
              ) {
                e.preventDefault();
                commit();
              }
            }}
          />
          <div>
            <span>
              {conflicts ? "请先解决冲突" : "已暂存 " + staged + " 项"}
            </span>
            <Button
              type="button"
              disabled={!canCommit}
              onClick={commit}
              title="仅提交已暂存的修改（⌘ Enter）"
            >
              <GitCommitHorizontal aria-hidden />
              {data.merging ? "完成合并提交" : "提交"}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

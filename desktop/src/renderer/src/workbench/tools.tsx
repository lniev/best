import { Button, IconButton } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { Popover } from "@best/ui/popover";
import {
  Check,
  GitBranch,
  GitMerge,
  Trash2,
  GitFork,
  ListChecks,
  Plus,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import { branchNameSchema } from "@best/contracts";
import type {
  BranchCommand,
  GitCommand,
  BranchList,
  LocalAgentBridge,
  LocalProject,
  LocalSnapshot,
  LocalTask,
} from "@best/desktop-sdk";
import { AgentIcon } from "../agent/management/agent-icon";
import { branchPickerRows } from "./branches";
import styles from "./tools.module.css";

type Props = {
  frame: HTMLElement | null;
  snapshot: LocalSnapshot;
  project?: LocalProject;
  bridge: LocalAgentBridge;
  blocked: boolean;
  dirty: boolean;
  terminal: boolean;
  onChange(command: BranchCommand): Promise<void>;
  onGit(command: GitCommand): Promise<boolean>;
  onSelect(task: LocalTask): Promise<boolean>;
  onStop(taskId: string): void;
};

function reason(value: unknown) {
  const message =
    value instanceof Error ? value.message.replace(/^Error: /, "") : "";
  return message && message.length < 320 && !/[\p{Cc}\p{Cf}]/u.test(message)
    ? message
    : "操作未完成，请刷新分支状态。";
}

export function ProjectTools(props: Props) {
  const { frame, snapshot, project, blocked } = props;
  const [panel, toggle] = useState<"branches" | "jobs">();
  const [label, setLabel] = useState<{ id: string; name: string }>();
  const branchId = useId();
  const jobsId = useId();
  const git = project?.authorized && project.kind === "worktree";
  const tasks = snapshot.tasks
    .filter(
      (t) =>
        t.status === "scheduled" ||
        t.status === "queued" ||
        t.status === "running" ||
        t.status === "waiting",
    )
    .sort(
      (a, b) =>
        Number(b.id === snapshot.approval?.taskId) -
          Number(a.id === snapshot.approval?.taskId) ||
        Number(a.status === "scheduled") - Number(b.status === "scheduled") ||
        b.createdAt - a.createdAt,
    );
  const active = tasks.filter(
    (t) => t.status === "running" || t.status === "waiting",
  ).length;
  const branchPanel = panel === "branches";
  const visible = branchPanel ? git : panel === "jobs" && tasks.length > 0;
  const current = label && label.id === project?.id ? label.name : "分支";
  if (panel && !visible) toggle(undefined);
  return (
    <Popover.Root
      open={!!panel}
      triggerId={panel ? (branchPanel ? branchId : jobsId) : null}
      onOpenChange={(open, details) => {
        toggle(open ? (details.trigger?.id === branchId ? "branches" : "jobs") : undefined);
      }}
    >
      {!!tasks.length && (
        <Popover.Trigger
          render={<Button variant="ghost" size="sm" />}
          id={jobsId}
          aria-label="并行任务"
          title="并行任务"
          className={styles.trigger}
          data-approval={!!snapshot.approval}
          disabled={blocked}
        >
          <ListChecks size={16} />
          {tasks.length}
        </Popover.Trigger>
      )}
      {git && (
        <Popover.Trigger
          render={<Button variant="ghost" size="sm" />}
          id={branchId}
          aria-label="管理分支和工作树"
          title={current + " · 管理分支和工作树"}
          className={styles.trigger}
          disabled={blocked}
        >
          <GitBranch size={15} />
          <bdi>{current}</bdi>
        </Popover.Trigger>
      )}
      {visible && frame && (
        <Popover.Content
          container={frame}
          positioner={{ align: "end", collisionBoundary: frame }}
          initialFocus={branchPanel ? false : undefined}
          className={styles.box}
          aria-label={branchPanel ? "分支与工作树" : "任务列表"}
        >
          <header>
            <strong>{branchPanel ? "分支与工作树" : "并行任务"}</strong>
            <bdi>
              {branchPanel
                ? project?.alias || project?.name
                : "进行中 " + active + " 个"}
            </bdi>
            <IconButton size="sm" aria-label="关闭弹层" onClick={() => toggle(undefined)}>
              <X size={15} />
            </IconButton>
          </header>
          {branchPanel && project ? (
            <Branches
              key={project.id}
              {...props}
              project={project}
              update={(name) => setLabel({ id: project.id, name })}
              close={() => toggle(undefined)}
            />
          ) : (
            <div className={styles.list}>
              {tasks.map((task) => {
                const owner = snapshot.projects.find(
                  (item) => item.id === task.projectId,
                );
                const scheduled = task.status === "scheduled";
                const review = task.id === snapshot.approval?.taskId;
                const status =
                  task.status === "queued"
                    ? "排队中"
                    : scheduled
                      ? "已预约"
                      : review
                        ? snapshot.approval?.questions ? "待回答" : "待确认"
                        : task.status === "waiting"
                          ? "等待确认"
                          : "执行中";
                return (
                  <div
                    className={styles.job}
                    key={task.id}
                    data-waiting={review}
                  >
                    <Button variant="ghost" size="sm"
                      disabled={blocked}
                      onClick={async () => {
                        if (await props.onSelect(task)) toggle(undefined);
                      }}
                    >
                      <AgentIcon agent={task.agentId} size={18} />
                      <span>
                        <bdi>{task.prompt}</bdi>
                        <small>
                          {owner?.alias || owner?.name} ·{" "}
                          {
                            snapshot.agents.find(
                              (item) => item.id === task.agentId,
                            )?.name
                          }
                        </small>
                      </span>
                      <em>{status}</em>
                    </Button>
                    <IconButton variant="outline" size="sm"
                      title={
                        task.status === "queued"
                          ? "取消排队"
                          : scheduled
                            ? "取消预约"
                            : "停止任务"
                      }
                      aria-label={
                        (task.status === "queued"
                          ? "取消排队 "
                          : scheduled
                            ? "取消预约 "
                            : "停止任务 ") + task.prompt
                      }
                      disabled={blocked}
                      onClick={() => props.onStop(task.id)}
                    >
                      <Square size={13} />
                    </IconButton>
                  </div>
                );
              })}
            </div>
          )}
        </Popover.Content>
      )}
    </Popover.Root>
  );
}

function Branches({
  project,
  blocked,
  dirty,
  terminal,
  bridge,
  snapshot,
  update,
  onChange,
  onGit,
  close,
}: Props & {
  project: LocalProject;
  update(name: string): void;
  close(): void;
}) {
  const [data, show] = useState<BranchList>();
  const [query, search] = useState("");
  const [error, warn] = useState("");
  const [waiting, pending] = useState(false);
  const [revision, refresh] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const loaded = useEffectEvent((list: BranchList) => {
    show(list);
    update(list.current ?? "分离 HEAD");
  });
  useEffect(() => {
    let stale = false;
    field.current?.focus();
    void bridge.branches(project.id).then(
      (list) => {
        if (!stale) loaded(list);
      },
      (error) => {
        if (!stale) warn(reason(error));
      },
    );
    return () => {
      stale = true;
    };
  }, [project.id, bridge, revision]);
  const name = query.trim();
  const valid = branchNameSchema.safeParse(name).success;
  const duplicate =
    data?.branches.some((row) => row.name === name) || name === data?.current;
  const active = snapshot.tasks.filter(
    (task) =>
      task.projectId === project.id &&
      ["waiting", "scheduled", "running"].includes(task.status),
  );
  const busy = active.some((task) => task.status !== "scheduled");
  const locked = blocked || waiting || busy || !data;
  const hint = busy
    ? "当前项目有任务正在执行。"
    : dirty
      ? "请先保存或放弃编辑器中的修改，再切换分支。"
      : terminal
        ? "切换分支前请先终止当前项目的终端。"
        : active.length
          ? "切换分支前请先处理当前项目的预约。"
          : data?.dirty
            ? "有未提交的更改。新工作树只包含当前提交。"
            : "";
  async function submit(op: BranchCommand["op"], branch: string) {
    if (locked) return;
    pending(true);
    warn("");
    try {
      await onChange({ op, projectId: project.id, branch });
      if (op !== "createWorktree") update(branch);
      close();
    } catch (error) {
      warn(reason(error));
    } finally {
      pending(false);
    }
  }
  return (
    <>
      <div className={styles.search}>
        <Input
          ref={field}
          aria-label="搜索或新建分支"
          placeholder="搜索或输入新分支名"
          autoComplete="off"
          spellCheck={false}
          maxLength={255}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <IconButton size="sm"
          aria-label="刷新分支列表"
          title="刷新分支列表"
          disabled={waiting}
          onClick={() => {
            warn("");
            show(undefined);
            refresh((n) => n + 1);
          }}
        >
          <RefreshCw size={14} />
        </IconButton>
      </div>
      {data && (
        <>
          <div className={styles.caption}>
            {data.linked ? "独立工作树" : "当前分支"}
            <bdi>{data.current ?? "分离 HEAD"}</bdi>
          </div>
          <div className={styles.list}>
            {branchPickerRows(data, name).map((row) => {
              const current = row.name === data.current;
              return (
                <div key={row.name} className={styles.refRow}>
                  <Button variant="ghost" size="sm"
                    key={row.name}
                    className={styles.row}
                    disabled={locked || !!hint || current || row.checkedOut}
                    title={row.name}
                    aria-label={"切换分支 " + row.name}
                    onClick={() => submit("switchBranch", row.name)}
                  >
                    {current ? <Check size={15} /> : <GitBranch size={15} />}
                    <bdi>{row.name}</bdi>
                    <small>
                      {current
                        ? "当前"
                        : row.checkedOut
                          ? "其他工作树"
                          : "切换"}
                    </small>
                  </Button>
                  {!current && (
                    <Button variant="ghost" size="xs"
                      type="button"
                      disabled={locked || !!hint || !data.current}
                      title={"将 " + row.name + " 合并到 " + data.current}
                      aria-label={"合并分支 " + row.name}
                      onClick={() => {
                        close();
                        void onGit({
                          op: "merge",
                          projectId: project.id,
                          branch: row.name,
                        });
                      }}
                    >
                      <GitMerge size={14} />
                      合并
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
          {hint && <p>{hint}</p>}
          {name && (!valid || duplicate) && (
            <p>
              {duplicate
                ? "同名分支已存在，请选择分支或修改名称。"
                : "请输入有效的 Git 分支名。"}
            </p>
          )}
          <footer>
            <Button variant="outline" size="sm"
              disabled={locked || !valid || duplicate || !!hint}
              onClick={() => submit("createBranch", name)}
            >
              <Plus size={15} />
              新建并切换
            </Button>
            <Button size="sm"
              disabled={locked || !valid || duplicate}
              onClick={() => submit("createWorktree", name)}
            >
              <GitFork size={15} />
              新建工作树
            </Button>
          </footer>
          {data.linked && (
            <Button variant="destructive" size="sm"
              type="button"
              className={styles.recycle}
              disabled={locked || !!hint}
              title="仅回收干净工作树，保留 Git 分支与提交"
              onClick={() => {
                close();
                void onGit({ op: "recycle", projectId: project.id });
              }}
            >
              <Trash2 size={14} />
              回收独立工作树
            </Button>
          )}
        </>
      )}
      {!data && !error && <p>读取分支中…</p>}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </>
  );
}

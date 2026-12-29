import { useMemo, useState } from "react";
import { GitBranch } from "lucide-react";
import type { LocalBranch, LocalSnapshot, LocalTask } from "@best/contracts";
import { taskMessages } from "../../../shared/task-parts";
import { readablePartText } from "./part-text";
import { branchHead, inheritedTurns, latestForkPoint, isAnswered as isAnsweredTask } from "./branch-state";
import styles from "./branch-history.module.css";

export interface BranchHistoryProps {
  snapshot: LocalSnapshot;
  conversationId?: string;
  disabled: boolean;
  onOpen: (id: string) => void;
  onSync: (id: string) => void;
  side?: boolean;
}

interface TurnEntry {
  task: LocalTask;
  index: number;
}

const PAGE_SIZE = 10;

function cleanText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function findBranch(
  snapshot: Pick<LocalSnapshot, "branches">,
  conversationId?: string,
): LocalBranch | undefined {
  if (!conversationId) return undefined;
  return snapshot.branches?.find((item) => item.id === conversationId);
}

function parentTitle(
  snapshot: Pick<LocalSnapshot, "tasks" | "branches">,
  branch: LocalBranch,
): string {
  const head = branchHead(snapshot, branch.parentConversationId);
  if (head) {
    const prompt = cleanText(head.prompt);
    if (prompt.length > 0)
      return prompt.length > 40 ? `${prompt.slice(0, 40)}…` : prompt;
  }
  return "新会话";
}

function branchIsBusy(
  snapshot: Pick<LocalSnapshot, "tasks">,
  conversationId: string,
): boolean {
  return snapshot.tasks.some(
    (task) =>
      task.conversationId === conversationId &&
      (task.status === "queued" ||
        task.status === "scheduled" ||
        task.status === "running" ||
        task.status === "waiting"),
  );
}

function pendingCount(
  snapshot: Pick<LocalSnapshot, "tasks">,
  branch: LocalBranch,
): number {
  const latest = latestForkPoint(snapshot, branch.parentConversationId);
  if (!latest) return 0;
  if (latest.id === branch.throughTaskId) return 0;
  if (branch.ancestorTaskIds.includes(latest.id)) return 0;

  const stops = new Set([...branch.ancestorTaskIds, branch.throughTaskId]);
  const parentTasks = snapshot.tasks.filter(
    (task) =>
      task.conversationId === branch.parentConversationId &&
      isAnsweredTask(task),
  );

  const afterStop = parentTasks.findIndex((task) => stops.has(task.id));
  const fresh = parentTasks
    .slice(afterStop + 1)
    .filter((task) => !stops.has(task.id));
  return fresh.length;
}

export function BranchHistory({
  snapshot,
  conversationId,
  disabled,
  onOpen,
  onSync,
  side,
}: BranchHistoryProps) {
  const [expanded, setExpanded] = useState(false);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const branch = findBranch(snapshot, conversationId);
  const turns = useMemo<TurnEntry[]>(() => {
    if (!branch) return [];
    return inheritedTurns(snapshot, branch).map((task, index) => ({
      task,
      index,
    }));
  }, [snapshot, branch]);

  if (!branch) return null;
  if (!snapshot.projects.some((p) => p.id === branch.projectId && p.authorized))
    return <p className={styles.notice}>重新授权项目后可查看继承的问答。</p>;

  const parent = parentTitle(snapshot, branch);
  const isSide = branch.kind === "side";
  const busy = branchIsBusy(snapshot, branch.id);
  const pending = isSide ? pendingCount(snapshot, branch) : 0;
  const canSync = pending > 0 && !disabled && !busy;

  const visibleTurns = expanded
    ? turns.slice(Math.max(0, turns.length - visibleCount))
    : [];
  const hiddenCount = expanded
    ? Math.max(0, turns.length - visibleTurns.length)
    : 0;

  function open(id: string): void {
    if (disabled) return;
    onOpen(id);
  }

  return (
    <div className={styles.root}>
      <div className={styles.divider}>
        <GitBranch size={14} aria-hidden="true" />
        <span className={styles.meta}>
          {isSide ? `侧边协作 · ${parent}` : `已从「${parent}」开启分支`}
        </span>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.link}
            disabled={disabled}
            onClick={() => open(branch.parentConversationId)}
          >
            返回父会话
          </button>
          {side ? (
            <button
              type="button"
              className={styles.link}
              disabled={disabled}
              onClick={() => open(branch.id)}
            >
              在主区打开
            </button>
          ) : null}
        </div>
      </div>

      {!disabled && turns.length > 0 ? (
        <details
          className={styles.history}
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary className={styles.meta}>继承的问答 · {turns.length}</summary>
          {expanded ? (
            <div className={styles.history}>
              {visibleTurns.map(({ task, index }) => (
                <div key={task.id} className={styles.history}>
                  <div className={styles.meta}>第 {index + 1} 轮</div>
                  {taskMessages(task).map((message) => {
                    const text = cleanText(readablePartText(message));
                    return text ? (
                      <pre key={message.id} className={message.role === "user" ? styles.question : styles.answer}>
                        {text}
                      </pre>
                    ) : null;
                  })}
                </div>
              ))}
              {hiddenCount > 0 ? (
                <button
                  type="button"
                  className={styles.link}
                  onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                >
                  查看更多（剩余 {hiddenCount} 条）
                </button>
              ) : null}
            </div>
          ) : null}
        </details>
      ) : null}

      {isSide && pending > 0 ? (
        <div className={styles.notice} role="status">
          <span>
            父会话有更新，新增 {pending} 条已完成问答。
            {busy ? "当前分支正在运行，完成后再同步。" : ""}
          </span>
          <button
            type="button"
            className={styles.link}
            disabled={!canSync}
            onClick={() => onSync(branch.id)}
          >
            同步最新进展
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default BranchHistory;

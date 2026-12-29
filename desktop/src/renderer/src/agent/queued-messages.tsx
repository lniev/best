/// <reference types="vite/client" />
import type { LocalTask } from "@best/desktop-sdk";
import { X } from "lucide-react";
import { display } from "../review/review";
import styles from "./queued-messages.module.css";

// Keep queue management out of the transcript without deleting task history.
export function chatTurns(turns: LocalTask[]) {
  return turns.filter((task) => {
    if (task.status === "queued") return false;
    const cancelledBeforeStart =
      task.status === "cancelled" &&
      task.scheduledAt === undefined &&
      task.events.length === 0 &&
      task.changes.length === 0;
    return !cancelledBeforeStart;
  });
}

export function QueuedMessages({
  tasks,
  disabled,
  cancel,
}: {
  tasks: LocalTask[];
  disabled: boolean;
  cancel(taskId: string): void;
}) {
  const queued = tasks.filter((task) => task.status === "queued");
  if (!queued.length) return null;

  return (
    <section className={styles.queue} aria-label="待发送消息">
      <div className={styles.heading} role="status">
        <strong>排队中 · {queued.length}</strong>
        <span>当前任务完成后按顺序发送</span>
      </div>
      <ol className={styles.items}>
        {queued.map((task, index) => {
          const text = display(task.prompt.trim());
          const count = task.context?.length ?? 0;
          return (
            <li key={task.id} className={styles.item}>
              <bdi title={text}>{text || "附加内容"}</bdi>
              {count > 0 && <span>{count} 项上下文</span>}
              <button
                type="button"
                title="移出队列"
                aria-label={`移出队列，第 ${index + 1} 条`}
                disabled={disabled}
                onClick={() => cancel(task.id)}
              >
                <X size={14} aria-hidden />
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

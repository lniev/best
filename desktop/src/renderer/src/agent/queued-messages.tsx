/// <reference types="vite/client" />
import type { LocalTask } from "@best/desktop-sdk";
import { ChatQueue } from "@best/workspace/chat-queue";
import { display } from "../review/review";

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
  return (
    <ChatQueue
      items={queued.map(task => ({
        id: task.id,
        text: display(task.prompt.trim()),
        detail: task.context?.length ? `${task.context.length} 项上下文` : undefined,
      }))}
      disabled={disabled}
      cancel={cancel}
    />
  );
}

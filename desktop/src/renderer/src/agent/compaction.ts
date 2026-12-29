import type { LocalTask } from "@best/desktop-sdk";

type Event = LocalTask["events"][number];

export function isCompaction(event: Event) {
  return event.kind === "compact" || event.activity?.action === "compact";
}

// Preserve only provider-reported before/after counts. In particular, the
// new window can be larger. These figures are never consumption counters.
export function compactedLabel(text: string) {
  if (text === "压缩完成") return "上下文已压缩";
  return /^上下文已压缩(?: · \d+(?:,\d{3})* → \d+(?:,\d{3})* Token)?$/.test(
    text,
  )
    ? text
    : undefined;
}

export function finishedCompaction(task: LocalTask) {
  if (task.compact) {
    if (["failed", "cancelled", "interrupted"].includes(task.status))
      return false;
    if (task.status === "completed" && !task.events.some(isCompaction))
      return true;
  }
  return task.events.some(
    (event) =>
      isCompaction(event) &&
      (event.activity
        ? event.activity.state === "completed"
        : !!compactedLabel(event.text)),
  );
}

export function compactionState(task: LocalTask) {
  const last = task.events.findLast(isCompaction)?.activity?.state;
  if (task.status === "cancelled" || last === "cancelled") return "cancelled";
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "failed" || last === "failed") return "failed";
  if (finishedCompaction(task)) return "completed";
  if (task.status === "completed") return "interrupted";
  return task.status === "running" ? "running" : "pending";
}

export function compacting(task: LocalTask) {
  if (task.status !== "running" && task.status !== "waiting") return false;
  const last = task.events.findLast(isCompaction);
  if (!last) return !!task.compact;
  if (!last.activity) return last.text === "正在压缩上下文";
  return last.activity.state === "running" || last.activity.state === "pending";
}

import type { MessagePart } from "@best/contracts";

// Display data only. A child id lets the view follow updates, never control
// the provider's session or open a local file.
export type SubagentItem = {
  id: string;
  title: string;
  status: Extract<MessagePart, { type: "tool" }>["status"];
  name?: string;
  provider?: string;
  model?: string;
  task?: string;
  result?: string;
  error?: string;
  stages?: readonly string[];
  restricted?: boolean;
  duration?: string;
  startedAt?: number;
  finishedAt?: number;
};

export const statusLabels = {
  pending: "等待中",
  running: "进行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已停止",
  denied: "已拒绝",
  interrupted: "已中断",
} satisfies Record<SubagentItem["status"], string>;

export function subagentTitle(task: string | undefined, fallback: string) {
  const text = task?.trim().split(/[\r\n。！？；]|[.!?;]\s+/u, 1)[0]
    .replace(/^(?:#+\s+|[-*]\s+|\d+[.)、]\s*)/, "")
    .replace(/^(?:任务|目标|职责|任务描述|Task)\s*[:：]\s*/iu, "")
    .replace(/^(?:请你负责|请负责|你负责|请帮我|请)\s*/u, "")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return fallback;
  const firstClause = text.split(/[，,]/u, 1)[0].trim();
  const chars = Array.from(firstClause.length >= 6 ? firstClause : text);
  return chars.length > 42 ? chars.slice(0, 41).join("") + "…" : chars.join("");
}

export function inProgress(item: SubagentItem) {
  return item.status === "pending" || item.status === "running";
}

export function summarizeSubagents(items: readonly SubagentItem[]) {
  const counts = new Map<SubagentItem["status"], number>();
  for (const item of items)
    counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const active = items.some(inProgress);
  const problem = items.some((item) => !inProgress(item) && item.status !== "completed");
  const phase = problem ? "problem" : active ? "active" : "complete";
  const breakdown = (Object.keys(statusLabels) as SubagentItem["status"][])
    .filter((state) => counts.has(state))
    .map((state) => ({ state, text: `${counts.get(state)} ${statusLabels[state]}` }));
  const totals = breakdown.map(({ text }) => text).join(" · ");
  return { phase, totals, breakdown, expanded: problem || (active && items.length > 1) };
}

export function elapsedLabel(start?: number, end?: number) {
  if (start === undefined || end === undefined || end < start) return;
  const seconds = Math.floor((end - start) / 1000);
  if (seconds < 1) return "< 1 秒";
  if (seconds < 60) return seconds + " 秒";
  const rest = seconds % 60;
  return Math.floor(seconds / 60) + " 分" + (rest ? " " + rest + " 秒" : "");
}

export function itemDuration(item: SubagentItem, now?: number) {
  return item.duration ?? elapsedLabel(item.startedAt, inProgress(item) ? now : item.finishedAt);
}

// Parallel work overlaps. Only report a group duration if every interval
// is known; summing the durations would overstate elapsed time.
export function groupDuration(items: readonly SubagentItem[], now?: number) {
  if (items.length === 1) return itemDuration(items[0], now);
  let first = Infinity;
  let last = -Infinity;
  for (const item of items) {
    const end = inProgress(item) ? now : item.finishedAt;
    if (item.startedAt === undefined || end === undefined || end < item.startedAt) return;
    first = Math.min(first, item.startedAt);
    last = Math.max(last, end);
  }
  return elapsedLabel(first, last);
}

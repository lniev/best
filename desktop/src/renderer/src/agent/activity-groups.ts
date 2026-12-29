import type { LocalTask } from "@best/desktop-sdk";
import { compactedLabel } from "./compaction";

type Event = LocalTask["events"][number];
type Activity = NonNullable<Event["activity"]>;
type Action =
  Exclude<Activity["action"], "dispatch" | "model-wait" | "image-generation">;

export const actionLabels = {
  read: "读取文件",
  search: "搜索",
  list: "查看目录",
  command: "执行命令",
  edit: "修改文件",
  tool: "调用工具",
  compact: "压缩上下文",
  diff: "文件差异",
  summary: "思考摘要",
} satisfies Record<Action, string>;

export type ExecutionStep = {
  seq: number;
  action: Action;
  state?: Activity["state"] | "interrupted";
  startedAt?: number;
  finishedAt?: number;
  title: string;
  command?: boolean;
  output?: string;
  note?: string;
};

export function isCommand(step: ExecutionStep) {
  // A shell command may have been classified as a search, list or read.
  return step.command === true || step.action === "command";
}

type Group = {
  kind: "activity";
  seq: number;
  steps: ExecutionStep[];
  executionImageIds?: string[];
  generated?: boolean;
};
type Block =
  Group | { kind: "answer" | "steer" | "error"; seq: number; text: string };
type Task = Pick<LocalTask, "agentId" | "events" | "status" | "changeNotice"> &
  Partial<Pick<LocalTask, "changes">>;

function legacyAction({ kind, text }: Event): Action {
  switch (kind) {
    case "command":
    case "compact":
    case "summary":
      return kind;
    case "output":
      return "command";
    case "file":
      return text === "本轮文件差异" ? "diff" : "edit";
    default:
      if (text.startsWith("读取 ") || text === "使用工具 · Read") return "read";
      if (text.startsWith("搜索 ") || text === "使用工具 · Grep")
        return "search";
      return "tool";
  }
}

const exitCode = /^退出码 (-?\d+)$/;
const toolStatus = /^工具 · (pending|in_progress|completed|failed|cancelled)$/;
const fileResult =
  /^(已修改文件|文件修改失败|文件修改未获授权|文件变更)( · |$)/;

function update(step: ExecutionStep, event: Event) {
  const { kind, text, activity } = event;
  if (activity) step.state = activity.state;
  if (activity?.action === "summary") {
    step.startedAt ??= activity.startedAt;
    step.finishedAt = activity.finishedAt;
    if (kind === "summary") step.title += text;
    return;
  }
  if (kind === "output") {
    step.output = (step.output ?? "") + text;
  } else if (kind === "summary") {
    step.title += text;
  } else if (
    kind === "progress" &&
    (exitCode.test(text) ||
      [
        "命令执行失败",
        "命令未获授权",
        "命令已取消",
        "命令执行完成",
        "已完成",
      ].includes(text))
  ) {
    if (text !== "已完成" && text !== "命令执行完成") step.note = text;
    if (!activity)
      step.state =
        text === "退出码 0"
          ? "completed"
          : text === "命令未获授权"
            ? "cancelled"
            : "failed";
  } else if (
    kind === "progress" &&
    step.title &&
    (activity?.state === "failed" || activity?.state === "cancelled") &&
    text !== step.title
  ) {
    step.note = text;
  } else {
    // A turn diff is a replacement snapshot, even when delivered in chunks.
    if (step.action === "diff") step.output = undefined;
    if (kind === "command") step.command = true;
    if (kind === "compact" && !activity) {
      if (compactedLabel(text)) step.state = "completed";
      else if (text === "正在压缩上下文") step.state = "running";
      else if (text === "上下文压缩失败") step.state = "failed";
      else if (text === "已取消上下文压缩") step.state = "cancelled";
    }
    if (kind === "file" && !activity && fileResult.test(text))
      step.state = text.startsWith("文件修改") ? "failed" : "completed";
    step.title = text;
  }
}

// Journals predating activity IDs can only correlate adjacent, known wire
// formats. Never deduplicate two independent calls based on their title.
function legacyUpdate(last: ExecutionStep | undefined, event: Event) {
  const { kind, text } = event;
  if (kind === "progress") {
    const status = toolStatus.exec(text)?.[1];
    if (status) {
      if (
        last &&
        last.action !== "summary" &&
        last.action !== "diff" &&
        (!last.state || last.state === "running" || last.state === "pending")
      )
        last.state =
          status === "in_progress" ? "running" : (status as Activity["state"]);
      return true;
    }
  }
  if (!last) return false;
  if (
    (kind === "summary" && last.action === "summary") ||
    (kind === "output" &&
      (last.action === "command" || last.action === "diff")) ||
    (kind === "progress" &&
      last.action === "command" &&
      (exitCode.test(text) ||
        text === "命令执行失败" ||
        text === "命令未获授权")) ||
    (kind === "compact" &&
      last.action === "compact" &&
      (!!compactedLabel(text) ||
        text === "上下文压缩失败" ||
        text === "已取消上下文压缩")) ||
    (kind === "file" &&
      last.title.startsWith("正在修改文件") &&
      fileResult.test(text))
  ) {
    update(last, event);
    return true;
  }
  return false;
}

export function transcriptBlocks({
  agentId,
  events,
  status,
  changes,
  changeNotice,
}: Task) {
  const hasPatchCard =
    !changeNotice &&
    !!changes?.length &&
    changes.every((change) => !!change.diff);
  const blocks: Block[] = [];
  let generated: Group | undefined;
  const calls = new Map<string, ExecutionStep>();
  for (const event of events) {
    if (event.activity?.subagent) continue;
    const { seq, kind, text, activity } = event;
    const previous = blocks.at(-1);
    if (kind === "answer" || kind === "steer" || kind === "error") {
      if (kind === "answer" && previous?.kind === "answer")
        previous.text += text;
      else blocks.push({ kind, seq, text });
      continue;
    }
    if (
      kind === "progress" &&
      !activity &&
      event.executionImageIds?.length
    ) {
      if (text === "已生成图片") {
        generated ??= { kind: "activity", seq, steps: [], generated: true };
        generated.executionImageIds = [
          ...new Set([...(generated.executionImageIds ?? []), ...event.executionImageIds]),
        ];
        continue;
      }
      // Image progress never becomes a step; it joins the current block across
      // interleaved tool steps within the same text-separated segment.
      const group = previous?.kind === "activity" ? previous : undefined;
      const target: Group = group ?? { kind: "activity", seq, steps: [] };
      const ids = target.executionImageIds ?? [];
      for (const id of event.executionImageIds) if (!ids.includes(id)) ids.push(id);
      target.executionImageIds = ids;
      if (!group) blocks.push(target);
      continue;
    }
    const action = activity?.action ?? legacyAction(event);
    if (action === "dispatch" || action === "model-wait" || action === "image-generation") continue;
    // Retain the raw provider diff in partial or historical turns without a full card.
    if (hasPatchCard && activity?.action === "diff") continue;
    if (
      !activity &&
      kind === "progress" &&
      ((seq === 1 && text.includes(" · ") && !toolStatus.test(text)) ||
        (agentId === "best-local" && /^正在等待 .+ 的回答$/.test(text)))
    )
      continue;

    // Apply updates at the first occurrence, including interleaved streams.
    // New steps never move across an answer, supplement or error.
    const existing = activity && calls.get(activity.id);
    const group = previous?.kind === "activity" ? previous : undefined;
    if (existing) {
      existing.action = action;
      update(existing, event);
      continue;
    }
    if (action === "summary" && kind !== "summary") continue;
    if (!activity && legacyUpdate(group?.steps.at(-1), event)) continue;
    const step: ExecutionStep = { seq, action, title: "" };
    update(step, event);
    if (activity) calls.set(activity.id, step);
    if (group) group.steps.push(step);
    else blocks.push({ kind: "activity", seq, steps: [step] });
  }

  // An interrupted turn may have no final tool notification. Never leave a
  // spinner running after reload or infer a successful exit from a lost stream.
  if (status !== "running" && status !== "waiting") {
    for (const block of blocks) {
      if (block.kind !== "activity") continue;
      for (const step of block.steps) {
        if (step.state === "pending" || step.state === "running")
          step.state =
            status === "cancelled"
              ? "cancelled"
              : status === "completed"
                ? undefined
                : "interrupted";
      }
    }
  }
  if (generated) blocks.push(generated);
  return blocks;
}

import type { LocalTask } from "@best/desktop-sdk";
import { AUTO_COMPACT_PERCENT } from "@best/contracts";
import type {
  Command,
  ContextUsagePopoverProps,
} from "@best/workspace/context";
import { CircleFadingArrowUp, Gauge, ToggleLeft } from "lucide-react";
import type { Action } from "./client";
import { compacting, finishedCompaction } from "./compaction";
import type { resolveSelection } from "./selection";
import type { Permission } from "./permissions";

const contextCommand = /^\/(usage|compact|auto-compact)$/i;

// Both the composer and inspector pass only the selected conversation's agent.
// A queued prompt hasn't affected the thread. A completed compaction has, even
// if the agent never sent a replacement window for the selected model.
export function contextReading(
  agentTurns: readonly LocalTask[],
  modelId: string | undefined,
) {
  let stale = false;
  let compressed = false;
  for (let index = agentTurns.length - 1; index >= 0; index--) {
    const task = agentTurns[index];
    if (task.status === "queued" || task.status === "scheduled") continue;
    if (task.modelId === modelId && task.usage) {
      if (!compressed)
        return {
          usage: task.usage,
          stale,
          compressed: finishedCompaction(task),
        };
      // A pre-compaction session counter remains a useful last reading. Its
      // window, output speed and any per-turn numbers no longer apply.
      const { scope, total, input, output, cached, reasoning } = task.usage;
      if (scope === "turn" || total === undefined) return { compressed };
      return {
        compressed,
        stale: true,
        usage: { scope, total, input, output, cached, reasoning },
      };
    }
    if (!compressed && finishedCompaction(task)) compressed = true;
    if (
      task.compact ||
      (task.status !== "cancelled" && task.status !== "interrupted")
    )
      stale = true;
  }
  return compressed ? { compressed } : {};
}

type ContextSelection = Pick<
  ReturnType<typeof resolveSelection>,
  | "agent"
  | "model"
  | "agentTurns"
  | "pending"
  | "unavailable"
  | "running"
> & { displayModelId?: string };

export function contextControls(
  {
    agent,
    model,
    displayModelId,
    agentTurns,
    pending,
    unavailable,
    running,
  }: ContextSelection,
  {
    permission,
    disabled,
    threadReason,
    authorized,
    side,
    show,
    send,
  }: {
    permission: Permission;
    disabled: boolean;
    threadReason?: string;
    authorized: boolean;
    side?: boolean;
    show(): void;
    send(action: Action): void;
  },
) {
  const own = agentTurns.filter((task) => !task.relocated && task.agentId === agent?.id);
  const readingId = model?.id ?? displayModelId;
  const measuring = !!running && running.agentId === agent?.id && running.modelId === readingId && !running.compact;
  const popover: ContextUsagePopoverProps = {
    ...contextReading(own, readingId),
    measuring,
    liveOutputRate: measuring
      ? running.status === "waiting" ? { phase: "approval" } : running.liveOutputRate ?? { phase: "waiting" }
      : undefined,
    side,
  };
  // Older Kimi records used end-to-end duration, including approval waits.
  // Never present that number as a measured generation rate.
  if (agent?.id === "kimi" && popover.usage?.tokensPerSecond && !popover.usage.speedSource) {
    popover.usage = { ...popover.usage, tokensPerSecond: undefined };
  }
  const last = own.at(-1);
  if (agent?.id === "kimi" && authorized && !pending && !disabled &&
    last?.status === "completed" && last.modelId === model?.id &&
    !last.compact && !last.resumeIssue && last.usage?.scope === "session" &&
    (last.usage.cached === undefined || last.usage.speedSource !== "decode")) {
    popover.onReadUsage = () => send({ op: "refreshKimiUsage", taskId: last.id });
  }
  const commands: Command[] = [
    {
      name: "usage",
      icon: Gauge,
      label: "上下文用量",
      description: "查看上下文余量、Token 消耗和输出速度",
      run: show,
    },
  ];
  if (
    agent?.id === "codex" ||
    (agent?.id === "kimi" && agent.autoCompact !== undefined)
  ) {
    const previous = own.findLast(
      (task) => !task.compact && task.status === "completed",
    );
    const resumeIssue = own.find((task) => task.resumeIssue)?.resumeIssue;
    popover.compacting = running?.agentId === agent.id && compacting(running);
    if (!authorized) popover.compactDisabledReason = "请先授权项目目录。";
    else if (threadReason) popover.compactDisabledReason = threadReason;
    else if (unavailable) popover.compactDisabledReason = unavailable;
    else if (
      !agent.available ||
      agent.enabled === false ||
      !agent.resume ||
      resumeIssue
    )
      popover.compactDisabledReason =
        resumeIssue ?? "当前 Agent 无法续接原会话。";
    else if (pending || running)
      popover.compactDisabledReason = "请等待本会话的任务全部结束。";
    else if (!previous)
      popover.compactDisabledReason = "完成一轮对话后即可压缩。";
    else if (disabled || !model)
      popover.compactDisabledReason = "暂时无法压缩。";
    else
      popover.compact = () =>
        send({
          op: "start",
          agentId: agent.id,
          taskId: crypto.randomUUID(),
          projectId: previous.projectId,
          conversationId: previous.conversationId,
          modelId: previous.modelId,
          compact: true,
          ...(side && { side: true }),
          permission:
            permission === "read-only" ? "read-only" : "workspace-write",
          prompt: "压缩上下文",
        });
    // The picker matches substrings. /compact must never toggle /auto-compact,
    // even while compression is unavailable.
    if (!threadReason) commands.push({
      name: "compact",
      icon: CircleFadingArrowUp,
      label: "立即压缩上下文",
      description:
        popover.compactDisabledReason ?? "在原线程压缩，保留当前草稿",
      run: popover.compact ?? show,
    });
  }
  const autoCompact = agent?.autoCompact;
  if (agent && autoCompact !== undefined) {
    popover.autoCompact = autoCompact;
    if (
      !disabled &&
      !threadReason &&
      authorized &&
      agent.available &&
      agent.resume &&
      agent.enabled !== false
    ) {
      const toggle = (enabled: boolean) =>
        send({ op: "setAutoCompact", agentId: agent.id, enabled });
      popover.setAutoCompact = toggle;
      commands.push({
        name: "auto-compact",
        icon: ToggleLeft,
        label: autoCompact ? "关闭自动压缩" : "开启自动压缩",
        description: "上下文用量达到 " + AUTO_COMPACT_PERCENT + "% 时自动压缩",
        run: () => toggle(!autoCompact),
      });
    }
  }
  return {
    popover,
    commands,
    matches: (draft: string) => contextCommand.test(draft.trim()),
    // Clicking Send or dismissing the picker with Escape bypasses usePicker.
    // Never forward a local action as a prompt or steer it into a running turn.
    submit(draft: string, edit: (next: string) => void) {
      const match = contextCommand.exec(draft.trim());
      if (!match) return false;
      if (threadReason && match[1].toLowerCase() !== "usage") return true;
      edit("");
      const command = commands.find(
        (item) => item.name === match[1].toLowerCase(),
      );
      (command?.run ?? show)();
      return true;
    },
  };
}

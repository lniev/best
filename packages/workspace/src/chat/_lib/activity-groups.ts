import {
  chatActivitySchema,
  isChatActivityActive,
  type ChatActivity,
  type ChatMessage,
} from "@best/contracts";
import { messageParts, type AnswerPart } from "./chat-activity";
import type { Confirmation } from "./chat-approvals";

export type ActivityStep = {
  readonly id: string;
  readonly label: string;
  readonly actionLabel?: string;
  readonly awaitingApproval?: boolean;
  readonly activity: ChatActivity;
};

export type ActivityGroup = {
  readonly type: "activity-group";
  readonly id: string;
  readonly label: string;
  readonly status: ChatActivity["status"];
  readonly steps: readonly ActivityStep[];
  readonly executionImageIds?: readonly string[];
};

export type AnswerBlock = { type: "text"; text: string } | ActivityGroup;

// Parallel calls can remain live on either side of a text block. The verified
// approval owns the turn until dismissed, even if a newer tool is running.
export function currentActivityGroup(blocks: readonly AnswerBlock[]) {
  let running: ActivityGroup | undefined;
  let pending: ActivityGroup | undefined;
  for (const block of blocks) {
    if (block.type !== "activity-group") continue;
    if (block.status === "running") running = block;
    if (block.status === "pending") {
      if (block.steps.some((step) => step.awaitingApproval)) return block;
      pending = block;
    }
  }
  return running ?? pending;
}

function action(activity: ChatActivity, snapshot?: string) {
  switch (activity.kind) {
    case "todo-list": {
      if (!activity.todos) return activity.name;
      if (!activity.todos.length) return "清空任务清单";
      const done = activity.todos.filter((item) => item.status === "completed").length;
      return activity.name + " · 已完成 " + done + "/" + activity.todos.length;
    }
    case "tool": {
      if (
        activity.name === "读取技能" ||
        activity.name === "读取技能参考资料"
      ) {
        // Skill snapshots allow more free-form text than a public activity label.
        const name = snapshot?.trim();
        if (
          !name ||
          !chatActivitySchema.safeParse({ ...activity, name }).success
        )
          return activity.name;
        return activity.name === "读取技能"
          ? `读取「${name}」技能`
          : `读取「${name}」技能的参考资料`;
      }
      if (["列出会话文件", "读取会话文件", "搜索会话文件", "生成文件", "操作电脑", "操作网页"].includes(activity.name))
        return activity.name;
      return `调用工具「${activity.name}」`;
    }
    case "mcp": {
      const { service, name } = activity;
      if (
        name === "listEvents" &&
        (service === "个人日历" || service === "本人日历")
      )
        return `查询${service}`;
      if (
        name === "searchDocuments" &&
        (service === "知识库" || service === "文档库")
      )
        return `搜索${service}中的文档`;
      return `调用「${service}」的 ${name}`;
    }
    case "terminal":
      return (
        "执行终端" +
        { check: "检查", build: "构建", test: "测试" }[activity.operation]
      );
    case "reasoning-summary":
      return "生成思考摘要";
    case "subagent":
      return "委派子智能体";
  }
}

// The watcher supplies the unique live link. Never recover one from a name
// or carry the phase over to another snapshot, even within the same reply.
function confirmedActivity(
  message: ChatMessage,
  parts: AnswerPart[],
  confirmation?: Confirmation,
) {
  const id = confirmation?.activityId;
  if (!id || message.status !== "generating" || message.redacted) return;
  const { preview } = confirmation;
  if (
    preview.conversationId !== message.conversationId ||
    preview.assistantId !== message.id ||
    (preview.source.kind === "skill" &&
      message.skill &&
      (message.skill.id !== preview.source.skill.id ||
        message.skill.version !== preview.source.skill.version)) ||
    !(Date.parse(preview.expiresAt) > Date.now())
  )
    return;
  const status = preview.phase === "invoke" ? "pending" : "running";
  const count = Object.keys(preview.arguments).length;
  const matches = parts.filter(
    (part) =>
      part.type === "data-activity" &&
      part.data.kind === "mcp" &&
      part.data.connection === "remote" &&
      part.data.service === preview.service &&
      part.data.name === preview.name &&
      part.data.status === status &&
      (part.data.inputCount === undefined || part.data.inputCount === count),
  );
  const match = matches[0];
  if (matches.length === 1 && match.type === "data-activity" && match.id === id)
    return id;
}

function stepLabel(activity: ChatActivity, title: string, confirming: boolean) {
  switch (activity.status) {
    case "pending":
      return confirming ? `等待你允许${title}` : `等待中 · ${title}`;
    case "running":
      return confirming
        ? "已收到结果，等待你确认是否发送给模型"
        : `正在${title}`;
    case "completed":
      return `已${title}`;
    case "failed":
      return `未能${title}`;
    case "denied":
      // The saved event does not say whether invocation or release was denied.
      return `已拒绝 · ${title}`;
    case "cancelled":
      return `已中止 · ${title}`;
  }
}

function group(
  steps: ActivityStep[],
  confirmed?: string,
): ActivityGroup {
  const nonSuccess = steps.filter(
    (step) => step.activity.status !== "completed",
  );
  const focus =
    steps.find((step) => step.id === confirmed) ??
    nonSuccess.findLast((step) => step.activity.status === "running") ??
    nonSuccess.find((step) => step.activity.status === "pending") ??
    nonSuccess[0] ??
    steps[steps.length - 1];
  let label = focus.label;
  if (!nonSuccess.length && steps.length > 1) {
    label += ` · ${steps.length} 个步骤`;
  } else if (
    steps.length > 1 &&
    (nonSuccess.length > 1 || !isChatActivityActive(focus.activity))
  ) {
    const counts = {
      completed: 0,
      running: 0,
      pending: 0,
      failed: 0,
      denied: 0,
      cancelled: 0,
    };
    for (const step of steps)
      if (step !== focus) counts[step.activity.status]++;
    const rest = [
      counts.completed && `${counts.completed} 步已完成`,
      counts.running && `${counts.running} 步进行中`,
      counts.pending && `${counts.pending} 步等待中`,
      counts.failed && `${counts.failed} 步失败`,
      counts.denied && `${counts.denied} 步已拒绝`,
      counts.cancelled && `${counts.cancelled} 步已中止`,
    ].filter(Boolean);
    label += ` · 另有 ${rest.join("、")}`;
  }
  // Both confirmation phases are waiting for the user. The release step
  // itself is still running on the wire and keeps that original status.
  const status = focus.id === confirmed ? "pending" : focus.activity.status;
  const images = Array.from(
    new Set(
      steps.flatMap((step) => {
        const { activity } = step;
        return activity.kind === "tool" && activity.status === "completed"
          ? (activity.executionImageIds ?? [])
          : [];
      }),
    ),
  );
  const base: ActivityGroup = {
    type: "activity-group",
    id: steps[0].id,
    label,
    status,
    steps,
  };
  return images.length > 0 ? { ...base, executionImageIds: images } : base;
}

export function answerBlocks(
  message: ChatMessage,
  confirmation?: Confirmation,
  includeSubagents = false,
  subagentAnchor?: string,
): AnswerBlock[] {
  const parts = messageParts(message);
  const confirmed = confirmedActivity(message, parts, confirmation);
  const blocks: AnswerBlock[] = [];
  let steps: ActivityStep[] = [];
  let hiddenSubagent = false;
  for (const part of parts) {
    if (part.type === "text") {
      if (steps.length) blocks.push(group(steps, confirmed));
      steps = [];
      const previous = blocks[blocks.length - 1];
      if (hiddenSubagent && previous?.type === "text")
        blocks[blocks.length - 1] = { ...previous, text: previous.text + part.text };
      else blocks.push(part);
      hiddenSubagent = false;
    } else {
      const { id, data } = part;
      if (data.kind === "subagent" && !includeSubagents) {
        // An inline delegation is its own row. Keep ordinary tool groups
        // on either side distinct without duplicating the delegated steps.
        hiddenSubagent = id !== subagentAnchor;
        if (!hiddenSubagent && steps.length) {
          blocks.push(group(steps, confirmed));
          steps = [];
        }
        continue;
      }
      hiddenSubagent = false;
      const title = action(data, message.skill?.name);
      steps.push({
        id,
        label: stepLabel(data, title, id === confirmed),
        actionLabel: title,
        ...(id === confirmed && { awaitingApproval: true }),
        activity: data,
      });
    }
  }
  if (steps.length) blocks.push(group(steps, confirmed));
  return blocks;
}

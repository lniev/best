import type { MessagePart, PartMessage } from "@best/contracts";
import type { LocalTask } from "@best/desktop-sdk";
import { statusLabels, subagentTitle, type SubagentItem } from "@best/workspace/subagents";
import {
  collectAgents,
  type SummaryAgent,
  type SummaryStage,
  type SummaryState,
} from "../workbench/summary-model";
import { imageResults } from "./image-results";

const stageLabels = {
  spawn: "创建",
  send: "发送",
  wait: "等待",
  close: "关闭",
  update: "更新",
} as const;

const providerLabels: Record<string, string> = {
  codex: "Codex",
  kimi: "Kimi Code",
  claude: "Claude Code",
};

export function stageText(stage: SummaryStage, state: SummaryState): string {
  if (stage === "spawn" && state === "running") return "已启动";
  if (stage === "send" && state === "running") return "已发送";
  if (stage === "spawn" && state === "pending") return "已排队";
  if (stage === "update") {
    if (state === "running") return "开始执行";
    return statusLabels[state];
  }
  return `${stageLabels[stage]} · ${statusLabels[state]}`;
}

export function displayResult(agent: SummaryAgent): string | undefined {
  const result = agent.result;
  if (!result || agent.provider?.toLowerCase() !== "kimi") return result;
  const lines = result.split(/\r?\n/);
  const index = lines.findIndex((line) => line === "[summary]");
  if (index < 0) return result;
  const header = lines.slice(0, index).join("\n");
  if (!/actual_subagent_type|stop_reason/.test(header)) return result;
  return lines.slice(index + 1).join("\n").replace(/^\n+/, "");
}

export function providerLabel(id: string | undefined): string {
  if (!id) return "Agent";
  return providerLabels[id.toLowerCase()] ?? id;
}

function publicName(agent: SummaryAgent) {
  const name = agent.name.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "").trim();
  if (/^(?:sa-|tool-)?[\da-f-]{16,}$/i.test(name) || name === agent.id.split(":")[1]) return;
  if (/^(?:Agent|Task|CreateSubagent|SpawnAgent|AgentTask|Subagent)$/i.test(name)) return;
  return name || undefined;
}

export function agentTitle(agent: SummaryAgent) {
  const name = publicName(agent);
  const label = name?.split("/").at(-1)?.replace(/[_-]+/g, " ").trim();
  if (name && /[\p{Script=Han}\s]/u.test(name) && !name.startsWith("子智能体 "))
    return subagentTitle(name, "子智能体");
  return subagentTitle(agent.task, subagentTitle(label, "子智能体"));
}

type Group = { seq: number; items: SubagentItem[] };
type Reply = ReturnType<typeof imageResults>[number];
export type TimelineReply = Reply & { delegation?: { before: MessagePart[]; items: SubagentItem[] } };

// The ordinary transcript combines adjacent answer fragments across hidden
// events. Split plain text at the original boundary without reparsing previews.
function splitReply(task: LocalTask, group: Group, reply?: Reply): TimelineReply {
  const content = reply?.content ?? [];
  let index = content.findIndex((part) => (part.sourceSeq ?? Infinity) > group.seq);
  if (index < 0) index = content.length;
  const before = content.slice(0, index);
  const after = content.slice(index);
  const previous = before.at(-1);
  if (previous?.type === "markdown" && previous.sourceSeq) {
    let prefix = "";
    for (let i = previous.sourceSeq - 1; i < group.seq - 1 && i < task.events.length; i++) {
      const event = task.events[i];
      if (event?.kind === "answer") prefix += event.text;
    }
    if (prefix && previous.text.startsWith(prefix) && prefix.length < previous.text.length) {
      before[before.length - 1] = { ...previous, text: prefix };
      after.unshift({ ...previous, id: previous.id + ":after", text: previous.text.slice(prefix.length) });
    }
  }
  return {
    id: task.id + ":delegation:" + group.seq,
    delegation: { before, items: group.items },
    content: after,
    generation: reply?.generation,
    files: reply?.files ?? [],
  };
}

// This view never enters partMessages, search, copy, handoff or persistence.
// A child can finish after another user message; it stays where it began.
export function timelineReplies(
  task: LocalTask,
  messages: readonly PartMessage[],
  authorized: boolean,
): TimelineReply[] {
  const replies = imageResults(task, messages);
  const groups = new Map<number, Group>();
  for (const agent of collectAgents([task], authorized)) {
    const group: Group = groups.get(agent.afterSteer) ?? { seq: agent.firstSeq, items: [] };
    groups.set(agent.afterSteer, group);
    group.items.push({
      id: String(agent.firstSeq),
      title: agentTitle(agent),
      name: authorized ? publicName(agent) : undefined,
      status: agent.state,
      task: agent.task,
      result: displayResult(agent),
      provider: providerLabel(agent.provider),
      model: agent.model,
      stages: agent.stages.map((step) => step.label ?? stageText(step.stage, step.state)),
      restricted: !authorized,
      startedAt: agent.startedAt,
      finishedAt: agent.finishedAt,
    });
  }
  if (!groups.size) return replies;
  const timeline: TimelineReply[] = [];
  let group = groups.get(0);
  for (const [index, reply] of replies.entries()) {
    const message = messages[index];
    if (message.role === "user") {
      if (group) timeline.push(splitReply(task, group));
      timeline.push(reply);
      group = groups.get(message.parts[0]?.sourceSeq ?? -1);
    } else {
      timeline.push(group ? splitReply(task, group, reply) : reply);
      group = undefined;
    }
  }
  if (group) timeline.push(splitReply(task, group));
  return timeline;
}

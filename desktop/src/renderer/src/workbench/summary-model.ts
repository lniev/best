import type { LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import { parseDiff } from "../review/diff";

export type SummaryState =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type SummaryStage = "spawn" | "send" | "wait" | "close" | "update";

export type SummaryAgent = {
  id: string;
  provider: LocalTask["agentId"];
  name: string;
  model?: string;
  task?: string;
  result?: string;
  state: SummaryState;
  startedAt?: number;
  finishedAt?: number;
  stages: { stage: SummaryStage; state: SummaryState; label?: string }[];
};

export type SummarySource = {
  id: string;
  kind:
    | "file"
    | "directory"
    | "selection"
    | "image"
    | "text"
    | "search"
    | "tool"
    | "read";
  label: string;
  count: number;
  path?: string;
};

export type Summary = {
  changes: {
    files: number;
    additions?: number;
    deletions?: number;
    partial: boolean;
  };
  agents: SummaryAgent[];
  sources: SummarySource[];
};

const SAFE_TEXT = new Set([
  "已执行命令", "已修改文件", "已调用工具", "已读取文件",
  "已搜索", "已搜索网页", "已创建文件", "已删除文件",
]);
const MCP_TOOL = /^MCP 工具 · ([\w.-]{1,128})$/;
const ACTIVE_PARENT = new Set(["queued", "running", "scheduled", "waiting"]);
type Stage = SummaryAgent["stages"][number];
const diffCache = new WeakMap<LocalTask["changes"][number], { additions: number; deletions: number } | null>();

function basename(value: string) {
  const trimmed = value.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function isSafePath(path: string) {
  return (
    !!path &&
    !/^[\\/]/.test(path) &&
    !/^[A-Za-z]:/.test(path) &&
    !path.includes("\\") &&
    !path.split("/").some((part) => part === "." || part === "..")
  );
}

function cachedCounts(change: LocalTask["changes"][number]) {
  if (!diffCache.has(change)) {
    const diff = change.diff ? parseDiff(change.diff) : null;
    diffCache.set(change, diff ? { additions: diff.additions, deletions: diff.deletions } : null);
  }
  return diffCache.get(change)!;
}

function diffCounts(tasks: readonly LocalTask[]): Summary["changes"] {
  let additions = 0;
  let deletions = 0;
  let partial = false;
  const paths = new Set<string>();
  for (const task of tasks) {
    if (task.changeNotice?.trim()) partial = true;
    for (const change of task.changes) {
      if (change.undone) continue;
      paths.add(change.path);
      const counts = cachedCounts(change);
      if (!counts) partial = true;
      else {
        additions += counts.additions;
        deletions += counts.deletions;
      }
    }
  }
  return partial
    ? { files: paths.size, partial }
    : { files: paths.size, additions, deletions, partial };
}

function addSource(sources: Map<string, SummarySource>, source: Omit<SummarySource, "count">, count = 1) {
  const key = source.kind + "\u0000" + source.label;
  const existing = sources.get(key);
  if (existing) existing.count += count;
  else sources.set(key, { ...source, count });
}

function addContext(sources: Map<string, SummarySource>, task: LocalTask, authorized: boolean) {
  for (const { kind, label } of task.context ?? []) {
    if (kind === "text" || kind === "image" || kind === "directory") {
      const name = basename(label);
      if (kind === "directory" && authorized) {
        addSource(sources, { id: "ctx:" + kind + ":" + label, kind, label });
      } else {
        addSource(sources, { id: "ctx:" + kind + ":" + name, kind, label: name });
      }
      continue;
    }
    const bare = kind === "selection"
      ? label.replace(/:\d+-\d+$/, "")
      : label.replace(/\s*[（(]仅路径[）)]\s*$/, "");
    const path = bare && isSafePath(bare) ? bare : undefined;
    if (!authorized) {
      const name = basename(path ?? bare);
      if (name) addSource(sources, { id: "ctx:" + kind + ":" + name, kind, label: name });
    } else if (path) {
      const range = kind === "selection" && label !== bare ? label.slice(bare.length) : "";
      addSource(sources, {
        id: "ctx:" + kind + ":" + path + range,
        kind,
        label: path + range,
        path,
      });
    }
  }
}

type ObservedAgent = SummaryAgent & { firstSeq: number; afterSteer: number };

export function collectAgents(tasks: readonly LocalTask[], authorized: boolean) {
  const agents = new Map<string, ObservedAgent>();
  for (const task of tasks) {
    let afterSteer = 0;
    for (const event of task.events) {
      if (event.kind === "steer") afterSteer = event.seq;
      const activity = event.activity;
      if (!activity?.subagent) continue;
      const { subagent: sub, state } = activity;
      const { stage = "update", recordedAt } = sub;
      const id = task.agentId + ":" + sub.key;
      const label = stage === "update" && SAFE_TEXT.has(event.text) ? event.text : undefined;
      let agent = agents.get(id);
      if (!agent) {
        agent = {
          id, provider: task.agentId, name: "子智能体 " + (agents.size + 1),
          state: "pending", stages: [], firstSeq: event.seq, afterSteer,
        };
        agents.set(id, agent);
      }
      const last = agent.stages.at(-1);
      const active = state === "running" || state === "pending";
      const settled = last && last.state !== "running" && last.state !== "pending";
      // A late progress frame cannot restart a completed task. An explicit
      // follow-up starts a new interval without moving its original row.
      if (active && settled && stage !== "send") continue;
      if (last?.state === "running" && state === "pending" && stage !== "send") continue;
      if (active && stage === "send") {
        agent.result = undefined;
        if (settled) {
          agent.startedAt = recordedAt;
          agent.finishedAt = undefined;
        }
      }
      if (authorized) {
        if (sub.name) agent.name = sub.name;
        if (sub.model) agent.model = sub.model;
        if (sub.task) agent.task = sub.task;
        if (sub.result && !active) agent.result = sub.result;
      }
      if (active && !last && (stage === "spawn" || state === "running"))
        agent.startedAt = recordedAt;
      if (active && state === "running" && last?.state === "pending" && last.stage !== "spawn")
        agent.startedAt ??= recordedAt;
      if (!active && !settled && recordedAt !== undefined && agent.startedAt !== undefined && recordedAt >= agent.startedAt)
        agent.finishedAt = recordedAt;
      agent.state = active && !ACTIVE_PARENT.has(task.status)
        ? task.status === "failed" || task.status === "cancelled" ? task.status : "interrupted"
        : state;
      if (!last || last.stage !== stage || last.state !== state || last.label !== label) {
        const entry: Stage = { stage, state };
        if (label !== undefined) entry.label = label;
        agent.stages.push(entry);
      }
    }
  }
  // If the parent stops before the provider reports a final child event,
  // the last row in details must not still read “已启动” or “开始执行”.
  for (const agent of agents.values()) {
    const last = agent.stages.at(-1);
    if (last && last.state !== agent.state)
      agent.stages.push({ stage: "update", state: agent.state });
  }
  return [...agents.values()];
}

export function summarize(tasks: readonly LocalTask[], authorized: boolean): Summary {
  const sources = new Map<string, SummarySource>();

  for (const task of tasks) {
    addContext(sources, task, authorized);
    const seen = new Set<string>();

    for (const event of task.events) {
      const activity = event.activity;
      if (!activity || activity.subagent) continue;
      const state = activity.state;
      if (state !== "completed" || seen.has(activity.id)) continue;
      const { action } = activity;
      if (action !== "read" && action !== "search" && action !== "tool") continue;
      seen.add(activity.id);
      const label = action === "read" ? "读取文件" : action === "search"
        ? (event.text === "搜索网页" ? "网页搜索" : "搜索文件")
        : (authorized ? MCP_TOOL.exec(event.text)?.[1] : undefined) ?? "调用工具";
      addSource(sources, { id: "act:" + action + ":" + label, kind: action, label });
    }
  }

  return { changes: diffCounts(tasks), agents: collectAgents(tasks, authorized), sources: [...sources.values()] };
}

export function sideChats(
  snapshot: LocalSnapshot,
  projectId: string | undefined,
  conversationId: string | undefined,
) {
  if (!projectId || !conversationId) return [];
  const archived = new Set((snapshot.archivedConversations ?? []).map((entry) => entry.conversationId));
  return (snapshot.branches ?? [])
    .filter(
      (branch) =>
        branch.kind === "side" &&
        branch.projectId === projectId &&
        branch.parentConversationId === conversationId &&
        !archived.has(branch.id),
    )
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

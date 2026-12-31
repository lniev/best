import type {
  DesktopAgentId,
  LocalSnapshot,
  WorkbenchLayout,
} from "@best/desktop-sdk";
import type { TerminalOwner } from "@best/contracts";
import type { LocalAgentPanelProps } from "@best/workspace/session";
import { branchHead } from "../agent/branch-state";
import { selectedAgentId, type Selection } from "../agent/selection";
import type { ReviewTarget } from "../review";
import { findChangeTask } from "../review/turn-changes";
import type { TerminalView } from "../terminal/runtime";
import { reconcileTabOrder } from "./reconcile-tab-order";

export type ChatTab =
  | { kind: "cloud"; conversationId?: string; draftId?: string }
  | ({ kind: "local" } & Selection);
export type TerminalTab = {
  kind: "terminal";
  sessionId: string;
  projectId: string;
  title: string;
  phase: TerminalView["phase"];
  terminalId?: string;
  owner?: TerminalOwner;
};
export type Tab =
  | TerminalTab
  | ChatTab
  | { kind: "preview"; projectId: string; target: ReviewTarget };
export type Cloud = LocalAgentPanelProps["cloud"];

export type TerminalOwnerContext = {
  conversationId?: string;
  draftId?: string;
};

export function terminalOwnerHint(
  owner?: TerminalOwner,
  current?: TerminalOwnerContext,
) {
  if (!owner) return "独立终端 · Agent 不可读取最近输出";
  if (!current) return "已关联聊天 · 仅所属聊天的 Agent 可读取最近输出";
  const same =
    owner.kind === "conversation"
      ? current.conversationId === owner.id
      : !current.conversationId && current.draftId === owner.id;
  if (!same) return "其他聊天已关联，当前聊天不可读取最近输出";
  return owner.kind === "draft"
    ? "当前草稿已关联，发送后 Agent 可读取最近输出"
    : "当前聊天的 Agent 可读取最近输出";
}

export function keyOf(tab: Tab) {
  if (tab.kind === "terminal") return "terminal:" + tab.sessionId;
  if (tab.kind === "cloud")
    return "cloud:" + (tab.conversationId ?? "new:" + (tab.draftId ?? "new"));
  if (tab.kind === "local")
    return tab.conversationId
      ? "local:" + tab.conversationId
      : "new:" + (tab.draftId ?? tab.projectId ?? "local");
  const t = tab.target;
  return JSON.stringify([
    tab.projectId,
    t.kind,
    t.path,
    t.kind === "diff"
      ? t.stage
      : t.kind === "change"
        ? [t.taskId, t.changeId]
        : null,
  ]);
}

export function saveTabs(tabs: Tab[]) {
  const result: WorkbenchLayout["tabs"] = [];
  for (const tab of tabs) {
    // A terminal represents a live shell. Never restore it from persisted layout.
    if (tab.kind === "terminal") continue;
    if (tab.kind === "preview") result.push(tab);
    else if (tab.conversationId)
      result.push({ kind: tab.kind, conversationId: tab.conversationId });
  }
  return result.slice(-40);
}

export function restoreTabs(snapshot: LocalSnapshot, current: ChatTab) {
  const tabs: Tab[] = [];
  for (const tab of snapshot.layout?.tabs ?? []) {
    if (tab.kind === "local") {
      const task = snapshot.tasks.find(
        (t) => t.conversationId === tab.conversationId,
      );
      const branch = snapshot.branches?.find(
        (item) => item.id === tab.conversationId,
      );
      const displayTask = task ?? (branch ? branchHead(snapshot, branch.id) : undefined);
      if (task)
        tabs.push({
          ...tab,
          agentId:
            selectedAgentId(snapshot, task.conversationId) ?? task.agentId,
          projectId: task.projectId,
        });
      else if (branch && displayTask)
        tabs.push({
          ...tab,
          agentId:
            selectedAgentId(snapshot, branch.id) ?? branch.agentId,
          projectId: branch.projectId,
        });
    } else tabs.push(tab);
  }
  const byId = new Map(tabs.concat(current).map((t) => [keyOf(t), t]));
  return reconcileTabOrder(tabs.map(keyOf), [], [...byId.keys()]).map((id) =>
    byId.get(id)!,
  );
}

export function openTab(tabs: Tab[], tab: Tab, replace?: string) {
  const id = keyOf(tab);
  const next = tabs.filter((t) => keyOf(t) !== id || !replace);
  const index = next.findIndex((t) => keyOf(t) === (replace ?? id));
  if (index !== -1) next.splice(index, 1, tab);
  else next.push(tab);
  return next;
}

export function moveTab(tabs: Tab[], source: string, target: string) {
  const from = tabs.findIndex((t) => keyOf(t) === source);
  const to = tabs.findIndex((t) => keyOf(t) === target);
  if (from === to || from < 0 || to < 0) return tabs;
  const next = tabs.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function tabExists(tab: Tab, snapshot: LocalSnapshot) {
  if (tab.kind === "cloud") return true;
  if (tab.kind === "terminal")
    return snapshot.projects.some(
      (p) => p.id === tab.projectId && p.authorized,
    );
  if (tab.projectId && !snapshot.projects.some((p) => p.id === tab.projectId))
    return false;
  if (tab.kind === "local")
    return (
      !tab.conversationId ||
      snapshot.tasks.some((t) => t.conversationId === tab.conversationId) ||
      !!snapshot.branches?.some(
        (item) =>
          item.id === tab.conversationId &&
          (item.projectId === tab.projectId || !tab.projectId),
      )
    );
  const target = tab.target;
  return (
    target.kind !== "change" ||
    !!findChangeTask(snapshot.tasks, tab.projectId, target)
  );
}

export function describe(tab: Tab, snapshot: LocalSnapshot, cloud: Cloud) {
  const project =
    tab.kind !== "cloud" &&
    snapshot.projects.find((p) => p.id === tab.projectId);
  const prefix = project ? (project.alias || project.name) + " · " : "";
  if (tab.kind === "terminal")
    return { label: tab.title, title: prefix + tab.title, status: tab.phase };
  let title: string;
  let agent: DesktopAgentId | undefined;
  let status: string | undefined;
  if (tab.kind === "preview") {
    const target = tab.target;
    const label =
      target.kind === "file" || target.kind === "folder"
        ? ""
        : target.kind === "change"
          ? "任务 · "
          : { staged: "已暂存", unstaged: "未暂存", untracked: "未跟踪" }[
              target.stage
            ] + " · ";
    return {
      label: label + target.path.split("/").at(-1),
      title: prefix + label + target.path,
    };
  }
  if (tab.kind === "cloud") {
    agent = "cloud";
    title = tab.conversationId
      ? cloud.history.find((c) => c.id === tab.conversationId)?.title ||
        (cloud.current === tab.conversationId && cloud.title) ||
        "云端会话"
      : "新对话";
  } else {
    const tasks = snapshot.tasks.filter(
      (t) => t.conversationId === tab.conversationId,
    );
    const branch = tab.conversationId
      ? snapshot.branches?.find(
          (item) =>
            item.id === tab.conversationId &&
            item.projectId === tab.projectId,
        )
      : undefined;
    const branchDisplay =
      branch && !tasks.length ? branchHead(snapshot, branch.id) : undefined;
    title =
      tasks[0]?.prompt ||
      branchDisplay?.prompt ||
      branch?.title ||
      (project && (project.alias || project.name)) ||
      "新对话";
    agent =
      (tab.conversationId
        ? selectedAgentId(snapshot, tab.conversationId)
        : undefined) ??
      tasks[0]?.agentId ??
      branch?.agentId ??
      branchDisplay?.agentId ??
      tab.agentId;
    status = (
      tasks.find((t) => t.status === "running" || t.status === "waiting") ??
      tasks.at(-1)
    )?.status;
  }
  return {
    label: title,
    title: tab.conversationId ? prefix + title : title,
    agent,
    status,
  };
}

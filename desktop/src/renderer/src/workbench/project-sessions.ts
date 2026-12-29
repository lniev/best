import type { LocalSnapshot } from "@best/desktop-sdk";
import type { ProjectSession } from "../agent/project-history";
import { keyOf, type Tab } from "./tabs";

// Only metadata for the sidebar. PTY handles, terminal output and draft text stay with their owners.
export type SessionList = {
  sessions: ProjectSession[];
  activeSession?: string;
};
export type SessionActions = {
  createTerminal(projectId: string): void;
  openUrl(url: string): void;
  openPreview(target: import("../review").ReviewTarget): void;
  select(id: string): void;
  close(id: string): void;
};

export function sessionList(
  tabs: readonly Tab[],
  activeId: string,
  agents: LocalSnapshot["agents"],
): SessionList {
  const sessions: ProjectSession[] = [];
  const counts = new Map<string, number>();
  for (const tab of tabs) {
    if (tab.kind === "terminal") {
      sessions.push({
        id: keyOf(tab),
        kind: "terminal",
        title: tab.title,
        phase: tab.phase,
        projectId: tab.projectId,
      });
    } else if (
      tab.kind === "local" &&
      tab.projectDraft &&
      tab.draftId &&
      !tab.conversationId &&
      tab.projectId &&
      tab.agentId
    ) {
      const agentId = tab.agentId;
      const agent = agents.find((a) => a.id === agentId)?.name || agentId;
      const group = tab.projectId + "/" + agentId;
      const n = (counts.get(group) ?? 0) + 1;
      counts.set(group, n);
      sessions.push({
        id: keyOf(tab),
        kind: "draft",
        agentId,
        projectId: tab.projectId,
        title: agent + " · 新对话" + (n > 1 ? " " + n : ""),
      });
    }
  }
  return {
    sessions,
    activeSession: sessions.some((item) => item.id === activeId)
      ? activeId
      : undefined,
  };
}

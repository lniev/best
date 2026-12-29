import type { LocalSnapshot } from "@best/desktop-sdk";
import type { ChatTab } from "./tabs";
import type { ToolGroup } from "./tool-groups";

// A side conversation can also be reopened in the main history. Name a
// single owner for the actionable card even while both panes are visible.
export function approvalLocation(
  snapshot: LocalSnapshot,
  current: ChatTab,
  group: ToolGroup,
  full: boolean,
) {
  const request = snapshot.approval;
  if (!request) return;
  const task = snapshot.tasks.find(
    (t) => t.id === request.taskId && t.status === "waiting",
  );
  if (
    !task ||
    !snapshot.projects.some(
      (project) => project.id === task.projectId && project.authorized,
    )
  )
    return;
  const main =
    !full &&
    current.kind === "local" &&
    current.projectId === task.projectId &&
    current.conversationId === task.conversationId;
  const side = group.tabs.find(
    (tab) =>
      tab.kind === "side" &&
      tab.projectId === task.projectId &&
      tab.conversationId === task.conversationId,
  );
  const shown =
    !!side &&
    group.open &&
    (group.active === side.id || group.split === side.id);
  return { task, request, main, side, visible: main || shown };
}

import type { LocalProject, LocalSnapshot } from "@best/desktop-sdk";
import { recentProjects } from "./selection";

export type SidebarProject = { root: LocalProject; folders: LocalProject[] };

export function projectTitle(project: LocalProject) {
  return project.projectless ? "无项目" : project.workspaceName || project.alias || project.name;
}

// A workspace owns its folders. Only a standalone checkout can be folded
// into another workspace, and only if its registered parent still exists.
export function sidebarProjects(projects: LocalProject[]): SidebarProject[] {
  const folders = new Map<string, LocalProject[]>();
  const byId = new Map<string, LocalProject[]>();
  for (const project of recentProjects(projects.filter((p) => !p.projectless))) {
    const id = project.workspaceId ?? project.id;
    const list = folders.get(id) ?? [];
    list.push(project);
    folders.set(id, list);
    byId.set(project.id, list);
  }
  for (const list of folders.values()) {
    list.sort((a, b) =>
      (a.folderPosition ?? Infinity) - (b.folderPosition ?? Infinity) ||
      Number(!!a.parentProjectId) - Number(!!b.parentProjectId),
    );
  }
  const groups = new Map<string, SidebarProject>();
  for (const list of folders.values()) {
    const parent = list.length === 1 && list[0].parentProjectId;
    const owner = parent && byId.get(parent);
    const main = owner && (owner.length > 1 || !owner[0].parentProjectId) ? owner : list;
    const root = main[0];
    const group = groups.get(root.id) ?? { root, folders: [...main] };
    if (main !== list) group.folders.push(...list);
    groups.set(root.id, group);
  }
  // Unpositioned, older records keep the favorite / recent order above.
  const ordered = [...groups.values()].sort(
    (a, b) => (a.root.position ?? Infinity) - (b.root.position ?? Infinity),
  );
  for (const root of projects)
    if (root.projectless) ordered.push({ root, folders: [root] });
  return ordered;
}

export function reorderProjects(
  groups: SidebarProject[],
  source: string,
  target: string,
  edge: "before" | "after",
) {
  const roots = groups.filter((group) => !group.root.projectless);
  const from = roots.findIndex((group) => group.root.id === source);
  const to = roots.findIndex((group) => group.root.id === target);
  if (from < 0 || to < 0 || from === to) return;
  const insert = to + Number(edge === "after") - Number(from < to);
  if (insert === from) return;
  const [group] = roots.splice(from, 1);
  roots.splice(insert, 0, group);
  // Independent worktrees nested under a parent retain their own slots.
  return roots.map(({ root }) => root.workspaceId ?? root.id);
}

// A move always applies to a whole root conversation. A running side chat
// blocks the move even when that child is collapsed or filtered out.
export function movableThreads(snapshot: Pick<LocalSnapshot, "branches" | "tasks">) {
  const parent = new Map(snapshot.branches?.map((b) => [b.id, b.parentConversationId]));
  const roots = new Set<string>();
  const busy = new Set<string>();
  for (const task of snapshot.tasks) {
    const { conversationId, agentId, status } = task;
    if (!parent.has(conversationId) && agentId !== "best-local") roots.add(conversationId);
    if (["running", "waiting", "scheduled", "queued"].includes(status)) {
      let id: string | undefined = conversationId;
      while (id && !busy.has(id)) {
        busy.add(id);
        id = parent.get(id);
      }
    }
  }
  for (const id of busy) roots.delete(id);
  return roots;
}

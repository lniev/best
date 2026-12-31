import type { LocalProject, WorkbenchLayout } from "@best/desktop-sdk";
import type { LocalAgentPanelProps } from "@best/workspace/session";
import type { ProjectSession } from "./project-groups";

export function restoreCloudProjects(layout?: WorkbenchLayout) {
  return {
    owners: new Map(Object.entries(layout?.cloudProjects ?? {})),
    drafts: new Map<string, string>(),
  };
}

type CloudProjects = ReturnType<typeof restoreCloudProjects>;

export function moveCloudConversation(
  state: CloudProjects,
  id: string,
  projectId?: string,
): CloudProjects {
  if (state.owners.get(id) === projectId) return state;
  const owners = new Map(state.owners);
  if (projectId) owners.set(id, projectId);
  else owners.delete(id);
  return { ...state, owners };
}

// A draft slot survives navigation. Only an explicit creation event can
// transfer its project to a saved ID, and consuming the slot prevents replays.
export function reconcileCloudProjects(
  state: CloudProjects,
  projects: readonly LocalProject[],
  { created, removed }: Pick<LocalAgentPanelProps["cloud"], "created" | "removed">,
) {
  const present = new Set(projects.map((project) => project.id));
  let { owners, drafts } = state;
  const target = created && drafts.get(created.slot);
  if (created && target) {
    drafts = new Map(drafts);
    drafts.delete(created.slot);
    owners = new Map(owners).set(created.id, target);
  }
  for (const [id, projectId] of owners) {
    if (id !== removed && present.has(projectId)) continue;
    if (owners === state.owners) owners = new Map(owners);
    owners.delete(id);
  }
  for (const [slot, projectId] of drafts) {
    if (present.has(projectId)) continue;
    if (drafts === state.drafts) drafts = new Map(drafts);
    drafts.delete(slot);
  }
  return owners === state.owners && drafts === state.drafts
    ? state
    : { owners, drafts };
}

export function projectDrafts(drafts: ReadonlyMap<string, string>): ProjectSession[] {
  const counts = new Map<string, number>();
  return Array.from(drafts, ([slot, projectId]) => {
    const index = (counts.get(projectId) ?? 0) + 1;
    counts.set(projectId, index);
    return {
      id: slot,
      kind: "draft",
      agentId: "cloud",
      projectId,
      title: "Everon Cloud · 新对话" + (index > 1 ? " " + index : ""),
    };
  });
}

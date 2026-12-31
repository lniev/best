import { searchTexts } from "./sidebar-source";
import type { Conversation } from "@best/contracts";
import type {
  DesktopAgentId,
  LocalBranch,
  LocalProject,
  LocalSnapshot,
  LocalTask,
} from "@best/desktop-sdk";
import { conversations } from "./selection";
import { projectTitle, sidebarProjects } from "./sidebar-projects";
import { listingTasks } from "./branch-state";

export type Thread = ReturnType<typeof conversations>[number] & {
  status: LocalTask["status"];
  depth: number;
  rootActivity?: number;
  matchesSearch?: boolean;
  hasChildren: boolean;
  branchKind?: LocalBranch["kind"];
  parentConversationId?: string;
};
export type ProjectSession = {
  id: string;
  projectId: string;
  title: string;
  kind: "terminal" | "draft";
  agentId?: DesktopAgentId;
  phase?: "idle" | "starting" | "running" | "stopping" | "exited";
};
export type Workspace = {
  project: LocalProject;
  threads: Thread[];
  sessions: ProjectSession[];
  cloud?: Conversation[];
  // Available without materializing a collapsed tree.
  count?: number;
  status?: LocalTask["status"];
};

const priority = {
  waiting: 4,
  running: 3,
  queued: 2,
  scheduled: 1,
  completed: 0,
  failed: 0,
  cancelled: 0,
  interrupted: 0,
};

export function attention(threads: readonly Pick<Thread, "status">[]) {
  // A follow-up may already be queued while a previous turn needs approval.
  return threads.reduce<LocalTask["status"] | undefined>(
    (status, row) =>
      !status || priority[row.status] > priority[status] ? row.status : status,
    undefined,
  );
}

type FlatThread = Omit<Thread, "depth" | "hasChildren">;

function treeOrder(
  flat: readonly FlatThread[],
  activities: ReadonlyMap<string, number>,
): Thread[] {
  const byConversation = new Map(
    flat.map((row) => [row.first.conversationId, row]),
  );
  const children = new Map<string, FlatThread[]>();
  const roots: FlatThread[] = [];
  for (const row of flat) {
    const parent = row.parentConversationId;
    if (
      parent &&
      parent !== row.first.conversationId &&
      byConversation.has(parent)
    ) {
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
    } else roots.push(row);
  }
  for (const siblings of children.values()) {
    siblings.sort(
      (a, b) =>
        (activities.get(b.first.conversationId) ?? 0) -
        (activities.get(a.first.conversationId) ?? 0),
    );
  }
  const newest = new Map<string, number>();
  function latestUnder(conversationId: string): number {
    const cached = newest.get(conversationId);
    if (cached !== undefined) return cached;
    let latest = activities.get(conversationId) ?? 0;
    for (const child of children.get(conversationId) ?? [])
      latest = Math.max(latest, latestUnder(child.first.conversationId));
    newest.set(conversationId, latest);
    return latest;
  }
  roots.sort(
    (a, b) =>
      latestUnder(b.first.conversationId) - latestUnder(a.first.conversationId),
  );
  const ordered: Thread[] = [];
  const seen = new Set<string>();
  function walk(row: FlatThread, depth: number, rootActivity: number) {
    const id = row.first.conversationId;
    if (seen.has(id)) return;
    seen.add(id);
    const kids = children.get(id) ?? [];
    // A search can hide the root. Its matches still sort as one tree.
    ordered.push({ ...row, depth, rootActivity, hasChildren: kids.length > 0 });
    for (const kid of kids) walk(kid, depth + 1, rootActivity);
  }
  for (const root of roots)
    walk(root, 0, latestUnder(root.first.conversationId));
  // Defensive: cycles or orphans are appended only if reachable above missed them.
  for (const row of flat) {
    if (!seen.has(row.first.conversationId)) walk(row, 0, row.latest.createdAt);
  }
  return ordered;
}

type ProjectSnapshot = Pick<LocalSnapshot, "projects" | "tasks" | "branches">;
export function projectGroups(
  snapshot: ProjectSnapshot,
  query: string,
  sessions: readonly ProjectSession[] = [],
) {
  return createProjectListing(snapshot)(query, sessions);
}

// Reuse the same ordered tree across search edits and temporary tab changes.
// A collapsed workspace needs only its count and highest-priority status.
export function createProjectListing(
  { projects, tasks, branches }: ProjectSnapshot,
  sections = sidebarProjects(projects),
) {
  const live = new Map<string, LocalTask["status"]>();
  const activities = new Map<string, number>();
  const branchByConversation = new Map<string, LocalBranch>();
  for (const branch of branches ?? [])
    branchByConversation.set(branch.id, branch);
  for (const task of tasks) {
    const id = task.conversationId;
    if (priority[task.status] > priority[live.get(id) ?? "completed"])
      live.set(id, task.status);
    activities.set(id, Math.max(activities.get(id) ?? 0, task.createdAt));
  }
  for (const branch of branches ?? []) {
    activities.set(
      branch.id,
      Math.max(activities.get(branch.id) ?? 0, branch.createdAt),
    );
  }
  const rows = new Map<string, FlatThread[]>();
  for (const thread of conversations(listingTasks({ tasks, branches }))) {
    const { first, latest } = thread;
    const branch = branchByConversation.get(first.conversationId);
    const bucket = rows.get(first.projectId) ?? [];
    bucket.push({
      ...thread,
      status: live.get(first.conversationId) ?? latest.status,
      branchKind: branch?.kind,
      parentConversationId: branch?.parentConversationId,
    });
    rows.set(first.projectId, bucket);
  }

  const byId = new Map(projects.map((p) => [p.id, p]));
  const sorted = sections.flatMap(({ folders, root }) =>
    folders.map((project) => ({ project, root, nested: folders.length > 1 })),
  );
  const workspaces = new Map(
    sorted.map(({ project }) => {
      const flat = rows.get(project.id) ?? [];
      let ordered: Thread[] | undefined;
      return [
        project.id,
        {
          count: flat.length,
          status: attention(flat),
          get threads() {
            return (ordered ??= treeOrder(flat, activities));
          },
        },
      ] as const;
    }),
  );

  return (
    query: string,
    sessions: readonly ProjectSession[],
    indexedHits?: ReadonlySet<string>,
    cloud: readonly Conversation[] = [],
    owners?: ReadonlyMap<string, string>,
  ) => {
    const needle = query.trim().toLocaleLowerCase();
    const matches = (value: string) =>
      value.toLocaleLowerCase().includes(needle);
    const named = new Set(
      projects
        .filter((p) => matches(projectTitle(p)) ||
          (!p.projectless && (matches(p.alias || "") || matches(p.name))))
        .map((p) => p.id),
    );
    const hits = new Set(indexedHits);

    if (needle) {
      if (!indexedHits) {
        for (const task of tasks) {
          if (
            !hits.has(task.conversationId) &&
            searchTexts(task).some(matches)
          )
            hits.add(task.conversationId);
        }
      }
      for (const b of branches ?? []) if (matches(b.title)) hits.add(b.id);
    }
    // Drafts and terminals are temporary tabs. Only their titles are searchable.
    const temporary = new Map<string, ProjectSession[]>();
    for (const session of sessions) {
      if (session.kind === "terminal" && byId.get(session.projectId)?.projectless) continue;
      if (needle && !matches(session.title)) continue;
      const bucket = temporary.get(session.projectId) ?? [];
      bucket.push(session);
      temporary.set(session.projectId, bucket);
    }
    const byProject = new Map<string, Conversation[]>();
    for (const conversation of cloud) {
      const owner = owners?.get(conversation.id);
      if (!owner || !byId.has(owner) || byId.get(owner)?.projectless) continue;
      const bucket = byProject.get(owner) ?? [];
      bucket.push(conversation);
      byProject.set(owner, bucket);
    }
    for (const bucket of byProject.values()) {
      bucket.sort(
        (a, b) =>
          Number(!!b.pinnedAt) - Number(!!a.pinnedAt) ||
          Date.parse(b.pinnedAt ?? b.updatedAt) -
            Date.parse(a.pinnedAt ?? a.updatedAt),
      );
    }

    // Group only by main-process registration. A missing parent must never hide a checkout.
    const groups = new Map<
      string,
      { root: LocalProject; workspaces: Workspace[]; nested: boolean }
    >();
    for (const { project, root, nested } of sorted) {
      let group = groups.get(root.id);
      if (!group) {
        group = { root, workspaces: [], nested };
        groups.set(root.id, group);
      }
      const all = named.has(project.id) || named.has(root.id);
      const tree = workspaces.get(project.id)!;
      const tabs = temporary.get(project.id) ?? [];
      const saved = byProject.get(project.id);
      if (!needle) {
        const row: Workspace = {
          project,
          sessions: tabs,
          cloud: saved,
          count: tree.count + tabs.length + (saved?.length ?? 0),
          status: tree.status,
          get threads() {
            return tree.threads;
          },
        };
        group.workspaces.push(row);
        continue;
      }
      const ordered = tree.threads;
      let threads = ordered;
      if (!all) {
        // Keep matches plus every ancestor of a match so the hierarchy stays navigable.
        const keep = new Set<string>();
        for (const row of ordered) {
          if (!hits.has(row.first.conversationId)) continue;
          let id: string | undefined = row.first.conversationId;
          while (id && !keep.has(id)) {
            keep.add(id);
            id = branchByConversation.get(id)?.parentConversationId;
          }
        }
        threads = ordered
          .filter((row) => keep.has(row.first.conversationId))
          .map((row) => ({
            ...row,
            matchesSearch: hits.has(row.first.conversationId),
          }));
      }
      const matchesCloud = all
        ? saved
        : saved?.filter((row) => row.match || matches(row.title));
      if (!all && !threads.length && !tabs.length && !matchesCloud?.length)
        continue;
      const row = { project, threads, sessions: tabs, cloud: matchesCloud };
      group.workspaces.push(row);
    }
    return [...groups.values()].filter((group) => group.workspaces.length);
  };
}

import type { Conversation } from "@best/contracts";
import type { LocalTask } from "@best/desktop-sdk";
import { branchWindow } from "./branch-window";
import {
  attention,
  type ProjectSession,
  type Thread,
  type Workspace,
  type projectGroups,
} from "./project-groups";

export type Browse = {
  projectId: string;
  selected?: string;
  root: string | null;
};
type Group = ReturnType<typeof projectGroups>[number];
type Branch = ReturnType<typeof branchWindow>;
type RowData =
  | { kind: "unassigned"; expanded: boolean }
  | {
      kind: "group";
      group: Group;
      hasChildren: boolean;
      expanded: boolean;
      status?: LocalTask["status"];
    }
  | {
      kind: "workspace";
      workspace: Workspace;
      main: boolean;
      expanded: boolean;
      count: number;
    }
  | { kind: "trail"; branch: Branch }
  | { kind: "session"; session: ProjectSession }
  | { kind: "cloud"; conversation: Conversation }
  | { kind: "thread"; entry: Branch["rows"][number] };
export type HistoryRow = RowData & {
  key: string;
  project: string;
  tree: boolean;
  size: number;
  before: number;
  after: number;
};

export function sessionKey(item: Thread | ProjectSession) {
  return "first" in item
    ? "chat:" + item.first.conversationId
    : "session:" + item.id;
}

export const unassigned = "unassigned";

// Mirrors --ev-row-height in compact density and the --ev-type-caption line.
// The virtualizer needs estimates before a project has ever been mounted.
const rowHeight = 28;
const pathHeight = 18;

export function unassignedConversations(
  cloud: readonly Conversation[],
  owners: ReadonlyMap<string, string>,
  query: string,
) {
  const needle = query.trim().toLocaleLowerCase();
  return cloud.filter((row) =>
    !owners.has(row.id) &&
    (!needle || row.match || row.title.toLocaleLowerCase().includes(needle)),
  );
}

export function historyRows(
  groups: Group[],
  selected: string | undefined,
  browsing: Browse | undefined,
  closed: ReadonlySet<string>,
  search: boolean,
  others: readonly Conversation[] = [],
) {
  const rows: HistoryRow[] = [];
  const countOf = (w: Workspace) =>
    w.count ?? w.threads.length + w.sessions.length + (w.cloud?.length ?? 0);
  for (const group of groups) {
    const { root, workspaces, nested } = group;
    const hasChildren = nested || countOf(workspaces[0]) > 0;
    const expanded = search || !closed.has(root.id);
    const before = rows.length ? 6 : 0;
    const status = expanded
      ? undefined
      : attention(
          workspaces.flatMap((w) => (w.status ? [{ status: w.status }] : [])),
        );
    rows.push({
      kind: "group",
      group,
      key: "project:" + root.id,
      project: root.id,
      hasChildren,
      expanded,
      status,
      tree: false,
      size: rowHeight,
      before,
      after: 0,
    });
    if (!expanded || !hasChildren) continue;
    for (const w of workspaces) {
      const project = w.project.id;
      const count = countOf(w);
      const key = "tree:" + project;
      const show = search || !closed.has(key);
      const common = { project, tree: nested, before: 0, after: 0 };
      if (nested) {
        const showCount = count > 1 && !search;
        const children = count > 0 && (show || count === 1);
        rows.push({
          ...common,
          kind: "workspace",
          key,
          workspace: w,
          main: project === root.id,
          count,
          expanded: show,
          size: showCount ? rowHeight * 2 : rowHeight,
          before: 2,
          after: children ? 0 : 5,
        });
        if (!children) continue;
      }
      const focus =
        browsing?.projectId === project && browsing.selected === selected
          ? browsing.root
          : undefined;
      const branch = branchWindow(w.threads, selected, focus, closed, search);
      if (!branch.root)
        for (const session of w.sessions)
          rows.push({
            ...common,
            kind: "session",
            session,
            key: sessionKey(session),
            size: rowHeight,
          });
      if (branch.root)
        rows.push({
          ...common,
          kind: "trail",
          branch,
          key: "trail:" + project,
          size: rowHeight,
        });
      // Merge only at root boundaries so a reply never leaves its parent.
      const cloud = branch.root ? [] : (w.cloud ?? []);
      let next = 0;
      function appendCloudBefore(activity: number) {
        while (next < cloud.length) {
          const conversation = cloud[next];
          if (
            !conversation.pinnedAt &&
            Date.parse(conversation.updatedAt) < activity
          )
            break;
          rows.push({
            ...common,
            kind: "cloud",
            conversation,
            key: "cloud:" + conversation.id,
            size: rowHeight,
          });
          next++;
        }
      }
      for (const entry of branch.rows) {
        if (!entry.depth)
          appendCloudBefore(
            entry.thread.rootActivity ?? entry.thread.latest.createdAt,
          );
        rows.push({
          ...common,
          kind: "thread",
          entry,
          key: sessionKey(entry.thread),
          size: rowHeight + (search && entry.path ? pathHeight : 0),
        });
      }
      appendCloudBefore(-Infinity);
      if (nested) rows[rows.length - 1].after = 5;
    }
  }
  if (others.length) {
    const expanded = search || !closed.has(unassigned);
    const common = { project: unassigned, tree: false, size: rowHeight, before: 0, after: 0 };
    rows.push({
      ...common,
      kind: "unassigned",
      key: unassigned,
      before: rows.length ? 6 : 0,
      expanded,
    });
    if (expanded)
      for (const conversation of others)
        rows.push({ ...common, kind: "cloud", conversation, key: "cloud:" + conversation.id });
  }
  return rows;
}

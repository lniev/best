import { expect, it } from "vitest";
import type { Conversation } from "@best/contracts";
import type { LocalProject, LocalTask } from "@best/desktop-sdk";
import {
  attention,
  createProjectListing,
  projectGroups,
} from "../../../../../src/renderer/src/agent/project-groups";

const root: LocalProject = {
  id: "root",
  name: "Atlas",
  kind: "worktree",
  favorite: false,
  authorized: true,
  lastOpenedAt: 1,
};
const linked: LocalProject = {
  ...root,
  id: "linked",
  name: "best-pricing-test",
  alias: "报价",
  lastOpenedAt: 3,
  isLinkedWorktree: true,
  parentProjectId: root.id,
};
const task: LocalTask = {
  id: "one",
  projectId: linked.id,
  agentId: "codex",
  conversationId: "conversation",
  modelId: "default",
  prompt: "检查计算",
  status: "completed",
  createdAt: 1,
  events: [{ kind: "answer", seq: 1, text: "使用 Decimal" }],
  changes: [],
};

it("keeps a registered worktree under its own root during search, and visible when that root disappears", () => {
  const other = { ...root, id: "other", favorite: true };
  const projects = [linked, other, root];
  const tasks = [
    task,
    {
      ...task,
      projectId: root.id,
      id: "two",
      conversationId: "other",
      events: [],
    },
  ];
  const groups = projectGroups({ projects, tasks }, "");
  expect(groups.map((g) => g.root.id)).toEqual(["other", "root"]);
  expect(groups[1].workspaces.map((w) => w.project.id)).toEqual([
    "root",
    "linked",
  ]);
  const hits = projectGroups({ projects, tasks }, "decimal");
  expect(hits).toHaveLength(1);
  expect(hits[0].root.id).toBe(root.id);
  expect(hits[0].workspaces.map((w) => w.project.id)).toEqual(["linked"]);
  expect(
    projectGroups({ projects: [other, linked], tasks }, "报价")[0].root.id,
  ).toBe(linked.id);
});

it("groups folders by workspace, searches their names and keeps cloud rows on the owning directory", () => {
  const main = { ...root, workspaceId: "studio", workspaceName: "研发中心", position: 1, folderPosition: 0 };
  const child = {
    ...main, id: "api", name: "Backend", folderPosition: 1, lastOpenedAt: 99, authorized: false,
  };
  const other = { ...root, id: "design", workspaceId: "ui", position: 0 };
  const projects = [child, main, other];
  const tasks = [{ ...task, projectId: child.id }];
  const saved: Conversation = {
    id: "cloud", modelId: "cloud-model", title: "发布记录",
    createdAt: new Date(1).toISOString(), updatedAt: new Date(3).toISOString(), pinnedAt: null,
  };
  const list = createProjectListing({ projects, tasks });
  const find = (query: string) => list(query, [], undefined, [saved], new Map([[saved.id, child.id]]));
  expect(find("").map(({ root }) => root.id)).toEqual([other.id, main.id]);
  const [group] = find("研发中心");
  expect(group).toMatchObject({ root: main, nested: true });
  expect(group.workspaces).toMatchObject([
    { project: main, threads: [] },
    { project: child, threads: [{ first: tasks[0] }], cloud: [saved] },
  ]);
  for (const query of ["backend", "发布记录", "decimal"]) {
    expect(find(query)).toMatchObject([{ root: main, nested: true, workspaces: [{ project: child }] }]);
  }
});

it("keeps unassigned local chats and drafts separate from projects, terminals and cloud history", () => {
  const loose = { ...root, id: "none", name: "internal-only", projectless: true as const, favorite: true };
  const saved: Conversation = {
    id: "cloud", modelId: "model", title: "云端记录", pinnedAt: null,
    createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(),
  };
  const list = createProjectListing({ projects: [loose, root], tasks: [{ ...task, projectId: loose.id }] });
  const sessions = [
    { kind: "draft", id: "draft", projectId: loose.id, title: "未发送" },
    { kind: "terminal", id: "shell", projectId: loose.id, title: "终端" },
  ] as const;
  const groups = list("", sessions, undefined, [saved], new Map([[saved.id, loose.id]]));
  expect(groups.map((group) => group.root.id)).toEqual([root.id, loose.id]);
  expect(groups[1].workspaces[0]).toMatchObject({ count: 2, sessions: [sessions[0]] });
  expect(groups[1].workspaces[0].cloud).toBeUndefined();
  expect(list("无项目", [])[0].root).toBe(loose);
  expect(list("internal-only", [])).toEqual([]);
});

it("does not hide an outstanding approval behind a later queued follow-up", () => {
  const tasks: LocalTask[] = [
    { ...task, status: "waiting" },
    { ...task, id: "queued", status: "queued", prompt: "第二轮", createdAt: 2 },
    {
      ...task,
      id: "running",
      conversationId: "another",
      status: "running",
      createdAt: 3,
    },
  ];
  const [group] = projectGroups({ projects: [root, linked], tasks }, "");
  const rows = group.workspaces[1].threads;
  expect(rows).toHaveLength(2);
  expect(rows[1].first.prompt).toBe("检查计算");
  expect(rows[1].status).toBe("waiting");
  expect(attention(rows)).toBe("waiting");
});

it("keeps cloud history under its registered project when filtering by title, message or project", () => {
  const other = { ...root, id: "other" };
  const list = createProjectListing({
    projects: [root, linked, other],
    tasks: [task],
  });
  const saved: Conversation = {
    id: "conversation",
    modelId: "model",
    title: "Deployment",
    createdAt: new Date(1).toISOString(),
    updatedAt: new Date(2).toISOString(),
    pinnedAt: null,
  };
  const sibling = { ...saved, id: "sibling", title: "Notes" };
  const cloud = [
    saved,
    sibling,
    { ...saved, id: "orphan" },
    { ...saved, id: "web" },
  ];
  const owners = new Map([
    [saved.id, linked.id],
    [sibling.id, other.id],
    ["orphan", "removed"],
  ]);
  const find = (query: string, source = cloud) =>
    list(query, [], new Set(), source, owners).flatMap(
      (group) => group.workspaces,
    );
  expect(find("").map((w) => [w.project.id, w.count])).toEqual([
    [root.id, 0],
    [linked.id, 2],
    [other.id, 1],
  ]);
  expect(find("").flatMap((w) => w.cloud ?? [])).toEqual([saved, sibling]);
  expect(find(" DEPLOY ")).toMatchObject([
    { project: linked, threads: [], cloud: [saved] },
  ]);
  expect(find("报价")).toMatchObject([{ project: linked, cloud: [saved] }]);
  expect(find("atlas").flatMap((w) => w.cloud ?? [])).toEqual([saved, sibling]);
  const hit = {
    ...sibling,
    match: { messageId: "message", partId: "part", snippet: "Found in body" },
  };
  expect(find("body", [hit])).toMatchObject([{ project: other, cloud: [hit] }]);
  expect(find("unknown")).toEqual([]);
});

it("keeps temporary tabs under their own project even with matching names and no history", () => {
  const other = { ...root, id: "other" };
  const snapshot = { projects: [root, linked, other], tasks: [] };
  const sessions = [
    {
      kind: "draft",
      projectId: root.id,
      id: "draft-1",
      agentId: "codex",
      title: "草稿",
    },
    {
      kind: "draft",
      projectId: other.id,
      id: "draft-2",
      agentId: "codex",
      title: "草稿",
    },
    {
      kind: "terminal",
      projectId: linked.id,
      id: "pty",
      title: "Build",
      phase: "running",
    },
    { kind: "terminal", projectId: "removed", id: "orphan", title: "Build" },
  ] as const;
  const groups = projectGroups(snapshot, "", sessions);
  expect(
    groups.map((g) => [
      g.root.id,
      g.workspaces.flatMap((w) => w.sessions.map((s) => s.id)),
    ]),
  ).toEqual([
    ["root", ["draft-1", "pty"]],
    ["other", ["draft-2"]],
  ]);
  const filtered = projectGroups(snapshot, " build ", sessions);
  expect(filtered).toHaveLength(1);
  expect(filtered[0].root.id).toBe(root.id);
  expect(filtered[0].workspaces).toEqual([
    { project: linked, threads: [], sessions: [sessions[2]] },
  ]);
  expect(projectGroups(snapshot, "running", sessions)).toEqual([]);
  expect(projectGroups(snapshot, "codex", sessions)).toEqual([]);
});

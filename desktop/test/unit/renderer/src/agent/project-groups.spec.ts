import { expect, it } from "vitest";
import type { LocalProject, LocalTask } from "@best/desktop-sdk";
import {
  attention,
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

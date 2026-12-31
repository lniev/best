import { expect, it } from "vitest";
import type { LocalBranch, LocalProject, LocalTask } from "@best/desktop-sdk";
import {
  movableThreads,
  reorderProjects,
  sidebarProjects,
} from "../../../../../src/renderer/src/agent/sidebar-projects";

const main: LocalProject = {
  id: "main", workspaceId: "A", position: 0, folderPosition: 0,
  name: "App", kind: "worktree", favorite: false, lastOpenedAt: 1, authorized: true,
};
const checkout = {
  ...main, id: "checkout", workspaceId: "B", position: 1, parentProjectId: main.id,
  isLinkedWorktree: true, lastOpenedAt: 99,
};
const docs = { ...main, id: "docs", workspaceId: "C", position: 2 };
const extra = { ...main, id: "secondary", folderPosition: 1 };
const loose = { ...main, id: "none", workspaceId: undefined, projectless: true as const };

it("keeps standalone linked checkouts nested but preserves explicit multi-directory groups", () => {
  const group = (projects: LocalProject[]) =>
    sidebarProjects(projects).map(({ folders }) => folders.map(({ id }) => id));
  expect(group([docs, checkout, extra, main, loose])).toEqual([
    ["main", "secondary", "checkout"], ["docs"], ["none"],
  ]);
  expect(group([docs, checkout, main, { ...extra, workspaceId: "B" }])).toEqual([
    ["main"], ["checkout", "secondary"], ["docs"],
  ]);
  expect(group([docs, checkout])).toEqual([["checkout"], ["docs"]]);
});

it("reorders only visible workspace IDs and rejects missing, virtual and unchanged drops", () => {
  const groups = sidebarProjects([checkout, extra, main, loose, docs]);
  expect(reorderProjects(groups, "docs", "main", "before")).toEqual(["C", "A"]);
  expect(reorderProjects(groups, "main", "docs", "after")).toEqual(["C", "A"]);
  expect(reorderProjects(groups, "main", "docs", "before")).toBeUndefined();
  for (const id of ["missing", "none", "checkout", "secondary", "main"])
    expect(reorderProjects(groups, id, "main", "after")).toBeUndefined();
  expect(groups.map(({ root }) => root.id)).toEqual(["main", "docs", "none"]);
});

it("allows only native roots, blocking the entire family while a nested conversation is busy", () => {
  const task: LocalTask = {
    id: "one", conversationId: "root", projectId: main.id, agentId: "codex", modelId: "default",
    prompt: "工作", events: [], changes: [], status: "completed", createdAt: 1,
  };
  const child: LocalBranch = {
    id: "child", projectId: main.id, kind: "branch", parentConversationId: "root", throughTaskId: task.id,
    title: "分支", createdAt: 2, agentId: "codex", ancestorTaskIds: [],
  };
  const branches = [child, { ...child, id: "nested", kind: "side" as const, parentConversationId: "child" }];
  const tasks = [task, { ...task, id: "two", conversationId: "retired", agentId: "best-local" as const }];
  expect(movableThreads({ tasks, branches })).toEqual(new Set(["root"]));
  for (const status of ["running", "waiting", "queued", "scheduled"] as const) {
    const busy = { ...task, id: "three", conversationId: "nested", status };
    expect(movableThreads({ tasks: [...tasks, busy], branches }).size).toBe(0);
  }
});

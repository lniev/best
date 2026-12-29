import { expect, it } from "vitest";
import type { LocalProject, LocalTask, LocalBranch } from "@best/desktop-sdk";
import { historyRows } from "../../../../../src/renderer/src/agent/history-rows";
import {
  createProjectListing,
  type ProjectSession,
} from "../../../../../src/renderer/src/agent/project-groups";

const project: LocalProject = {
  id: "p",
  name: "Atlas",
  authorized: true,
  kind: "worktree",
  favorite: false,
  lastOpenedAt: 1,
};
const task: LocalTask = {
  id: "a",
  conversationId: "a",
  agentId: "codex",
  modelId: "default",
  status: "waiting",
  prompt: "Parent",
  createdAt: 1,
  projectId: "p",
  events: [],
  changes: [],
};
const branch: LocalBranch = {
  id: "b",
  kind: "branch",
  title: "Child",
  parentConversationId: "a",
  projectId: "p",
  throughTaskId: "a",
  createdAt: 2,
  agentId: "kimi",
  ancestorTaskIds: [],
};
const terminal: ProjectSession = {
  id: "shell",
  kind: "terminal",
  title: "Terminal",
  projectId: "p",
  phase: "running",
};
it("keeps stable keys through folds, preserving status without materializing a closed workspace", () => {
  const listing = createProjectListing({
    projects: [project],
    tasks: [task],
    branches: [branch],
  });
  const groups = listing("", [terminal]);
  const folded = historyRows(
    groups,
    undefined,
    undefined,
    new Set(["chat:a"]),
    false,
  );
  expect(folded.map((r) => r.key)).toEqual([
    "project:p",
    "session:shell",
    "chat:a",
  ]);
  const tree = groups[0].workspaces[0].threads;
  expect(listing("", [])[0].workspaces[0].threads).toBe(tree);
  const closed = listing("", [terminal]);
  Object.defineProperty(closed[0].workspaces[0], "threads", {
    get() {
      throw new Error("materialized folded tree");
    },
  });
  expect(
    historyRows(closed, undefined, undefined, new Set(["p"]), false),
  ).toMatchObject([{ key: "project:p", status: "waiting" }]);
  const searched = historyRows(
    listing("child", [], new Set()),
    undefined,
    undefined,
    new Set(["p", "chat:a"]),
    true,
  );
  expect(searched).toMatchObject([
    { key: "project:p" },
    { key: "chat:b", size: 43, entry: { path: "Parent" } },
  ]);
});
it("tracks the active three-level branch window and scopes collapse to the right worktree", () => {
  const tree = {
    ...project,
    id: "linked",
    parentProjectId: "p",
    isLinkedWorktree: true,
  };
  const listing = createProjectListing({
    projects: [project, tree],
    tasks: [task],
    branches: [
      branch,
      { ...branch, id: "c", parentConversationId: "b" },
      { ...branch, id: "d", parentConversationId: "c" },
    ],
  });
  const groups = listing("", [
    terminal,
    { ...terminal, id: "two", projectId: "linked" },
  ]);
  const rows = historyRows(groups, undefined, undefined, new Set(), false);
  expect(rows.map((r) => r.key)).toEqual([
    "project:p",
    "tree:p",
    "session:shell",
    "chat:a",
    "chat:b",
    "chat:c",
    "tree:linked",
    "session:two",
  ]);
  expect(rows.find((r) => r.key === "chat:c")).toMatchObject({
    size: 26,
    entry: { enter: true },
  });
  expect(
    historyRows(groups, "d", undefined, new Set(), false).map((r) => r.key),
  ).toContain("trail:p");
  expect(
    historyRows(groups, undefined, undefined, new Set(["tree:p"]), false).map(
      (r) => r.key,
    ),
  ).toEqual(["project:p", "tree:p", "tree:linked", "session:two"]);
});

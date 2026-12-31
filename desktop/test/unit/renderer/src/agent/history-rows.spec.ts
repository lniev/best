import { expect, it } from "vitest";
import type { Conversation } from "@best/contracts";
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

function cloudChat(
  id: string,
  updatedAt: number,
  pinnedAt?: number,
): Conversation {
  return {
    id,
    title: id,
    modelId: "model",
    createdAt: new Date(1).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
    pinnedAt: pinnedAt === undefined ? null : new Date(pinnedAt).toISOString(),
  };
}

it("interleaves pinned and recent history without splitting branches or hiding drafts", () => {
  const listing = createProjectListing({
    projects: [project],
    tasks: [task, { ...task, id: "c", conversationId: "c", createdAt: 3 }],
    branches: [{ ...branch, createdAt: 5 }],
  });
  const draft: ProjectSession = {
    id: "new",
    projectId: project.id,
    title: "新对话",
    kind: "draft",
    agentId: "cloud",
  };
  const cloud = [
    cloudChat("older", 2),
    cloudChat("a", 4),
    cloudChat("newest", 6),
    cloudChat("pinned", 1, 7),
  ];
  const owners = new Map(cloud.map((c) => [c.id, project.id]));
  const groups = listing("", [draft, terminal], undefined, cloud, owners);
  const keys = (folds: string[]) =>
    historyRows(groups, undefined, undefined, new Set(folds), false).map(
      (r) => r.key,
    );
  const order = [
    "project:p",
    "session:new",
    "session:shell",
    "cloud:pinned",
    "cloud:newest",
    "chat:a",
    "chat:b",
    "cloud:a",
    "chat:c",
    "cloud:older",
  ];
  expect(keys([])).toEqual(order);
  expect(keys(["chat:a"])).toEqual(order.filter((key) => key !== "chat:b"));
  expect(keys(["p"])).toEqual(["project:p"]);
  expect(
    historyRows(
      groups,
      "a",
      { projectId: "p", selected: "a", root: "a" },
      new Set(),
      false,
    ).map((r) => r.key),
  ).toEqual(["project:p", "trail:p", "chat:a", "chat:b"]);
});

it("keeps a cloud-only worktree expandable and reveals its matches through folds", () => {
  const linked = { ...project, id: "linked", parentProjectId: project.id };
  const listing = createProjectListing({
    projects: [project, linked],
    tasks: [],
  });
  const cloud = [cloudChat("alpha", 1), cloudChat("beta", 2)];
  const owners = new Map(cloud.map((c) => [c.id, linked.id]));
  const rows = (query: string) =>
    historyRows(
      listing(query, [], undefined, cloud, owners),
      undefined,
      undefined,
      new Set(["tree:linked"]),
      !!query,
    );
  expect(rows("")).toMatchObject([
    { key: "project:p" },
    { key: "tree:p", count: 0 },
    { key: "tree:linked", count: 2, expanded: false },
  ]);
  expect(rows("alpha")).toMatchObject([
    { key: "project:p" },
    { key: "tree:linked", count: 1, expanded: true },
    { key: "cloud:alpha", size: 28, project: linked.id, tree: true },
  ]);
});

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
    { key: "chat:b", size: 28 + 18, entry: { path: "Parent" } },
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
    size: 28,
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

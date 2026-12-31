import { expect, it } from "vitest";
import type { LocalProject } from "@best/desktop-sdk";
import {
  moveCloudConversation,
  projectDrafts,
  reconcileCloudProjects,
  restoreCloudProjects,
} from "../../../../../src/renderer/src/agent/cloud-projects";
import {
  historyRows,
  unassigned,
  unassignedConversations,
} from "../../../../../src/renderer/src/agent/history-rows";

const project: LocalProject = {
  id: "a",
  name: "Docs",
  authorized: true,
  kind: "worktree",
  favorite: false,
  lastOpenedAt: 1,
};
const projects = [project, { ...project, id: "b" }];

it("binds only the submitted slot, without replaying creation over a manual move", () => {
  const draft = restoreCloudProjects();
  draft.drafts.set("one", "a").set("two", "b").set("three", "a");
  expect(projectDrafts(draft.drafts).map((d) => [d.id, d.title])).toEqual([
    ["one", "Everon Cloud · 新对话"],
    ["two", "Everon Cloud · 新对话"],
    ["three", "Everon Cloud · 新对话 2"],
  ]);
  expect(reconcileCloudProjects(draft, projects, {})).toBe(draft);
  const created = { id: "saved", slot: "two" };
  const sent = reconcileCloudProjects(draft, projects, { created });
  expect([...sent.owners]).toEqual([["saved", "b"]]);
  expect([...sent.drafts.keys()]).toEqual(["one", "three"]);
  const moved = moveCloudConversation(sent, "saved", "a");
  expect(reconcileCloudProjects(moved, projects, { created })).toBe(moved);
  expect(moved.owners.get("saved")).toBe("a");
  expect(reconcileCloudProjects(moved, projects, { removed: "saved" }).owners.size).toBe(0);
});

it("restores membership across pagination and revocation, and unlinks removed projects", () => {
  const restored = restoreCloudProjects({
    tabs: [], side: "hidden", width: 360, height: 224,
    cloudProjects: { old: "a", missing: "b" },
  });
  const result = reconcileCloudProjects(restored, [{ ...project, authorized: false }], {});
  expect([...result.owners]).toEqual([["old", "a"]]);
  expect(moveCloudConversation(result, "old").owners.size).toBe(0);
});

it("shows no empty group and keeps unassigned web history searchable and collapsible", () => {
  const web = {
    id: "web", title: "Invoice", modelId: "model", pinnedAt: null,
    createdAt: new Date(1).toISOString(), updatedAt: new Date(2).toISOString(),
  };
  const owned = { ...web, id: "saved" };
  const owners = new Map([["saved", "a"]]);
  const rows = (query: string, closed: string[]) =>
    historyRows([], undefined, undefined, new Set(closed), !!query,
      unassignedConversations([web, owned], owners, query)).map((row) => row.key);
  expect(rows("other", [])).toEqual([]);
  expect(rows("", [unassigned])).toEqual([unassigned]);
  expect(rows("invoice", [unassigned])).toEqual([unassigned, "cloud:web"]);
  owners.set("web", "a");
  expect(rows("", [])).toEqual([]);
});

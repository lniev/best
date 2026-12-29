import { describe, expect, it } from "vitest";
import type {
  LocalBranch,
  LocalProject,
  LocalSnapshot,
  LocalTask,
} from "@best/contracts";
import { projectGroups } from "../../../../../src/renderer/src/agent/project-groups";
import {
  branchHead,
  inheritedTurns,
  listingTasks,
} from "../../../../../src/renderer/src/agent/branch-state";
import { selectedAgentId } from "../../../../../src/renderer/src/agent/selection";

const project: LocalProject = {
  id: "p",
  name: "P",
  authorized: true,
  kind: "folder",
  favorite: false,
  lastOpenedAt: 1,
};

function task(id: string, conversationId: string, prompt: string): LocalTask {
  return {
    id,
    conversationId,
    projectId: "p",
    prompt,
    agentId: "codex",
    modelId: "default",
    createdAt: 1,
    status: "completed",
    events: [{ kind: "answer", text: "demo", seq: 1 }],
    changes: [],
  };
}

function branch(
  id: string,
  parentConversationId: string,
  throughTaskId: string,
  ancestorTaskIds: string[],
  title: string,
): LocalBranch {
  return {
    id,
    projectId: "p",
    parentConversationId,
    throughTaskId,
    kind: "branch",
    title,
    createdAt: 1,
    agentId: "codex",
    ancestorTaskIds,
  };
}

const tasks: LocalTask[] = [
  task("a1", "a", "root one"),
  task("a2", "a", "root two"),
  task("b1", "b", "child one"),
];

const branches: LocalBranch[] = [
  branch("b", "a", "a1", [], "child branch"),
  branch("c", "b", "b1", ["a1"], "grandchild branch"),
];

const snapshot: LocalSnapshot = {
  projects: [project],
  tasks,
  branches,
} as LocalSnapshot;

function threads() {
  return projectGroups(snapshot, "")[0]?.workspaces[0]?.threads ?? [];
}

describe("branch tree", () => {
  it("orders conversations with depth and ancestors", () => {
    const grouped = projectGroups(snapshot, "");
    const list = grouped.at(0)?.workspaces[0]?.threads ?? [];
    expect(list.map((t) => t.first.conversationId)).toEqual(["a", "b", "c"]);
    expect(list.map((t) => t.depth)).toEqual([0, 1, 2]);
    expect(list[2]?.hasChildren).toBe(false);
  });

  it("inherits only answered prefix tasks", () => {
    expect(inheritedTurns(snapshot, branches[1])).toEqual([tasks[0], tasks[2]]);
  });

  it("keeps ancestors when searching a grandchild title", () => {
    const filtered = projectGroups(snapshot, "grandchild");
    const list = filtered.at(0)?.workspaces[0]?.threads ?? [];
    expect(list.map((t) => t.first.conversationId)).toEqual(["a", "b", "c"]);
  });

  it("resolves empty branch head and selected agent", () => {
    const head = branchHead(snapshot, "c");
    expect(head?.conversationId).toBe("c");
    expect(listingTasks(snapshot).some((t) => t.conversationId === "c")).toBe(
      true,
    );
    expect(selectedAgentId(snapshot, "c")).toBe("codex");
    expect(
      threads().find((t) => t.first.conversationId === "c")?.branchKind,
    ).toBe("branch");
  });

  it("does not fabricate history for the empty branch", () => {
    const list = threads();
    expect(list.filter((t) => t.first.conversationId === "c")).toHaveLength(1);
    expect(snapshot.tasks.some((t) => t.conversationId === "c")).toBe(false);
  });
});

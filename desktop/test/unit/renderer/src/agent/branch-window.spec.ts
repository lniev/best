import { describe, expect, it } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import type { Thread } from "../../../../../src/renderer/src/agent/project-groups";
import { branchWindow } from "../../../../../src/renderer/src/agent/branch-window";

const makeThread = (
  id: string,
  depth: number,
  options: {
    parentConversationId?: string;
    hasChildren?: boolean;
    matchesSearch?: boolean;
  } = {},
): Thread => {
  const task: LocalTask = {
    id,
    agentId: "codex",
    conversationId: id,
    projectId: "p",
    modelId: "default",
    createdAt: 1,
    prompt: `名称${id}`,
    status: "completed",
    events: [],
    changes: [],
  };
  return {
    first: task,
    latest: task,
    status: task.status,
    depth,
    hasChildren: options.hasChildren ?? false,
    ...(options.parentConversationId !== undefined
      ? { parentConversationId: options.parentConversationId }
      : {}),
    ...(options.matchesSearch !== undefined
      ? { matchesSearch: options.matchesSearch }
      : {}),
  };
};

const chain = (length: number, prefix: string): Thread[] => {
  const threads: Thread[] = [];
  for (let index = 0; index < length; index += 1) {
    const id = `${prefix}${index}`;
    threads.push(
      makeThread(id, index, {
        ...(index > 0 ? { parentConversationId: `${prefix}${index - 1}` } : {}),
        hasChildren: index < length - 1,
      }),
    );
  }
  return threads;
};

describe("branchWindow", () => {
  const all = [...chain(7, "a"), makeThread("b", 0)];
  const run = (focus: string | null | undefined, selected?: string) =>
    branchWindow(all, selected, focus, new Set(), false);
  it("展示折叠后的根分支与子项数量", () => {
    const rows = run(null).rows;
    expect(rows.map((r) => r.thread.first.conversationId)).toEqual([
      "a0",
      "a1",
      "a2",
      "b",
    ]);
    expect(rows[2].enter).toBe(true);
    expect(rows[2].children).toBe(1);
  });
  it("聚焦分支窗口与上下移动", () => {
    expect(run("a2").rows.map((r) => r.thread.first.conversationId)).toEqual([
      "a2",
      "a3",
      "a4",
    ]);
    expect(run("a2").rows.map((r) => r.depth)).toEqual([0, 1, 2]);
    expect(run("a4").up).toBe("a2");
    expect(run("a2").up).toBeNull();
  });
  it("未指定焦点时按选中项自动聚焦并应用关闭集合", () => {
    const auto = run(undefined, "a6");
    const ids = auto.rows.map((r) => r.thread.first.conversationId);
    expect(ids).toContain("a4");
    expect(ids).toContain("a6");
    const closed = branchWindow(
      all,
      undefined,
      null,
      new Set(["chat:a0"]),
      false,
    );
    expect(closed.rows.map((r) => r.thread.first.conversationId)).toEqual([
      "a0",
      "b",
    ]);
  });
  it("搜索结果忽略作用域和关闭集合", () => {
    const searched = all.map((t) => ({
      ...t,
      matchesSearch: t.first.conversationId === "a6",
    }));
    const rows = branchWindow(
      searched,
      undefined,
      null,
      new Set(["chat:a0", "chat:a5"]),
      true,
    ).rows;
    expect(rows.map((r) => r.thread.first.conversationId)).toEqual(["a6"]);
    expect(rows[0].depth).toBe(0);
    expect(rows[0].path).toContain("a5");
  });
});

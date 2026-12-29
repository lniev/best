import { it, expect } from "vitest";
import { summarize, sideChats } from "../../../../../src/renderer/src/workbench/summary-model";
import type { LocalTask, LocalSnapshot } from "@best/desktop-sdk";

const task = (over: Partial<Record<string, unknown>> = {}) =>
  ({ id: "t1", agentId: "codex", status: "running", createdAt: 1, events: [], changes: [], ...over }) as unknown as LocalTask;

it("sideChats 只返回直接子侧聊，排除归档与 branch", () => {
  const b = (id: string, over: Partial<{ projectId: string; parentConversationId: string | null; kind: "side" | "branch"; title: string; createdAt: number }> = {}) => ({
    id, projectId: "p1", parentConversationId: "c1", kind: "side" as const, title: `t-${id}`, createdAt: 1, ...over,
  });
  const snap = {
    branches: [
      b("c1", { parentConversationId: null }),
      b("c3"),
      b("c4", { kind: "branch" }),
      b("c2"),
      b("c5", { projectId: "p2" }),
      b("c6", { parentConversationId: "c9" }),
    ],
    archivedConversations: [{ conversationId: "c2" }],
  } as unknown as LocalSnapshot;
  const out = sideChats(snap, "p1", "c1");
  expect(out.map((x) => x.id)).toEqual(["c3"]);
});

it("同一 provider+key 的代理去重，保留旧任务、新结果与 label，父中断传递 interrupted", () => {
  const first = task({
    id: "t1", status: "interrupted",
    events: [{ seq: 1, kind: "progress", text: "raw", activity: { id: "a1", action: "tool", state: "running", subagent: { key: "k1", stage: "spawn", task: "old task" } } }],
  });
  const second = task({
    id: "t2", status: "completed",
    events: [{ seq: 2, kind: "progress", text: "已执行命令", activity: { id: "a1", action: "tool", state: "completed", subagent: { key: "k1", stage: "update", result: "done" } } }],
  });
  const { agents } = summarize([first, second], true);
  expect(agents).toHaveLength(1);
  expect(agents[0].id).toBe("codex:k1");
  expect(agents[0].task).toBe("old task");
  expect(agents[0].result).toBe("done");
  expect(agents[0].stages[agents[0].stages.length - 1]).toMatchObject({
    stage: "update", label: "已执行命令", state: "completed",
  });
  const single = summarize([first], true);
  expect(single.agents[0].state).toBe("interrupted");
});

it("普通搜索 activity 同任务只计 1 次，不同任务同 activity.id 另算，且不泄漏原始 text", () => {
  const ev = (seq: number, id: string, text: string) =>
    ({ seq, kind: "progress", text, activity: { id, action: "search", state: "completed" } });
  const { sources } = summarize([
    task({ id: "t1", events: [ev(1, "s1", "SECRET1"), ev(2, "s1", "SECRET1")] }),
    task({ id: "t2", events: [ev(3, "s1", "SECRET2")] }),
  ], false);
  expect(sources).toHaveLength(1);
  expect(sources[0]).toMatchObject({ label: "搜索文件", count: 2 });
  expect(JSON.stringify(sources)).not.toContain("SECRET");
});

it("未授权不包含文件路径和子 Agent 任务", () => {
  const t = task({
    events: [{ seq: 1, kind: "progress", text: "p", activity: { id: "a1", action: "tool", state: "running", subagent: { key: "k1", stage: "spawn", task: "SECRET_TASK" } } }],
    context: [{ kind: "file", label: "SECRET_DIR/visible.md" }],
  });
  const out = summarize([t], false);
  const json = JSON.stringify(out);
  expect(json).not.toContain("SECRET_DIR");
  expect(json).not.toContain("SECRET_TASK");
});

it("未撤销 diff 累计文件数、增删数，忽略 undone", () => {
  const diff = (add: string, del: string) =>
    `diff --git a/${add} b/${add}\n--- a/${add}\n+++ b/${add}\n@@ -1,1 +1,1 @@\n-${del}\n+${add}\n`;
  const { changes } = summarize([
    task({ changes: [
      { path: "a.ts", diff: diff("x", "y"), undone: false },
      { path: "b.ts", diff: diff("z", "w"), undone: true },
    ] }),
  ], false);
  expect(changes).toEqual({ files: 1, additions: 1, deletions: 1, partial: false });
});

it("已授权时来源按标签归类并去重，失败搜索不计入", () => {
  const ev = (seq: number, action: string, state: string, id: string, text: string) =>
    ({ seq, kind: "progress", text, activity: { id, action, state } });
  const { sources } = summarize([
    task({
      events: [
        ev(1, "search", "completed", "s1", "搜索网页"),
        ev(2, "search", "completed", "s1", "搜索网页"),
        ev(3, "read", "completed", "r1", "读取文件"),
        ev(4, "tool", "completed", "m1", "MCP 工具 · github"),
        ev(5, "search", "failed", "f1", "搜索网页"),
      ],
    }),
  ], true);
  expect(sources.map((s) => ({ kind: s.kind, label: s.label, count: s.count }))).toEqual([
    { kind: "search", label: "网页搜索", count: 1 },
    { kind: "read", label: "读取文件", count: 1 },
    { kind: "tool", label: "github", count: 1 },
  ]);
  expect(sources.map((s) => s.label)).not.toContain("调用工具");
});

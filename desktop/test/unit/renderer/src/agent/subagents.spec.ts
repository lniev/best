import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import { hasTaskAnswer, taskMessages } from "../../../../../src/shared/task-parts";
import { localAnswerText } from "../../../../../src/renderer/src/agent/part-text";
import { searchTexts } from "../../../../../src/renderer/src/agent/sidebar-source";
import { timelineReplies } from "../../../../../src/renderer/src/agent/subagents";

type Event = LocalTask["events"][number];
type Activity = NonNullable<Event["activity"]>;
type Child = NonNullable<Activity["subagent"]>;

function child(
  seq: number,
  key: string,
  state: Activity["state"],
  fields: Omit<Child, "key"> = {},
  text = "内部工具参数",
): Event {
  return {
    seq, kind: "progress", text,
    activity: { action: "tool", id: "tool:" + key, state, subagent: { key, ...fields } },
  };
}

function turn(events: Event[], status: LocalTask["status"] = "running"): LocalTask {
  return {
    id: randomUUID(), projectId: randomUUID(), conversationId: randomUUID(),
    prompt: "评估功能", status, agentId: "codex", modelId: "parent",
    createdAt: 1, events, changes: [],
  };
}

function timeline(task: LocalTask, authorized = true) {
  return timelineReplies(task, taskMessages(task).slice(1), authorized);
}

it("shows a child before the first answer and updates its original row across parallel events", () => {
  const task = turn([
    child(1, "secret-id", "running", {
      stage: "spawn", recordedAt: 1000, name: "audit_changes", task: "请检查本次改动。内部细节", model: "worker",
    }),
  ]);
  const [running] = timeline(task);
  expect(running.delegation?.items).toMatchObject([
    { title: "检查本次改动", status: "running", startedAt: 1000, stages: ["已启动"] },
  ]);
  expect(hasTaskAnswer(task)).toBe(false);
  task.events.push(
    child(2, "b", "pending", { stage: "spawn", name: "check_tests", recordedAt: 1200 }),
    child(3, "secret-id", "running", { recordedAt: 1300 }, "已执行命令"),
    child(4, "secret-id", "running", { recordedAt: 1400 }, "已执行命令"),
    child(5, "secret-id", "completed", { result: "结果摘要", recordedAt: 2000 }),
    child(6, "secret-id", "running", { recordedAt: 2200 }),
    child(7, "b", "failed", { recordedAt: 2700 }),
    { seq: 8, kind: "answer", text: "主回复" },
  );
  task.status = "completed";
  const [done] = timeline(task);
  expect(done.id).toBe(running.id);
  expect(done.content).toMatchObject([{ type: "markdown", text: "主回复" }]);
  const items = done.delegation!.items;
  expect(items).toMatchObject([
    { id: running.delegation!.items[0].id, title: "检查本次改动", status: "completed", provider: "Codex",
      task: "请检查本次改动。内部细节", model: "worker", result: "结果摘要",
      stages: ["已启动", "已执行命令", "已完成"], startedAt: 1000, finishedAt: 2000 },
    { title: "check tests", status: "failed", startedAt: 1200, finishedAt: 2700 },
  ]);
  expect(JSON.stringify(items)).not.toMatch(/secret-id|内部工具参数/);
  expect(localAnswerText(task)).toBe("主回复");
  expect(searchTexts(task).join("")).not.toMatch(/结果摘要|内部细节|内部工具参数/);
});

it("splits the displayed text around the first delegation while preserving the saved answer", () => {
  const task = turn([
    { seq: 1, kind: "answer", text: "派发前" },
    child(2, "a", "running", { stage: "spawn" }),
    { seq: 3, kind: "answer", text: "派发后" },
    child(4, "a", "completed", { result: "只在详情显示" }),
    { seq: 5, kind: "answer", text: "结束" },
  ], "completed");
  task.partMessages = taskMessages(task);
  task.partsVersion = 1;
  const original = structuredClone(task);
  const [reply] = timeline(task);
  expect(reply.delegation?.before).toMatchObject([{ text: "派发前" }]);
  expect(reply.content).toMatchObject([{ text: "派发后结束" }]);
  expect(localAnswerText(task)).toBe("派发前派发后结束");
  expect(task).toEqual(original);
  expect(JSON.stringify(task.partMessages)).not.toContain("只在详情显示");
});

it("keeps a child across steers and starts a distinct group for the new user message", () => {
  const task = turn([
    child(1, "a", "running", { stage: "spawn", name: "检查样式" }),
    { seq: 2, kind: "steer", text: "追加输入" },
    child(3, "b", "running", { stage: "spawn" }),
    child(4, "a", "completed", { result: "第一项结果" }),
    { seq: 5, kind: "answer", text: "第二项回复" },
  ]);
  const [before, user, after] = timeline(task);
  expect(before.delegation?.items).toMatchObject([{ title: "检查样式", result: "第一项结果" }]);
  expect(user.content).toMatchObject([{ text: "追加输入" }]);
  expect(after.delegation?.items).toMatchObject([{ status: "running" }]);
  expect(after.content).toMatchObject([{ text: "第二项回复" }]);
});

it("preserves preview ordering, image ownership, regular activity and file changes", () => {
  const image = randomUUID();
  const task = turn([
    { seq: 1, kind: "answer", text: '前\uE200visualize\uE202{"path":"test.html"}\uE201' },
    { seq: 2, kind: "command", text: "命令" },
    child(3, "a", "completed"),
    { seq: 4, kind: "progress", text: "已生成图片", executionImageIds: [image] },
    { seq: 5, kind: "answer", text: "后" },
  ], "completed");
  task.changes = [{ id: randomUUID(), path: "test.html", diff: "", undone: false }];
  const [row] = timeline(task);
  expect(row.delegation?.before.map((item) => item.type)).toEqual(["markdown", "visualization", "tool"]);
  expect(row.generation?.ids).toEqual([image]);
  expect(row.content).toMatchObject([{ text: "后" }]);
  expect(row.files).toMatchObject([{ type: "file_changes" }]);
});

it("omits unknown timing, masks restricted metadata and settles stale children with the parent", () => {
  const task = turn([
    child(1, "a", "running", { name: "私有名称", stage: "spawn", task: "私有内容", model: "私有型号" }),
    child(2, "b", "completed", { result: "私有结果", recordedAt: 10 }),
  ], "completed");
  const items = timeline(task, false)[0].delegation!.items;
  expect(items).toMatchObject([
    { title: "子智能体 1", status: "interrupted", restricted: true },
    { title: "子智能体 2", status: "completed", restricted: true },
  ]);
  expect(JSON.stringify(items)).not.toMatch(/私有|startedAt|finishedAt|内部工具参数/);
  for (const [status, label] of [
    ["cancelled", "已停止"], ["failed", "失败"], ["interrupted", "已中断"],
  ] as const) {
    const child = timeline({ ...task, status })[0].delegation!.items[0];
    expect(child.status).toBe(status);
    expect(child.stages).toEqual(["已启动", label]);
    expect(child.finishedAt).toBeUndefined();
  }
});

it("strips Kimi protocol headers and never fabricates a missing result", () => {
  const task = turn([
    child(1, "a", "completed", { result: "actual_subagent_type=worker\nstop_reason=end\n[summary]\n已核对" }),
    child(2, "b", "completed", { name: "Agent" }),
  ], "completed");
  task.agentId = "kimi";
  const items = timeline(task)[0].delegation!.items;
  expect(items[0].result).toBe("已核对");
  expect(items[1].result).toBeUndefined();
  expect(JSON.stringify(items)).not.toMatch(/actual_subagent_type|stop_reason/);
});

it("keeps timing and status tied to the observed attempt rather than late frames", () => {
  const task = turn([
    child(1, "a", "running", { stage: "spawn" }),
    child(2, "a", "running", { recordedAt: 1100 }),
    child(3, "a", "completed", { recordedAt: 2200, result: "首次结果" }),
    child(4, "b", "running", { stage: "spawn", recordedAt: 1200 }),
    child(5, "b", "pending", { recordedAt: 1300 }),
    child(6, "c", "running", { stage: "spawn", recordedAt: 1700 }),
    child(7, "c", "completed", { recordedAt: 1600 }),
  ]);
  const items = timeline(task)[0].delegation!.items;
  expect(items[0].startedAt).toBeUndefined();
  expect(items[0].finishedAt).toBeUndefined();
  expect(items[1].status).toBe("running");
  expect(items[2].finishedAt).toBeUndefined();
  task.events.push(child(8, "a", "running", { stage: "send", recordedAt: 3000 }));
  const updated = timeline(task)[0].delegation!.items[0];
  expect(updated.id).toBe(items[0].id);
  expect(updated.status).toBe("running");
  expect(updated.result).toBeUndefined();
  expect(updated.startedAt).toBe(3000);
});

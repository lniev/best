import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ChatActivity,
  ChatActivityPart,
  ChatMessage,
} from "@best/contracts";
import { cloudMessageParts } from "@best/message-core";
import {
  collectCloudSubagents,
  inlineCloudParts,
  inlineCloudSubagents,
} from "../../../../src/chat/_lib/cloud-subagents";
import { answerBlocks } from "../../../../src/chat/_lib/activity-groups";

const id = () => crypto.randomUUID();
const now = new Date().toISOString();
const model = id();
const option = { id: model, name: "工作模型", isDefault: true };
const catalog = {
  kind: "select" as const,
  selected: option,
  revoked: false,
  options: [option],
};
const tool = { kind: "tool", name: "bash", status: "completed" } as const;
type SubagentActivity = Extract<ChatActivity, { kind: "subagent" }>;
const sub = (status: SubagentActivity["status"]): SubagentActivity => ({
  kind: "subagent",
  name: "子智能体",
  agent: "analyst",
  status,
});
const part = (
  data: ChatActivity,
  eventId: string = id(),
): ChatActivityPart => ({ id: eventId, type: "data-activity", data });

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: id(),
    conversationId: id(),
    parentId: id(),
    clientMessageId: id(),
    role: "assistant",
    modelId: model,
    content: "",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("keeps the latest terminal snapshot, ignores late active ones and separates messages", () => {
  const conversationId = id();
  const first = id();
  const second = id();
  const a = message({ conversationId, id: first, content: "done" });
  const b = message({ conversationId, id: second, content: "done" });
  const running = { offset: 0, part: part(sub("running")) };
  const done = { offset: 0, part: part(sub("completed"), running.part.id) };
  const late = { offset: 0, part: part(sub("running"), running.part.id) };
  const rows = [
    { ...a, status: "generating" as const, activities: [running] },
    { ...a, activities: [done] },
    { ...a, status: "generating" as const, activities: [late] },
    { ...b, activities: [done] },
  ];
  const result = collectCloudSubagents(rows, conversationId, [model]);
  assert.equal(result.length, 2);
  assert.deepEqual(
    result.map((item) => item.data.status),
    ["completed", "completed"],
  );
  assert.deepEqual(
    result.map((item) => item.id),
    [second + ":" + running.part.id, first + ":" + running.part.id],
  );
});

test("skips user, redacted, foreign, unauthorized and shadowed messages", () => {
  const conversationId = id();
  const shared = id();
  const entry = { offset: 0, part: part(sub("completed"), shared) };
  const hidden = message({
    conversationId,
    content: "done",
    activities: [entry],
  });
  const rows = [
    message({ conversationId, role: "user", activities: [entry] }),
    message({ conversationId, redacted: true, activities: [entry] }),
    message({ conversationId: id(), activities: [entry] }),
    message({ conversationId, modelId: id(), activities: [entry] }),
    hidden,
    // A later message with the same id shadows the earlier one.
    { ...hidden, redacted: true as const },
  ];
  assert.deepEqual(collectCloudSubagents(rows, conversationId, [model]), []);
  assert.deepEqual(collectCloudSubagents(rows, null, [model]), []);
});

test("partsVersion=1 and legacy activities expose the same public subagent", () => {
  const conversationId = id();
  const eventId = id();
  const data = sub("completed");
  const legacy = message({
    conversationId,
    content: "ignored",
    activities: [{ offset: 0, part: part(data, eventId) }],
  });
  const parts = cloudMessageParts({
    id: legacy.id,
    content: "ignored",
    activities: [{ offset: 0, part: part(data, eventId) }],
  });
  const modern = message({
    id: legacy.id,
    conversationId,
    partsVersion: 1,
    parts,
    content: "私密内容",
  });
  const [a] = collectCloudSubagents([legacy], conversationId, [model]);
  const [b] = collectCloudSubagents([modern], conversationId, [model]);
  assert.equal(
    parts.some(
      (p) => p.type === "tool" && p.activity?.data.kind === "subagent",
    ),
    true,
  );
  assert.deepEqual(a, b);
  assert.equal(a.data.kind, "subagent");
  assert.equal("content" in a, false);
});

test("answerBlocks hides subagents by default while keeping tools and markdown", () => {
  const eventId = id();
  const subEntry = { offset: 1, part: part(sub("completed"), eventId) };
  const toolEntry = { offset: 1, part: part(tool) };
  const row = message({ content: "左中", activities: [subEntry, toolEntry] });
  const hidden = answerBlocks(row);
  assert.deepEqual(
    hidden.map((block) => block.type),
    ["text", "activity-group", "text"],
  );
  const [left, group, right] = hidden;
  assert.deepEqual(left, { type: "text", text: "左" });
  assert.deepEqual(right, { type: "text", text: "中" });
  assert.equal(group.type, "activity-group");
  assert.equal(group.steps.length, 1);
  assert.equal(group.steps[0].activity.kind, "tool");
  const shown = answerBlocks(row, undefined, true);
  const groupShown = shown.find((block) => block.type === "activity-group");
  assert.equal(groupShown?.steps.length, 2);
  assert.equal(
    groupShown?.steps.some((step) => step.activity.kind === "subagent"),
    true,
  );
  assert.match(groupShown?.steps[0].label ?? "", /子智能体/);
  assert.deepEqual(
    answerBlocks(message({ content: "左中", activities: [subEntry] })),
    [{ type: "text", text: "左中" }],
  );
});

test("keeps one inline marker at dispatch, separating the tool groups on each side", () => {
  const first = part({ ...sub("completed"), task: "请核实接口兼容性。再汇总。", result: "无异常", durationMs: 1300 });
  const second = part({ ...sub("running"), agent: "reviewer" });
  const before = part(tool);
  const after = part(tool);
  const row = message({
    status: "generating",
    content: "开始汇总",
    activities: [before, first, second, after].map((part) => ({ offset: 2, part })),
  });
  const modern = { ...row, partsVersion: 1 as const, parts: cloudMessageParts(row) };
  for (const source of [row, modern]) {
    const { parts, anchor } = inlineCloudParts(source, true);
    assert.equal(anchor, first.id);
    assert.deepEqual(parts.map((p) => p.id), [
      row.id + ":text:0", before.id, first.id, after.id, row.id + ":text:2",
    ]);
    const groups = answerBlocks(source, undefined, false, anchor)
      .filter((block) => block.type === "activity-group");
    assert.deepEqual(groups.map((g) => g.id), [before.id, after.id]);
    assert.deepEqual(groups.flatMap((g) => g.steps.map((s) => s.id)), [before.id, after.id]);
    const visible = inlineCloudSubagents([source], row.conversationId, catalog).get(row.id)!;
    assert.deepEqual(visible.map((item) => [item.title, item.status]), [
      ["核实接口兼容性", "completed"], ["审查任务", "running"],
    ]);
    assert.equal(visible[0].task, "请核实接口兼容性。再汇总。");
    assert.equal(visible[0].model, option.name);
    assert.equal(visible[0].duration, "1.3 秒");
    assert.equal(visible[0].result, "无异常");
    assert.equal(visible[1].result, undefined);
    assert.equal(visible[1].duration, undefined);
  }
});

test("retains the first marker across updates and keeps empty-body and historical delegations distinct", () => {
  const eventId = id();
  const running = message({
    status: "generating",
    activities: [{ offset: 0, part: part(sub("running"), eventId) }],
  });
  const failed = {
    ...running,
    status: "failed" as const,
    activities: [{ offset: 0, part: part({ ...sub("failed"), error: "timeout" }, eventId) }],
  };
  const other = { ...running, id: id(), status: "stopped" as const };
  const groups = inlineCloudSubagents([failed, running, other], running.conversationId, catalog);
  assert.equal(groups.size, 2);
  assert.equal(groups.get(running.id)?.length, 1);
  assert.equal(groups.get(running.id)?.[0].status, "failed");
  assert.equal(groups.get(running.id)?.[0].error, "操作超时");
  assert.equal(groups.get(other.id)?.[0].status, "cancelled");
  assert.notEqual(groups.get(other.id)?.[0].id, groups.get(running.id)?.[0].id);
  for (const row of [running, failed, other]) {
    const { parts, anchor } = inlineCloudParts(row, true);
    assert.equal(parts.length, 1);
    assert.equal(anchor, eventId);
  }
});

test("never exposes delegation details when the model, message or conversation is no longer available", () => {
  const event = part({ ...sub("completed"), task: "检查文档", result: "测试结果" });
  const row = message({ content: "左右", activities: [{ offset: 1, part: event }] });
  const { conversationId } = row;
  for (const unavailable of [
    null, { ...catalog, revoked: true }, { ...catalog, selected: undefined },
    { ...catalog, options: [] }, { kind: "loading" as const },
  ]) {
    assert.equal(inlineCloudSubagents([row], conversationId, unavailable).size, 0);
  }
  assert.equal(inlineCloudSubagents([row], null, catalog).size, 0);
  assert.equal(inlineCloudSubagents([row], id(), catalog).size, 0);
  const redacted = { ...row, redacted: true as const };
  assert.equal(inlineCloudSubagents([row, redacted], conversationId, catalog).size, 0);
  const { parts, anchor } = inlineCloudParts(row, false);
  assert.equal(anchor, undefined);
  assert.deepEqual(parts, [{ id: row.id + ":text:0", type: "markdown", text: "左右" }]);
  assert.doesNotMatch(JSON.stringify(parts), /检查文档|测试结果/);
});

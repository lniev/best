import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ChatActivity,
  ChatActivityEntry,
  ChatMessage,
} from "@best/contracts";
import { answerBlocks, currentActivityGroup } from "../../../../src/chat/_lib/activity-groups";
import type { Confirmation } from "../../../../src/chat/_lib/chat-approvals";

const id = () => crypto.randomUUID();
const now = new Date().toISOString();
const message: ChatMessage = {
  id: id(),
  conversationId: id(),
  parentId: id(),
  clientMessageId: id(),
  role: "assistant",
  content: "",
  status: "generating",
  createdAt: now,
  updatedAt: now,
};
const skill = { id: id(), version: 3, name: "日程简报" };
const read = { kind: "tool", name: "读取技能", status: "completed" } as const;
const calendar = {
  kind: "mcp",
  name: "listEvents",
  connection: "remote",
  service: "个人日历",
  inputCount: 1,
  status: "running",
} as const;

function entry(
  data: ChatActivity,
  offset = 0,
  eventId: string = id(),
): ChatActivityEntry {
  return { offset, part: { id: eventId, type: "data-activity", data } };
}

function group(
  activities: ChatActivityEntry[],
  overrides?: Partial<ChatMessage>,
  card?: Confirmation,
) {
  const blocks = answerBlocks({ ...message, activities, ...overrides }, card);
  assert.equal(blocks.length, 1);
  const [block] = blocks;
  assert.equal(block.type, "activity-group");
  return block;
}

test("TODO labels count finished items and support an explicit clear", () => {
  const data = { kind: "todo-list", name: "更新任务清单", status: "completed" } as const;
  assert.equal(group([entry({ ...data, todos: [] })]).label, "已清空任务清单");
  assert.equal(group([entry({ ...data, todos: [
    { content: "检查", status: "completed" },
    { content: "输出", status: "pending" },
  ] })]).label, "已更新任务清单 · 已完成 1/2");
});

test("only adjacent validated activities group, preserving exact text and stable event order", () => {
  const content = "前😀 中\n后";
  const first = entry(read, 3);
  const second = entry(calendar, 3);
  const third = entry({ ...read, name: "读取技能参考资料" }, 6);
  const row = {
    ...message,
    content,
    skill,
    activities: [first, second, third],
  };
  const [before, a, between, b, after] = answerBlocks(row);
  assert.deepEqual(
    [before, between, after],
    ["前😀", " 中\n", "后"].map((text) => ({ type: "text", text })),
  );
  assert.equal(a.type, "activity-group");
  assert.equal(b.type, "activity-group");
  assert.equal(a.id, first.part.id);
  assert.equal(b.id, third.part.id);
  assert.deepEqual(
    a.steps.map((s) => s.id),
    [first.part.id, second.part.id],
  );
  assert.equal(a.steps[0].label, "已读取「日程简报」技能");
  assert.equal(a.label, "正在查询个人日历");
  assert.equal(b.label, "已读取「日程简报」技能的参考资料");
  const done = entry(
    { ...calendar, status: "completed", durationMs: 1800 },
    3,
    second.part.id,
  );
  const updated = answerBlocks({
    ...row,
    status: "completed",
    activities: [first, done, third],
  });
  assert.deepEqual(updated.slice(2), [between, b, after]);
  const result = updated[1];
  assert.equal(result.type, "activity-group");
  assert.equal(result.id, a.id);
  assert.equal(result.label, "已查询个人日历 · 2 个步骤");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.steps[1].activity, done.part.data);
  assert.equal("durationMs" in result, false);
  assert.equal(second.part.data.status, "running");
});

test("a newer queued group does not steal progress from a running tool across text", () => {
  const first = entry(calendar);
  const second = entry({ ...read, status: "running" }, 1);
  const pending = entry({ ...calendar, status: "pending" }, 2);
  const row = { ...message, content: "甲乙", activities: [first, second, pending] };
  assert.equal(currentActivityGroup(answerBlocks(row))?.id, second.part.id);
  const done = entry(read, 1, second.part.id);
  assert.equal(currentActivityGroup(answerBlocks({ ...row, activities: [first, done, pending] }))?.id, first.part.id);
  assert.equal(currentActivityGroup(answerBlocks({ ...row, activities: [done, pending] }))?.id, pending.part.id);
  assert.equal(currentActivityGroup(answerBlocks({ ...row, activities: [done] })), undefined);
});

test("only known roles and exact public labels get specific verbs", () => {
  assert.equal(
    group([entry({ ...read, status: "running" })]).label,
    "正在读取技能",
  );
  assert.equal(
    group([entry(read)], { skill: { ...skill, name: "token=private" } }).label,
    "已读取技能",
  );
  assert.equal(
    group([entry({ ...calendar, service: "知识库", name: "searchDocuments" })])
      .label,
    "正在搜索知识库中的文档",
  );
  for (const name of [
    "listEvents",
    "searchDocuments",
    "读取技能",
    "读取技能参考资料",
  ]) {
    const other = group([entry({ ...calendar, service: "其他服务", name })], {
      skill,
    });
    assert.equal(other.label, `正在调用「其他服务」的 ${name}`);
  }
  assert.equal(
    group([entry({ ...read, name: "listEvents" })]).label,
    "已调用工具「listEvents」",
  );
});

test("mixed outcomes never collapse into success or assume which phase was denied", () => {
  const failed = entry({ ...calendar, status: "failed", error: "timeout" });
  const denied = entry({ ...calendar, status: "denied" });
  const stopped = entry({ ...calendar, status: "cancelled" });
  const mixed = group([failed, denied, stopped, entry(read)], {
    status: "completed",
  });
  assert.equal(mixed.status, "failed");
  assert.match(
    mixed.label,
    /未能查询个人日历.*1 步已完成.*1 步已拒绝.*1 步已中止/,
  );
  assert.equal(mixed.steps[0].activity.error, "timeout");
  assert.equal(mixed.steps[1].label, "已拒绝 · 查询个人日历");
  assert.equal(group([denied, entry(read)]).status, "denied");
  assert.equal(group([stopped, entry(read)]).status, "cancelled");
  const live = group([failed, entry(calendar), denied, entry(read)]);
  assert.equal(live.status, "running");
  assert.match(live.label, /正在查询个人日历.*1 步失败.*1 步已拒绝/);
});

test("stopped and interrupted replies retain only the existing public terminal and summary snapshots", () => {
  const terminal = entry({
    kind: "terminal",
    operation: "test",
    status: "running",
    output: "已检查 3 项",
    truncated: true,
  });
  const summary = entry({
    kind: "reasoning-summary",
    summary: "正在比对数据",
    status: "running",
  });
  for (const status of ["stopped", "failed"] as const) {
    const block = group([terminal, summary], { status });
    const settled = status === "stopped" ? "cancelled" : "failed";
    assert.equal(block.status, settled);
    assert.deepEqual(
      block.steps.map((step) => step.activity),
      [terminal, summary].map(({ part }) => ({
        ...part.data,
        status: settled,
      })),
    );
  }
  assert.equal(terminal.part.data.status, "running");
});

test("plain text, duplicate IDs, invalid activity fields and revoked history supply no display steps", () => {
  const content = "正在查询个人日历 listEvents";
  const row = { ...message, content };
  const existing = entry(calendar);
  const text = [{ type: "text", text: content }];
  assert.deepEqual(answerBlocks(row), text);
  assert.deepEqual(answerBlocks(message), []);
  for (const activities of [
    [existing, { ...existing, offset: 1 }],
    [entry(calendar, 0, row.id)],
    [entry({ ...calendar, output: "private" } as ChatActivity)],
    [entry(calendar, 2), entry(read, 1)],
  ])
    assert.deepEqual(answerBlocks({ ...row, activities }), text);
  assert.deepEqual(
    answerBlocks({ ...row, role: "user", activities: [existing] }),
    text,
  );
  assert.deepEqual(
    answerBlocks({ ...row, redacted: true, activities: [existing] }),
    [{ type: "text", text: "当前无权查看此回答" }],
  );
  assert.deepEqual(
    answerBlocks({
      ...message,
      redacted: true,
      retryable: true,
      status: "failed",
    }),
    [],
  );
});

test("release requires a current, unique, matching remote event across the entire reply", () => {
  const event = entry(calendar);
  const card: Confirmation = {
    activityId: event.part.id,
    decide: () => assert.fail("presentation cannot make decisions"),
    preview: {
      phase: "release",
      source: {
        kind: "skill",
        skill: { id: skill.id, version: skill.version },
      },
      assistantId: message.id,
      conversationId: message.conversationId,
      service: calendar.service,
      name: calendar.name,
      expiresAt: new Date(Date.now() + 30000).toISOString(),
      arguments: { query: "private" },
      output: { result: "private" },
      modelId: id(),
      modelName: "模型",
      revision: 1,
      callId: id(),
      approvalId: id(),
      connectionId: id(),
      serviceId: id(),
      hasCredential: false,
      origin: "https://calendar.example",
      toolId: "mcp.t" + id().replaceAll("-", "") + "@1",
    },
  };
  const row = { ...message, activities: [event], skill };
  const plain = answerBlocks(row);
  const active = answerBlocks(row, card);
  assert.match(JSON.stringify(active), /已收到结果/);
  assert.doesNotMatch(
    JSON.stringify(active),
    /private|approvalId|preview|origin/,
  );
  const separated = answerBlocks(
    {
      ...row,
      content: "中",
      activities: [event, entry({ ...calendar, inputCount: 2 }, 1)],
    },
    card,
  );
  assert.deepEqual(separated[0], active[0]);
  assert.equal(currentActivityGroup(separated), separated[0]);
  assert.deepEqual(separated[1], { type: "text", text: "中" });
  assert.doesNotMatch(JSON.stringify(separated[2]), /已收到结果|确认|发送/);
  for (const activityId of [undefined, id()])
    assert.deepEqual(answerBlocks(row, { ...card, activityId }), plain);
  for (const changed of [
    { id: id() },
    { conversationId: id() },
    { skill: { ...skill, id: id() } },
    { skill: { ...skill, version: 4 } },
    { status: "stopped" as const },
    { status: "failed" as const },
    { redacted: true as const },
    { content: "中", activities: [event, entry(calendar, 1)] },
    { activities: [event, event] },
  ]) {
    const other = { ...row, ...changed };
    assert.deepEqual(answerBlocks(other, card), answerBlocks(other));
  }
  for (const change of [
    { name: "searchDocuments" },
    { service: "其他服务" },
    { connection: "local" as const },
    { inputCount: 2 },
    { status: "pending" as const },
    { status: "denied" as const },
  ]) {
    const other = entry({ ...calendar, ...change }, 0, event.part.id);
    assert.deepEqual(group([other], {}, card), group([other]));
  }
  const expired = { ...card, preview: { ...card.preview, expiresAt: now } };
  assert.deepEqual(answerBlocks(row, expired), plain);
  const reopened = structuredClone(row);
  assert.deepEqual(answerBlocks(reopened), plain);
  assert.doesNotMatch(JSON.stringify(plain), /已收到结果|确认|发送/);
});

test("viewed images aggregate once per block in order and split across text", () => {
  const a = id();
  const b = id();
  const c = id();
  const [first, middle, second] = answerBlocks({
    ...message,
    content: "中",
    status: "completed",
    activities: [
      entry(
        {
          kind: "tool",
          name: "browser",
          status: "completed",
          executionImageIds: [a, b],
        },
        0,
      ),
      entry({ kind: "tool", name: "bash", status: "completed" }, 0),
      entry(
        {
          kind: "tool",
          name: "browser",
          status: "completed",
          executionImageIds: [b, c],
        },
        0,
      ),
      entry(
        {
          kind: "tool",
          name: "browser",
          status: "completed",
          executionImageIds: [a],
        },
        1,
      ),
    ],
  });
  assert.equal(first.type, "activity-group");
  assert.equal(second.type, "activity-group");
  assert.deepEqual(middle, { type: "text", text: "中" });
  assert.deepEqual(first.executionImageIds, [a, b, c]);
  assert.deepEqual(second.executionImageIds, [a]);
  assert.equal(first.steps.length, 3);
  assert.equal("executionImageIds" in group([entry(read)]), false);
});

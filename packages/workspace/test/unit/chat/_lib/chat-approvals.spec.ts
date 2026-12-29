import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type {
  ChatActivityPart,
  McpApprovalPreview,
  McpDecision,
} from "@best/contracts";
import {
  watchApprovals,
  type Confirmation,
} from "../../../../src/chat/_lib/chat-approvals";
import { answerBlocks } from "../../../../src/chat/_lib/activity-groups";
import type { ChatMcpApi, ChatTool } from "../../../../src/chat/_lib/chat-mcp";

const id = () => crypto.randomUUID();
const flush = () => new Promise((resolve) => setImmediate(resolve));
const conversationId = id(),
  assistantId = id(),
  modelId = id(),
  activityId = id();
const tool: ChatTool = {
  id: "mcp.t" + id().replaceAll("-", "") + "@3",
  connectionId: id(),
  serviceId: id(),
  revision: 8,
  transport: "streamable-http",
  service: "服务",
  name: "单位换算",
  hasCredential: true,
  description: "换算长度",
};
function preview(): McpApprovalPreview {
  return {
    conversationId,
    assistantId,
    modelId,
    modelName: "模型",
    toolId: tool.id,
    service: tool.service,
    name: tool.name,
    connectionId: tool.connectionId,
    serviceId: tool.serviceId,
    revision: 8,
    hasCredential: true,
    origin: "https://units.example.test",
    source: { kind: "direct" },
    phase: "invoke",
    arguments: { value: 42 },
    callId: id(),
    approvalId: id(),
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  };
}
function fixture(t: TestContext, selected: ChatTool[] = [tool], retry = false) {
  const login = new AbortController(),
    request = new AbortController();
  let prompt: Confirmation | undefined,
    stops = 0,
    reads = 0;
  const posts: McpDecision[] = [];
  const list: McpApprovalPreview[] = [preview()];
  const api: ChatMcpApi = {
    signal: login.signal,
    listMcpConnections: async () => assert.fail(),
    listMcpTools: async () => assert.fail(),
    listMcpApprovals: async () => {
      reads++;
      return { list };
    },
    decideMcpApproval: async (body) => {
      posts.push(body);
      return null;
    },
  };
  const watch = watchApprovals(api, {
    conversationId,
    modelId,
    selected,
    retry,
    current: () => true,
    signal: request.signal,
    show: (value) => {
      prompt = value;
    },
    stop: () => {
      stops++;
      request.abort();
    },
  });
  t.after(watch.close);
  async function emit(
    status: ChatActivityPart["data"]["status"] = "pending",
    connection: "remote" | "local" = "remote",
    eventId = activityId,
    inputCount = 1,
  ) {
    const part: ChatActivityPart = {
      type: "data-activity",
      id: eventId,
      data: {
        kind: "mcp",
        status,
        connection,
        service: tool.service,
        name: tool.name,
        inputCount,
      },
    };
    watch.activity(assistantId, part);
    await flush();
    return part;
  }
  return {
    api,
    login,
    request,
    emit,
    posts,
    list,
    prompt: () => prompt,
    stops: () => stops,
    reads: () => reads,
    close: watch.close,
  };
}

test("local activity, idle state and terminal snapshots cannot start an approval read", async (t) => {
  const f = fixture(t);
  assert.equal(f.reads(), 0);
  await f.emit("pending", "local");
  await f.emit("completed");
  assert.equal(f.reads(), 0);
  assert.equal(f.prompt(), undefined);
});

test("one decision per phase, no click replay, no arguments or output in submissions", async (t) => {
  const f = fixture(t);
  const first = f.list[0];
  await f.emit();
  const invoke = f.prompt()!;
  assert.equal(invoke.activityId, activityId);
  invoke.decide("allow");
  assert.equal(invoke.activityId, undefined);
  invoke.decide("deny");
  assert.equal(f.prompt(), undefined);
  await flush();
  assert.deepEqual(f.posts, [
    {
      approvalId: first.approvalId,
      callId: first.callId,
      phase: "invoke",
      decision: "allow",
    },
  ]);
  const release = {
    ...first,
    phase: "release" as const,
    approvalId: id(),
    output: { value: 1, markup: "<b>结果</b>" },
  };
  f.list[0] = release;
  await f.emit("running");
  assert.deepEqual(f.prompt()?.preview, release);
  assert.equal(f.prompt()?.activityId, activityId);
  invoke.decide("allow");
  assert.equal(f.posts.length, 1);
  f.prompt()!.decide("deny");
  await flush();
  assert.deepEqual(f.posts[1], {
    approvalId: release.approvalId,
    callId: first.callId,
    phase: "release",
    decision: "deny",
  });
  assert.equal(f.prompt(), undefined);
});

test("ignore other turns, altered tool, mismatched phase and expired requests", async (t) => {
  const f = fixture(t);
  const base = f.list[0];
  f.list.splice(
    0,
    1,
    ...[
      { conversationId: id() },
      { assistantId: id() },
      { modelId: id() },
      { toolId: tool.id.replace("@3", "@4") },
      { connectionId: id() },
      { serviceId: id() },
      { revision: 9 },
      { name: "同名替代" },
      { service: "其他服务" },
      { hasCredential: false },
      { expiresAt: new Date(0).toISOString() },
      { arguments: {} },
      { phase: "release" as const, output: {} },
    ].map((change) => ({ ...base, ...change })),
  );
  await f.emit();
  assert.equal(f.prompt(), undefined);
  await f.emit("running");
  assert.equal(f.prompt(), undefined);
});

test("a direct source needs an exact selection except for a server-authorized retry; skills are independent", async (t) => {
  const direct = fixture(t, []);
  await direct.emit();
  assert.equal(direct.prompt(), undefined);
  direct.list[0].source = { kind: "skill", skill: { id: id(), version: 7 } };
  await direct.emit();
  assert.equal(direct.prompt()?.preview.source.kind, "skill");
  const retry = fixture(t, [], true);
  await retry.emit();
  assert.equal(retry.prompt()?.preview.source.kind, "direct");
});

test("revocation, cancellation, terminal state and expiry invalidate retained callbacks", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (const end of [
    "login",
    "stop",
    "terminal",
    "expired",
    "close",
    "removed",
  ]) {
    const f = fixture(t);
    await f.emit();
    const old = f.prompt()!;
    if (end === "login") f.login.abort();
    if (end === "stop") f.request.abort();
    if (end === "terminal") await f.emit("cancelled");
    if (end === "expired") t.mock.timers.tick(30001);
    if (end === "close") f.close();
    if (end === "removed") {
      const saved = f.list.pop()!;
      await f.emit();
      f.list.push(saved);
      await f.emit();
    }
    assert.equal(f.prompt(), undefined, end);
    assert.equal(old.activityId, undefined, end);
    old.decide("allow");
    assert.equal(f.posts.length, 0, end);
    f.close();
  }
});

test("refusal cannot be reused for release, duplicate invoke or a new generation", async (t) => {
  const f = fixture(t);
  await f.emit();
  const first = f.list[0];
  f.prompt()!.decide("deny");
  await flush();
  f.list[0] = { ...first, approvalId: id() };
  await f.emit();
  assert.equal(f.prompt(), undefined);
  f.list[0] = { ...first, approvalId: id(), phase: "release", output: {} };
  await f.emit("running");
  assert.equal(f.prompt(), undefined);
  const next = fixture(t);
  next.list[0] = f.list[0];
  await next.emit("running");
  assert.equal(next.prompt(), undefined);
});

test("late list and decision resolutions after logout cannot restore a prompt", async (t) => {
  for (const stage of ["list", "post"]) {
    const f = fixture(t);
    let sent: AbortSignal | undefined;
    let settle!: () => void;
    const wait = new Promise<void>((resolve) => {
      settle = resolve;
    });
    if (stage === "list")
      f.api.listMcpApprovals = async (signal) => {
        sent = signal;
        await wait;
        return { list: f.list };
      };
    else
      f.api.decideMcpApproval = async (_, signal) => {
        sent = signal;
        await wait;
        return null;
      };
    await f.emit();
    if (stage === "post") {
      f.prompt()!.decide("allow");
      // Let the current pending check finish and hold the actual POST.
      await flush();
      assert.equal(sent?.aborted, false);
    }
    f.login.abort();
    assert.equal(sent?.aborted, true);
    settle();
    await flush();
    assert.equal(f.prompt(), undefined);
  }
});

test("on ambiguous failure or malformed details, stop without automatic resend", async (t) => {
  for (const stage of ["post", "read", "mutated", "duplicate"]) {
    const f = fixture(t);
    if (stage === "read")
      f.api.listMcpApprovals = async () => {
        throw Error("offline");
      };
    if (stage === "duplicate") f.list.push(f.list[0]);
    await f.emit();
    if (stage === "post") {
      f.api.decideMcpApproval = async (input) => {
        f.posts.push(input);
        throw Error("404");
      };
      f.prompt()!.decide("allow");
      await flush();
      assert.equal(f.posts.length, 1);
    }
    if (stage === "mutated") {
      f.list[0].arguments = { value: 12 };
      await f.emit();
    }
    assert.equal(f.stops(), 1, stage);
    assert.equal(f.prompt(), undefined);
  }
});

test("logout during the click-time pending check prevents the decision POST", async (t) => {
  const f = fixture(t);
  await f.emit();
  const gate = Promise.withResolvers<void>();
  f.api.listMcpApprovals = async () => {
    await gate.promise;
    return { list: f.list };
  };
  f.prompt()!.decide("allow");
  f.login.abort();
  gate.resolve();
  await flush();
  assert.equal(f.prompt(), undefined);
  assert.deepEqual(f.posts, []);
});

test("release must retain the exact invocation arguments and original live activity", async (t) => {
  for (const phase of ["arguments", "activity"]) {
    const f = fixture(t);
    await f.emit();
    const first = f.list[0];
    f.prompt()!.decide("allow");
    await flush();
    f.list[0] = {
      ...first,
      phase: "release",
      output: { value: 1 },
      approvalId: id(),
      arguments: phase === "arguments" ? { value: 43 } : first.arguments,
    };
    if (phase === "activity") await f.emit("completed");
    else await f.emit("running");
    assert.equal(f.prompt(), undefined);
    assert.equal(f.posts.length, 1);
  }
});

test("only the unique live event gets the displayed phase, with no extra reads or decisions", async (t) => {
  const f = fixture(t);
  const other = await f.emit("pending", "remote", id(), 2);
  assert.equal(f.prompt(), undefined);
  const pending = await f.emit();
  const now = new Date().toISOString();
  const message = {
    id: assistantId,
    conversationId,
    role: "assistant",
    status: "generating",
    parentId: id(),
    clientMessageId: id(),
    content: "",
    createdAt: now,
    updatedAt: now,
  } as const;
  function display(part: ChatActivityPart, card?: Confirmation) {
    const [group] = answerBlocks(
      {
        ...message,
        activities: [other, part].map((part) => ({ part, offset: 0 })),
      },
      card,
    );
    assert.equal(group.type, "activity-group");
    return group;
  }
  const invoke = f.prompt()!;
  const reads = f.reads();
  const before = display(pending, invoke);
  assert.match(before.label, /等待你允许调用/);
  assert.doesNotMatch(before.steps[0].label, /允许/);
  assert.match(before.steps[1].label, /等待你允许调用/);
  assert.equal(f.reads(), reads);
  assert.deepEqual(f.posts, []);
  invoke.decide("allow");
  await flush();
  f.list[0] = {
    ...f.list[0],
    phase: "release",
    approvalId: id(),
    output: { private: "not released" },
  };
  const running = await f.emit("running");
  const release = f.prompt()!;
  assert.equal(release.activityId, pending.id);
  const after = display(running, release);
  assert.equal(after.status, "pending");
  assert.equal(after.steps[1].activity.status, "running");
  assert.equal(display(running).status, "running");
  assert.match(after.label, /已收到结果，等待你确认是否发送给模型/);
  assert.doesNotMatch(after.steps[0].label, /发送/);
  assert.doesNotMatch(
    JSON.stringify(after),
    /not released|arguments|value|approvalId|preview|origin/,
  );
  assert.equal(f.posts.length, 1);
  f.login.abort();
  assert.equal(release.activityId, undefined);
  assert.deepEqual(display(running, release), display(running));
  assert.equal(f.posts.length, 1);
});

test("an indistinguishable concurrent invocation clears the display link", async (t) => {
  const f = fixture(t);
  await f.emit();
  const card = f.prompt()!;
  assert.equal(card.activityId, activityId);
  await f.emit("pending", "remote", id());
  assert.equal(f.prompt(), undefined);
  assert.equal(card.activityId, undefined);
  assert.deepEqual(f.posts, []);
});

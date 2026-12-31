import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ChatMessage } from "@best/contracts";

register("./activity-view-loader.mjs", import.meta.url);
const { InspectorHeader } =
  await import("../../../../src/chat/_components/inspector-header.tsx");
const { CloudInspector, CloudInspectorBlocked } =
  await import("../../../../src/chat/_components/cloud-inspector.tsx");
const { createWorkspaceClients } = await import("../../../../src/clients.ts");
const { createWorkspaceApi, WorkspaceApiContext } =
  await import("../../../../src/api.ts");

type Props = ComponentProps<typeof CloudInspector>;
const id = () => crypto.randomUUID();
const now = new Date().toISOString();
const active = { id: id(), name: "本轮测试模型", isDefault: true };
const next = { id: id(), name: "下轮测试模型", isDefault: false };
const answer: ChatMessage = {
  id: id(),
  conversationId: id(),
  parentId: id(),
  clientMessageId: id(),
  modelId: active.id,
  role: "assistant",
  content: "不应展示正文",
  status: "generating",
  createdAt: now,
  updatedAt: now,
  activities: [
    {
      offset: 0,
      part: {
        type: "data-activity",
        id: id(),
        data: { kind: "tool", name: "时长换算", status: "running" },
      },
    },
  ],
};
const chat: Props["chat"] = {
  conversationId: answer.conversationId,
  messages: [answer],
  currentTitle: "测试会话",
  model: {
    kind: "select",
    options: [active, next],
    selected: next,
    revoked: false,
  },
  userId: "1",
  sending: true,
  loadingMessages: false,
  usage: { input: 20, output: 12, total: 32 },
};

function render(view: Props["view"], changes: Partial<Props["chat"]> = {}) {
  return renderToStaticMarkup(
    createElement(CloudInspector, {
      view,
      chat: { ...chat, ...changes },
    }),
  );
}

test("cloud inspector distinguishes this turn and the next choice, without mirroring reply text", () => {
  const info = render("info");
  assert.match(info, /本轮模型.*本轮测试模型.*下一轮模型.*下轮测试模型/);
  assert.match(info, /本轮消耗.*32/);
  const progress = render("progress");
  assert.match(progress, /正在生成回答/);
  assert.match(progress, /正在调用工具「时长换算」/);
  assert.doesNotMatch(info + progress, /不应展示正文/);
});

test("web toolbar only exposes summary and progress and keeps one tab in the focus order", () => {
  const html = renderToStaticMarkup(createElement(InspectorHeader, {
    view: "progress",
    panelId: "current-view",
    onChange: () => assert.fail("unexpected tab switch"),
    onClose: () => assert.fail("unexpected close"),
  }));
  const tabs = html.match(/<button\b[^>]*role="tab"[^>]*>/g) ?? [];
  assert.equal(tabs.length, 2);
  assert.match(html, /摘要.*执行进度/);
  assert.doesNotMatch(html, /文件|变更|浏览器|终端/);
  assert.match(tabs[0], /tabindex="-1"/i);
  assert.match(tabs[1], /tabindex="0"/i);
  assert.match(tabs[1], /aria-controls="current-view"/);
  assert.match(tabs[1], /aria-selected="true"/);
  assert.match(html, /aria-label="关闭右侧栏"/);
});

test("cloud inspector keeps window estimates separate from spend and reserves speed for the popup", () => {
  const info = render("info", {
    usage: {
      input: 20, output: 12, total: 32, scope: "turn",
      used: 10, window: 100, estimated: true, tokensPerSecond: 5,
    },
  });
  assert.match(info, /上下文用量.*约 10%/);
  assert.match(info, /已用（估算）.*10.*剩余.*90.*窗口.*100/);
  assert.match(info, /本轮消耗.*32.*输入.*20.*输出.*12/);
  assert.doesNotMatch(info, /tok\/s|输出速度|自动压缩/);
});

test("cloud inspector drops stale, inaccessible or redacted data immediately", () => {
  for (const change of [
    { inspectorUnavailable: true },
    { conversationId: id() },
    { messages: [{ ...answer, redacted: true as const }] },
    { messages: [{ ...answer, modelId: id() }] },
  ]) {
    const result = render("progress", change) + render("info", change);
    assert.match(result, /当前无法查看/);
    assert.doesNotMatch(result, /时长换算|正在生成|测试会话|上下文用量|本轮消耗|测试模型/);
  }
});

test("pending retry does not advertise the prior answer's outcome or usage", () => {
  const change = { messages: [{ ...answer, status: "failed" as const }] };
  assert.match(render("progress", change), /正在发送消息/);
  assert.doesNotMatch(render("info", change), /上下文用量|本轮消耗|本轮测试模型/);
  assert.match(render("progress", { ...change, sending: false }), /生成失败/);
});

test("cloud inspector renders real file sections in info only and skips other views", (t) => {
  const { auth, query } = createWorkspaceClients();
  const services = createWorkspaceApi(auth);
  t.after(() => query.clear());
  t.mock.method(auth, "getSnapshot", () => ({
    status: "authenticated" as const,
    user: { id: 1, username: "one" },
  }));
  for (const group of ["source", "artifact"]) {
    const prefix = group === "source" ? "来源" : "产物";
    query.setQueryData(
      [
        "chat",
        1,
        "files",
        answer.conversationId,
        group,
        answer.id + ":pending",
      ],
      {
        pages: [
          {
            list: [1, 2, 3, 4].map((index) => ({
              id: id(),
              name: `${prefix}${index}.txt`,
              kind: "text" as const,
              sizeBytes: 5,
              createdAt: now,
              lastUsedAt: now,
            })),
            nextCursor: null,
            usedBytes: 4,
            quotaBytes: 512,
          },
        ],
        pageParams: [null],
      },
    );
  }
  function show(
    view: Props["view"],
    changes: Partial<Props["chat"]> = {},
    blocked = false,
  ) {
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: query },
        createElement(
          WorkspaceApiContext.Provider,
          { value: services },
          createElement(
            CloudInspectorBlocked.Provider,
            { value: blocked },
            createElement(CloudInspector, {
              view,
              chat: { ...chat, ...changes },
            }),
          ),
        ),
      ),
    );
  }
  const info = show("info");
  assert.match(info, /aria-label="摘要"/);
  for (const prefix of ["来源", "产物"]) {
    for (const index of [1, 2, 3])
      assert.ok(info.includes(prefix + index + ".txt"));
    assert.ok(!info.includes(prefix + "4.txt"));
  }
  assert.equal(info.match(/查看全部/g)?.length, 2);
  assert.doesNotMatch(info, /不应展示正文/);
  const blocked = show("info", {}, true);
  for (const html of [
    show("progress"),
    show("info", { inspectorUnavailable: true }),
    show("info", { conversationId: null, messages: [] }),
    blocked,
  ]) {
    assert.doesNotMatch(html, /(来源|产物)\d+\.txt/);
  }
  assert.doesNotMatch(blocked, /测试会话|测试模型/);
  assert.match(blocked, /当前无法查看/);
});

test("cloud inspector summarizes subagent activities while keeping task text and results out of the DOM when collapsed", () => {
  const subagents: ChatMessage = {
    ...answer,
    activities: [
      { offset: 0, part: { type: "data-activity", id: id(), data: { kind: "subagent", name: "子智能体", agent: "analyst", status: "completed", task: "第一项任务", result: "第一项结果" } } },
      { offset: 0, part: { type: "data-activity", id: id(), data: { kind: "subagent", name: "子智能体", agent: "reviewer", status: "running", task: "第二项任务" } } },
    ],
  };
  const info = render("info", { messages: [subagents] });
  assert.match(info, /子智能体/);
  assert.match(info, /aria-expanded="false"/);
  assert.match(info, /1 进行中 · 1 已完成/);
  assert.doesNotMatch(info, /第一项任务|第一项结果|第二项任务/);
});

test("cloud inspector denies subagent access for revoked, revoked models, foreign conversations and redacted messages", () => {
  const entry: ChatMessage = {
    ...answer,
    activities: [
      { offset: 0, part: { type: "data-activity", id: id(), data: { kind: "subagent", name: "子智能体", agent: "analyst", status: "running", task: "第一项任务" } } },
    ],
  };
  const scenarios: Partial<Props["chat"]>[] = [
    { model: { kind: "select", options: [active], selected: active, revoked: true } },
    { conversationId: id() },
    { messages: [{ ...entry, redacted: true }] },
    { inspectorUnavailable: true },
  ];
  for (const change of scenarios) {
    const denied = { messages: [entry], ...change };
    const result = render("info", denied) + render("progress", denied);
    assert.doesNotMatch(result, /子智能体|第一项任务|1 进行中|1 已完成|aria-expanded/);
    assert.match(result, /当前无法查看/);
  }
});

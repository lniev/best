import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatActivity, ChatMessage } from "@best/contracts";

register("../activity-view-loader.mjs", import.meta.url);
const { ToolSources, collectToolSources, toolLabel } =
  await import("../../../../../src/chat/_components/file-library/tool-sources.tsx");

const id = () => crypto.randomUUID();
const now = new Date().toISOString();

type ActivityEntry = NonNullable<ChatMessage["activities"]>[number];

function mcpActivity(
  name: string,
  options: {
    service?: string;
    connection?: "remote" | "local";
    status?: "completed" | "failed";
  } = {},
  idValue: string = id(),
): ActivityEntry {
  return {
    offset: 0,
    part: {
      type: "data-activity",
      id: idValue,
      data: {
        kind: "mcp",
        service: options.service ?? "GitHub",
        connection: options.connection ?? "remote",
        name,
        status: options.status ?? "completed",
      },
    },
  };
}

function toolActivity(
  name: string,
  status: "completed" | "failed" = "completed",
  idValue = id(),
): ActivityEntry {
  return {
    offset: 0,
    part: {
      type: "data-activity",
      id: idValue,
      data: { kind: "tool", name, status },
    },
  };
}

function otherActivity(
  data: Exclude<ChatActivity, { kind: "mcp" | "tool" }>,
): ActivityEntry {
  return {
    offset: 0,
    part: { type: "data-activity", id: id(), data },
  };
}

function activity(
  name: string,
  options?: Parameters<typeof mcpActivity>[1],
  idValue?: string,
): ActivityEntry {
  return mcpActivity(name, options, idValue);
}

function message(
  activities: ChatMessage["activities"],
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  const conversationId = overrides.conversationId ?? id();
  return {
    id: id(),
    conversationId,
    parentId: id(),
    clientMessageId: id(),
    role: "assistant",
    content: "正文不应影响统计，例如 Fetch file 99 次",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    activities,
    ...overrides,
  };
}

function render(chat: Parameters<typeof ToolSources>[0]["chat"]) {
  return renderToStaticMarkup(createElement(ToolSources, { chat }));
}

test("labels tool names without exposing raw identifiers", () => {
  assert.equal(toolLabel("fetch_file"), "Fetch File");
  assert.equal(toolLabel("listIssues"), "List Issues");
  assert.equal(toolLabel("search-code"), "Search Code");
});

test("groups GitHub MCP calls by service and real tool name", () => {
  const conversationId = id();
  const msg = message(
    [
      activity("fetch_file"),
      activity("fetch_file"),
      activity("fetch_file"),
      activity("get_file"),
      activity("read_file"),
      activity("search_code"),
      activity("search_code"),
      activity("search_code"),
      activity("search_issues"),
      activity("delete_file", { status: "failed" }),
      activity("search", { service: "Notion", connection: "remote" }),
    ],
    { conversationId },
  );
  const groups = collectToolSources([msg], conversationId);
  const github = groups.find((g) => g.label === "GitHub · 远程");
  assert.ok(github);
  const counts = Object.fromEntries(
    github.actions.map((a) => [a.label, a.count]),
  );
  assert.deepEqual(counts, {
    "Fetch File": 3,
    "Get File": 1,
    "Read File": 1,
    "Search Code": 3,
    "Search Issues": 1,
  });
  const notion = groups.find((g) => g.label === "Notion · 远程");
  assert.ok(notion);
  assert.deepEqual(
    notion.actions.map((a) => [a.label, a.count]),
    [["Search", 1]],
  );
  assert.equal(
    groups.find((g) => g.label === "网页搜索"),
    undefined,
  );
  const html = render({ conversationId, messages: [msg] });
  assert.match(html, /GitHub · 远程/);
  assert.match(html, /Fetch File/);
  assert.match(html, />3 次</);
  assert.match(html, /Read File/);
  assert.match(html, /Search Code/);
  assert.match(html, />3 次</);
  assert.doesNotMatch(html, /正文不应影响统计/);
  assert.doesNotMatch(html, /fetch_file|search_code/);
});

test("counts loaded web search and open calls separately from other services", () => {
  const conversationId = id();
  const msg = message(
    [
      toolActivity("web_search"),
      toolActivity("web_search"),
      toolActivity("open_url"),
      toolActivity("search_web"),
      toolActivity("open_webpage"),
      activity("search", { service: "网页搜索" }),
      activity("open", { service: "网页搜索" }),
      activity("search", { service: "websearch", connection: "local" }),
      activity("web_search", { service: "联网搜索" }),
      activity("search", { service: "GitHub" }),
      toolActivity("web_search", "failed"),
    ],
    { conversationId },
  );
  const groups = collectToolSources([msg], conversationId);
  const web = groups.filter((g) => g.label === "网页搜索");
  assert.equal(web.length, 1);
  assert.deepEqual(
    Object.fromEntries(web[0].actions.map((a) => [a.label, a.count])),
    { 已搜索: 6, 打开网页: 3 },
  );
  const github = groups.find((g) => g.label === "GitHub · 远程");
  assert.ok(github);
  assert.deepEqual(
    github.actions.map((a) => [a.label, a.count]),
    [["Search", 1]],
  );
  const html = render({ conversationId, messages: [msg] });
  assert.match(html, /网页搜索/);
  assert.match(html, /已搜索/);
  assert.match(html, />6 次</);
  assert.match(html, /打开网页/);
  assert.match(html, />3 次</);
});

test("ignores built-in conversation tools and non-web tool activities", () => {
  const conversationId = id();
  const msg = message(
    [
      toolActivity("读取会话文件"),
      toolActivity("列出会话文件"),
      toolActivity("生成文件"),
      toolActivity("搜索会话文件"),
      toolActivity("读取技能"),
      toolActivity("search"),
      toolActivity("open"),
    ],
    { conversationId },
  );
  assert.deepEqual(collectToolSources([msg], conversationId), []);
  assert.equal(render({ conversationId, messages: [msg] }), "");
});

test("keeps GitHub open and ignores unqualified search and open", () => {
  const conversationId = id();
  const msg = message(
    [
      toolActivity("读取技能"),
      toolActivity("search"),
      toolActivity("open"),
      activity("open", { service: "GitHub" }),
    ],
    { conversationId },
  );
  const groups = collectToolSources([msg], conversationId);
  assert.equal(groups.length, 1);
  const github = groups.find((g) => g.label === "GitHub · 远程");
  assert.ok(github);
  assert.deepEqual(
    github.actions.map((a) => [a.label, a.count]),
    [["Open", 1]],
  );
  assert.equal(
    groups.find((g) => g.label === "网页搜索"),
    undefined,
  );
});

test("ignores unauthorized, foreign, incomplete, duplicate and non-service activities", () => {
  const conversationId = id();
  const other = id();
  const dupId = id();
  const first = message(
    [
      activity("fetch_file", {}, dupId),
      activity("fetch_file"),
      toolActivity("读取技能"),
      otherActivity({
        kind: "reasoning-summary",
        summary: "思考",
        status: "completed",
      }),
      otherActivity({
        kind: "terminal",
        operation: "build",
        exitCode: 0,
        status: "completed",
      }),
      activity("fetch_file", { connection: "local" }),
    ],
    { conversationId },
  );
  const duplicate = message([activity("fetch_file", {}, dupId)], {
    conversationId,
    id: first.id,
  });
  const redacted = message([activity("fetch_file"), activity("fetch_file")], {
    conversationId,
    redacted: true,
  });
  const foreign = message([activity("fetch_file")], { conversationId: other });
  const generating = message([activity("fetch_file")], {
    conversationId,
    status: "generating",
  });
  const groups = collectToolSources(
    [first, duplicate, redacted, foreign, generating],
    conversationId,
  );
  assert.equal(groups.length, 2);
  const remote = groups.find((g) => g.label === "GitHub · 远程");
  const local = groups.find((g) => g.label === "GitHub · 本地");
  assert.ok(remote);
  assert.ok(local);
  assert.deepEqual(
    remote.actions.map((a) => [a.label, a.count]),
    [["Fetch File", 2]],
  );
  assert.deepEqual(
    local.actions.map((a) => [a.label, a.count]),
    [["Fetch File", 1]],
  );
  assert.equal(render({ conversationId, messages: [foreign] }), "");
  assert.equal(render({ conversationId, messages: [redacted] }), "");
  assert.equal(render({ conversationId, messages: [] }), "");
});

test("labels loaded range and offers loading older messages without data", () => {
  const html = render({
    conversationId: id(),
    messages: [],
    hasOlderMessages: true,
    onOlderMessages: () => {},
  });
  assert.match(html, /仅统计已加载消息/);
  assert.match(html, /<button[^>]*type="button"[^>]*>加载更早记录<\/button>/);
  const loading = render({
    conversationId: id(),
    messages: [],
    hasOlderMessages: true,
    loadingOlderMessages: true,
    onOlderMessages: () => {},
  });
  assert.match(loading, /<button[^>]*type="button"[^>]*disabled=""/);
  assert.match(loading, /加载中…/);
  assert.equal(render({ conversationId: id(), messages: [] }), "");
});

import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Confirmation } from "../../../../src/chat/_lib/chat-approvals";
import type { ChatTool } from "../../../../src/chat/_lib/chat-mcp";
import { calendar, id } from "../_lib/chat-plugins.fixture";

register("./chat-tools-loader.mjs", import.meta.url);
const { ChatConfirmation } =
  await import("../../../../src/chat/_components/chat-confirmation.tsx");
const { ChatToolOptions } =
  await import("../../../../src/chat/_components/chat-tool-options.tsx");
const { ChatToolPicker, SelectedTools } =
  await import("../../../../src/chat/_components/chat-tool-picker.tsx");

function picker() {
  const never = async () => assert.fail();
  const f = calendar();
  const api = {
    signal: new AbortController().signal,
    listMcpConnections: never,
    listMcpTools: never,
    listMcpApprovals: never,
    decideMcpApproval: never,
  };
  const tools = f.tools({
    userId: 1,
    epoch: 0,
    api,
    selected: [],
    choose: never,
    change: never,
  })!;
  return { f, tools };
}

test("no plugin reads or selected chips on initial render; a committed chip names the actual source and tool", async () => {
  const { f, tools } = picker();
  assert.equal(
    renderToStaticMarkup(
      createElement(ChatToolPicker, { ...tools, open: false, close() {} }),
    ),
    "",
  );
  assert.match(
    renderToStaticMarkup(
      createElement(ChatToolPicker, { ...tools, open: true, close() {} }),
    ),
    /日历甲/,
  );
  assert.equal(renderToStaticMarkup(createElement(SelectedTools, tools)), "");
  assert.equal(f.reads(), 0);
  const options = await tools.plugins![0].open(new AbortController().signal);
  const html = renderToStaticMarkup(
    createElement(SelectedTools, {
      ...tools,
      plugin: { options, selected: options.tools },
    }),
  );
  assert.match(html, /日历甲 1\.0\.0 · 本人日历 · listEvents/);
  assert.doesNotMatch(html, /mcp\.t|[a-f0-9]{8}-/);
});

test("one logical tool groups separate personal and plugin origins, never same-name tools on another connection", async () => {
  const { f, tools } = picker();
  const options = await tools.plugins![0].open(new AbortController().signal);
  const direct: ChatTool = {
    ...f.bound,
    id: f.link.toolId.replace("@2", "@1"),
    revision: 7,
    transport: "streamable-http",
    description: "个人描述",
  };
  const other = {
    ...direct,
    id: "mcp.t" + id().replaceAll("-", "") + "@1",
    connectionId: id(),
    serviceId: id(),
    service: "另一服务",
  };
  const html = renderToStaticMarkup(
    createElement(ChatToolOptions, {
      items: [direct, other],
      sources: [options],
      term: "",
      personal: [direct],
      full: false,
      onPersonal: () => assert.fail(),
      onPlugin: () => assert.fail(),
    }),
  );
  assert.equal(html.match(/role="group"/g)?.length, 2);
  assert.equal(html.match(/aria-pressed="true"/g)?.length, 1);
  // The shared button mirrors its native disabled state in data-disabled.
  assert.equal(html.match(/<button\b[^>]*\sdisabled=""/g)?.length, 1);
  assert.match(html, /插件 · <bdi>日历甲/);
  assert.match(html, /https:\/\/calendar.example/);
  assert.match(html, /个人工具/);
  assert.match(html, /另一服务/);
  assert.doesNotMatch(html, /mcp\.t|[a-f0-9]{8}-/);
});

function preview() {
  const { at, bound, link } = calendar();
  return {
    conversationId: id(),
    assistantId: id(),
    modelId: id(),
    modelName: "接收模型甲",
    service: bound.service,
    name: bound.name,
    connectionId: bound.connectionId,
    serviceId: bound.serviceId,
    origin: bound.origin,
    hasCredential: true,
    toolId: link.toolId,
    revision: 7,
    arguments: { from: "具体参数\u202e" },
    callId: id(),
    approvalId: id(),
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    source: {
      kind: "plugin" as const,
      installationId: at.installationId,
      revisionId: at.expectedRevisionId,
      linkId: link.linkId,
      ref: link.ref,
    },
  };
}
function render(value: Confirmation["preview"]) {
  const html = renderToStaticMarkup(
    createElement(ChatConfirmation, {
      confirmation: {
        preview: value,
        pluginName: "日历甲",
        decide: () => assert.fail(),
      },
      details: createRef<HTMLDivElement>(),
      onStop: () => assert.fail(),
    }),
  );
  assert.doesNotMatch(html, /mcp\.t|[a-f0-9]{8}-|\u202e/);
  assert.match(html, /本人日历/);
  assert.match(html, /listEvents/);
  assert.match(html, /https:\/\/calendar.example/);
  return html;
}

test("invoke exposes only source, destination and exact escaped arguments; release replaces them with output and recipient", () => {
  const current = preview();
  const invoke = render({ ...current, phase: "invoke" });
  assert.match(invoke, /日历甲/);
  assert.match(invoke, /具体参数\\u202e/);
  assert.doesNotMatch(invoke, /接收模型甲|仅外发这次结果/);
  const release = render({
    ...current,
    approvalId: id(),
    phase: "release",
    output: { event: "<合成事件>" },
  });
  assert.match(release, /日历甲/);
  assert.match(release, /&lt;合成事件&gt;/);
  assert.match(release, /接收模型甲/);
  assert.doesNotMatch(release, /具体参数|仅允许本次调用/);
});

test("personal and skill approvals never borrow the selected plugin label", () => {
  const current = preview();
  const direct = render({
    ...current,
    phase: "invoke",
    source: { kind: "direct" },
  });
  assert.match(direct, /个人工具/);
  const skill = render({
    ...current,
    phase: "invoke",
    source: { kind: "skill", skill: { id: id(), version: 2 } },
  });
  assert.match(skill, /个人技能调用 · 版本 2/);
  assert.doesNotMatch(direct + skill, /日历甲/);
});

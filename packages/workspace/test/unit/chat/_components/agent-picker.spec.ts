import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { searchAgentPickerEntries } from "../../../../src/chat/_components/agent-picker-search.ts";

register("../../_components/local-workspace-loader.mjs", import.meta.url);
const { AgentChooser } = await import("../../../../src/chat/_components/agent-picker.tsx");
const { PermissionMenu } = await import("../../../../src/chat/_components/permission-menu.tsx");
const agents = [
  { id: "cloud", name: "Everon Cloud" },
  { id: "kimi", name: "Kimi Code" },
  { id: "codex", name: "Codex" },
] as const;

test("Agent 搜索允许中文别名、厂商和命令名，搜索不添加宿主未提供的选项", () => {
  for (const [query, id] of [["云端", "cloud"], ["月之暗面", "kimi"], ["OpenAI", "codex"], [" CODEX ", "codex"]])
    assert.equal(searchAgentPickerEntries(agents, query)[0]?.id, id);
  assert.deepEqual(searchAgentPickerEntries(agents, "千问"), []);
  assert.deepEqual(searchAgentPickerEntries(agents, ""), agents);
});

test("新对话、侧边选择和历史切换共用触发器，禁用时不展开", () => {
  for (const [intent, label] of [
    ["new", "Codex，选择 Agent 新建对话"], ["side", "侧边聊天 Agent"], ["switch", "切换 Agent"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(AgentChooser, {
      agents, intent, current: "codex", label: "Codex", disabled: true, onChoose: () => assert.fail(),
    }));
    assert.ok(html.includes('aria-label="' + label + '"'));
    assert.match(html, /<button[^>]+disabled/);
    assert.doesNotMatch(html, /role="dialog"/);
  }
});

test("权限触发器反映当前生效模式，不从旧记录推断或自动申请访问", () => {
  const unexpected = () => assert.fail("不应执行权限操作");
  for (const value of ["read-only", "workspace-write", "full-access"] as const) {
    const html = renderToStaticMarkup(createElement(PermissionMenu, {
      value, side: true, busy: true, disabled: false, select: unexpected, clear: unexpected,
      grant: { tools: ["Bash"] },
    }));
    assert.ok(html.includes('data-permission="' + value + '"'));
    assert.match(html, /aria-label="侧边聊天执行权限"/);
    assert.doesNotMatch(html, /Bash/);
  }
});

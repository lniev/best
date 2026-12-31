import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./activity-view-loader.mjs", import.meta.url);
const { History } = await import("../../../../src/chat/_components/conversation-history.tsx");
const { DeleteConversationDialog } = await import("../../../../src/chat/_components/conversation-forms.tsx");
type Props = ComponentProps<typeof History>;

const row = {
  id: crypto.randomUUID(),
  title: "计划草案",
  modelId: crypto.randomUUID(),
  createdAt: "2026-04-01T00:00:00Z",
  updatedAt: "2026-04-01T00:00:00Z",
  pinnedAt: null,
};
const projects: Props["projects"] = (_, rows, render, current) =>
  createElement("section", { title: current }, "项目", ...rows.map((item) => render(item)));

function history(props: Partial<Props>) {
  return renderToStaticMarkup(
    createElement(History, {
      search: "",
      conversations: [],
      conversationId: row.id,
      messages: [],
      ...props,
    } as Props),
  );
}

test("a project sidebar owns cloud rows and does not append a separate list or empty state", () => {
  const empty = history({ projects, local: true });
  assert.match(empty, /搜索项目和会话/);
  assert.doesNotMatch(empty, /Everon Cloud|暂无历史对话|本机会话/);
  const html = history({ projects, conversations: [row], hasMoreConversations: true });
  assert.doesNotMatch(html, /最近|Everon Cloud/);
  assert.match(html, /加载更多对话/);
  assert.match(html, /aria-current="page"/);
  assert.equal(html.match(/管理对话：计划草案/g)?.length, 1);
  assert.doesNotMatch(history({ projects, local: true, conversations: [row] }), /aria-current/);
  assert.match(history({ projects, conversationsError: "网络异常" }), /重试/);
});

test("web history keeps its empty message and pinned and recent sections", () => {
  assert.match(history({}), /暂无历史对话/);
  const pinned = { ...row, id: crypto.randomUUID(), pinnedAt: row.createdAt };
  assert.match(history({ conversations: [pinned, row] }), /置顶.*最近/);
});

test("search hits use a single selectable row with the match text and a separate management trigger", () => {
  const hit = {
    ...row,
    match: { messageId: crypto.randomUUID(), partId: "text-1", snippet: "正文 <标记>" },
  };
  const html = history({ conversations: [hit, hit], search: "正文" });
  assert.equal(html.match(/data-sidebar-row="conversation"/g)?.length, 1);
  assert.match(html, /aria-keyshortcuts="Shift\+F10 ContextMenu"/);
  assert.match(html, /<bdi>计划草案<\/bdi><small>正文 &lt;标记&gt;<\/small>/);
  assert.match(html, /<\/button><div[^>]*><button[^>]*aria-label="管理对话：计划草案"/);
  assert.doesNotMatch(history({ conversations: [hit] }), /<small>正文/);
});

test("conversation deletion keeps the safe cancellation action and never submits while generating", () => {
  function confirm(generating: boolean, pending: boolean) {
    return renderToStaticMarkup(createElement(DeleteConversationDialog, {
      title: "示例对话",
      generating,
      pending,
      onCancel() {},
      onDelete() {},
    }));
  }
  const dialog = confirm(true, false);
  const heading = dialog.match(/aria-labelledby="([^"]+)"/)?.[1];
  const description = dialog.match(/aria-describedby="([^"]+)"/)?.[1];
  assert.ok(heading && dialog.includes(`<h2 id="${heading}">删除对话？</h2>`));
  assert.ok(description && dialog.includes(`<p id="${description}"`));
  assert.match(dialog, /示例对话.*请先停止生成再删除/);
  assert.match(dialog, /<button[^>]*>取消<\/button><button[^>]* disabled[^>]*>确认删除<\/button>/);
  const busy = confirm(false, true);
  assert.match(busy, /<dialog[^>]*aria-busy="true"/);
  assert.equal(busy.match(/<button[^>]* disabled/g)?.length, 2);
});

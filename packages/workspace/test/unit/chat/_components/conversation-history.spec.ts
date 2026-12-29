import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./activity-view-loader.mjs", import.meta.url);
const { History } = await import("../../../../src/chat/_components/conversation-history.tsx");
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
  assert.doesNotMatch(empty, /Best Cloud|暂无历史对话|本机会话/);
  const html = history({ projects, conversations: [row], hasMoreConversations: true });
  assert.doesNotMatch(html, /最近|Best Cloud/);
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

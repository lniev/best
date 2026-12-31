import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../../_components/local-workspace-loader.mjs", import.meta.url);
const { ChatQuestion, CloudReply } = await import("../../../../src/chat/_components/message-view.tsx");

function render(props: Parameters<typeof CloudReply>[0]) {
  return renderToStaticMarkup(createElement(CloudReply, props));
}

test("历史附件按文件片段定位，没有读取能力时只展示名称并兼容旧记录", () => {
  const html = renderToStaticMarkup(createElement(ChatQuestion, {
    content: "查看",
    attachmentNames: ["legacy.txt"],
    parts: [
      { id: "first", type: "file", name: "logo.png" },
      { id: "second", type: "file", name: "logo.png" },
    ],
  }));
  assert.match(html, /data-message-part="first".*data-message-part="second"/s);
  assert.doesNotMatch(html, /<img\b|<button\b|legacy\.txt/);
  const old = renderToStaticMarkup(createElement(ChatQuestion, {
    content: "", attachmentNames: ["legacy.txt"],
  }));
  assert.match(old, /legacy\.txt/);
});

test("a cloud or temporary reply keeps its progress after the last part until generation ends", () => {
  const html = render({
    generating: true, status: "generating", children: "已完成的步骤",
  });
  assert.equal(html.match(/data-reply-progress/g)?.length, 1);
  assert.match(html, /已完成的步骤.*role="status" data-reply-progress="".*处理中…/s);
  for (const status of ["completed", "failed", "stopped"] as const) {
    const settled = render({
      generating: false, status, children: "回复",
    });
    assert.doesNotMatch(settled, /data-reply-progress/);
  }
});

test("an announced activity or delegated task does not get a second generic spinner", () => {
  const streaming = render({
    generating: true, status: "generating", streamingText: "正在输出", children: "正在输出",
  });
  assert.match(streaming, /正在输出/);
  assert.doesNotMatch(streaming, /data-reply-progress|data-everon-spinner/);
  const activity = render({
    generating: true, status: "generating", activity: "等待确认", children: null,
  });
  assert.match(activity, /data-activity-announcement.*等待确认/s);
  assert.doesNotMatch(activity, /data-reply-progress/);
  const delegated = render({
    generating: false, status: "generating", children: "子任务进行中",
  });
  assert.doesNotMatch(delegated, /data-reply-progress/);
});

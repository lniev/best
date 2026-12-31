import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./local-workspace-loader.mjs", import.meta.url);
const { CommandApproval } = await import("../../../src/_components/approval-card.tsx");
const { FeedbackState } = await import("../../../src/_components/feedback.tsx");
const sample = {
  title: "执行检查", source: "示例项目", detail: "echo <检查>",
  onDecision: () => assert.fail("渲染时不得提交决策"),
};

test("设计示例可显示授权选项，不能携带真实审批标记", () => {
  const html = renderToStaticMarkup(createElement(CommandApproval, {
    ...sample, remember: "本会话可用", persist: "后续任务可用",
  }));
  assert.match(html, /echo &lt;检查&gt;/);
  assert.match(html, /本会话允许/);
  assert.match(html, /本项目始终允许/);
  assert.doesNotMatch(html, /data-approval-(id|task|choice|network)=/);
});

test("已超时的联网请求禁用所有操作，不提供项目级授权", () => {
  const html = renderToStaticMarkup(createElement(CommandApproval, {
    ...sample, allowNetwork: true, persist: "后续任务可用", expiresAt: 0,
  }));
  assert.match(html, /审批已超时/);
  assert.doesNotMatch(html, /本项目始终允许|后续任务可用/);
  assert.match(html, /<input[^>]*disabled/);
  assert.equal(html.match(/<button[^>]*disabled/g)?.length, 2);
});

test("异常与加载区只呈现宿主提供的操作，失败不会自行提供重放按钮", () => {
  for (const tone of ["loading", "warning", "error", "empty", "success"] as const) {
    const html = renderToStaticMarkup(createElement(FeedbackState, { tone, title: "示例内容" }));
    assert.ok(html.includes(tone === "error" ? 'role="alert"' : 'role="status"'));
    assert.match(html, /示例内容/);
    assert.doesNotMatch(html, /<button/);
  }
});

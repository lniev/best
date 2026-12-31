import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./local-workspace-loader.mjs", import.meta.url);
const { ComputerApprovalDialog } = await import("../../../src/_components/computer-approval.tsx");

function render(props: Partial<ComponentProps<typeof ComputerApprovalDialog>> = {}) {
  return renderToStaticMarkup(createElement(ComputerApprovalDialog, {
    message: "允许查看这个窗口吗？",
    choices: ["本轮允许"],
    onDecide: () => assert.fail("渲染时不能发出审批请求"),
    ...props,
  }));
}

test("设计示例不提供主进程认可的 ID 或选择标记，且只显示给定授权项", () => {
  const html = render();
  assert.match(html, /拒绝/);
  assert.match(html, /本轮允许/);
  assert.doesNotMatch(html, /data-cua-|始终允许|停止并接管/);
});

test("真实审批保留拒绝、单次、持久化的精确索引，接管不带授权标记", () => {
  const requestId = crypto.randomUUID();
  const html = render({
    requestId, choices: ["本轮允许", "始终允许"], agentName: "Everon Cloud",
    onStop: () => assert.fail("渲染时不能接管"),
  });
  const buttons = html.match(/<button\b[^>]*>.*?<\/button>/gs) ?? [];
  assert.equal(buttons.length, 4);
  for (const [choice, name] of [["deny", "拒绝"], ["0", "本轮允许"], ["1", "始终允许"]]) {
    const button = buttons.find(element => element.includes(name));
    assert.ok(button);
    assert.ok(button.includes('data-cua-id="' + requestId + '"'));
    assert.ok(button.includes('data-cua-choice="' + choice + '"'));
  }
  assert.doesNotMatch(buttons.find(element => element.includes("停止并接管"))!, /data-cua-/);
  assert.match(html, /Everon Cloud 在后续任务中/);
});

test("等待提交时不重复审批，仍可停止接管；失败信息只作为文字展示", () => {
  const pending = render({ requestId: crypto.randomUUID(), pending: true, onStop() {} });
  assert.match(pending, /正在处理电脑操作请求/);
  const buttons = pending.match(/<button\b[^>]*>/g) ?? [];
  assert.ok(buttons.filter(button => button.includes("data-cua-id")).every(button => button.includes("disabled")));
  assert.ok(buttons.some(button => button.includes("停止") && !button.includes("disabled")));
  const failed = render({ issue: "<script>fake()</script>" });
  assert.match(failed, /role="alert"/);
  assert.doesNotMatch(failed, /<script>/);
});

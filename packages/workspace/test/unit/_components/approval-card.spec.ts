import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./local-workspace-loader.mjs", import.meta.url);
const { CommandApproval, QuestionCard, questionAnswerFromDraft } = await import("../../../src/_components/approval-card.tsx");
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

const question = {
  header: "功能范围",
  question: "现有改动面板的功能要保留吗？",
  options: [
    { label: "保留全部 (Recommended)", description: "包括筛选、搜索和分栏 diff" },
    { label: "按示例精简", description: "<script>示例</script>" },
  ],
  multiSelect: false,
};
const request = {
  source: "Claude Code · 项目",
  onAnswer: () => assert.fail("推荐项不能自动提交"),
};

test("逐题展示单选与其他回答，推荐为提示，不预选且示例中无真实决策标记", () => {
  const html = renderToStaticMarkup(createElement(QuestionCard, {
    ...request, questions: [question, { ...question, header: "项目下拉", question: "支持切换项目吗？" }],
  }));
  assert.match(html, /1 \/ 2 · 功能范围/);
  assert.match(html, /现有改动面板的功能要保留吗？/);
  assert.match(html, /保留全部.*推荐/);
  assert.match(html, /包括筛选、搜索和分栏 diff/);
  assert.match(html, /&lt;script&gt;示例&lt;\/script&gt;/);
  assert.match(html, /其他/);
  assert.equal(html.match(/type="radio"/g)?.length, 3);
  assert.doesNotMatch(html, /<textarea/);
  assert.match(html, /<button[^>]*disabled[^>]*>下一步<\/button>/);
  assert.doesNotMatch(html, /项目下拉|提交回答|checked|授权|允许|Recommended|data-question-|data-approval-(id|choice|task)/);
});

test("真实多选追问只给提交和取消绑定当前问题，禁止隐式提交聊天表单", () => {
  const binding = { approvalId: crypto.randomUUID(), taskId: crypto.randomUUID() };
  const html = renderToStaticMarkup(createElement(QuestionCard, {
    ...request, questions: [{ ...question, multiSelect: true }], binding,
  }));
  assert.match(html, /可多选/);
  assert.equal(html.match(/type="checkbox"/g)?.length, 3);
  assert.doesNotMatch(html, /<textarea/);
  assert.ok(html.includes('data-approval-task="' + binding.taskId + '"'));
  assert.doesNotMatch(html, /checked|type="submit"|data-approval-(id|choice|network)|拒绝|授权/);
  for (const [action, label] of [["submit", "提交回答"], ["cancel", "取消回答"]]) {
    const button = html.match(/<button\b[^>]*>.*?<\/button>/gs)?.find(item => item.includes(label));
    assert.ok(button?.includes('data-question-id="' + binding.approvalId + '"'));
    assert.ok(button?.includes('data-question-action="' + action + '"'));
    assert.equal(button?.includes("disabled"), action === "submit");
  }
});

test("单选更换选项保留原草稿，只提交当前选项的非空补充", () => {
  const draft = { selected: [1], other: false, text: "未选中的其他回答", notes: ["  需要分栏  ", "  "] };
  assert.deepEqual(questionAnswerFromDraft(draft), { selected: [1] });
  assert.deepEqual(questionAnswerFromDraft({ ...draft, selected: [0] }), {
    selected: [0], notes: [{ index: 0, text: "需要分栏" }],
  });
  assert.deepEqual(questionAnswerFromDraft({ ...draft, selected: [], other: true }), {
    selected: [], text: "未选中的其他回答",
  });
});

test("多选按原始序号分别关联补充，其他回答独立提交", () => {
  assert.deepEqual(questionAnswerFromDraft({
    selected: [0, 2, 3], other: true, text: "还需导出", notes: ["  按分支筛选 ", "忽略", "\n", "  跨文件\n检索  "],
  }), {
    selected: [0, 2, 3], text: "还需导出",
    notes: [{ index: 0, text: "按分支筛选" }, { index: 3, text: "跨文件\n检索" }],
  });
});

test("过期或请求处理中禁止编辑和回答，超时文案仅说明回答状态", () => {
  for (const state of [{ expiresAt: 0 }, { disabled: true }]) {
    const html = renderToStaticMarkup(createElement(QuestionCard, { ...request, ...state, questions: [question] }));
    assert.match(html, /<fieldset[^>]*disabled/);
    assert.equal(html.match(/<button[^>]*disabled/g)?.length, 2);
    if ("expiresAt" in state) assert.match(html, /回答已超时/);
    assert.doesNotMatch(html, /审批|授权/);
  }
});

test("异常与加载区只呈现宿主提供的操作，失败不会自行提供重放按钮", () => {
  for (const tone of ["loading", "warning", "error", "empty", "success"] as const) {
    const html = renderToStaticMarkup(createElement(FeedbackState, { tone, title: "示例内容" }));
    assert.ok(html.includes(tone === "error" ? 'role="alert"' : 'role="status"'));
    assert.match(html, /示例内容/);
    assert.doesNotMatch(html, /<button/);
  }
});

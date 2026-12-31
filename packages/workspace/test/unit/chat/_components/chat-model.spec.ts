import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatModel } from "../../../../src/chat/_lib/chat-view.ts";
import { effortSliderLevels } from "../../../../src/chat/_components/model-picker/effort-levels.ts";

register("../../_components/local-workspace-loader.mjs", import.meta.url);
const { ChatModelControl } = await import("../../../../src/chat/_components/chat-model.tsx");

function unexpected() {
  assert.fail("rendering the model trigger must not change the model or fetch the catalog");
}

function render(model: ChatModel | null) {
  return renderToStaticMarkup(createElement(ChatModelControl, {
    form: createRef<HTMLFormElement>(), model, onSelectModel: unexpected,
    onReloadModels: unexpected, sending: true,
  }));
}

test("云端强度沿用目录声明的档位，只给本机模型增加恢复默认档", () => {
  const choice = { id: "demo", name: "示例", efforts: ["high", "none", "low", "none"] };
  assert.deepEqual(effortSliderLevels(choice, false).map(item => item.label), ["关闭", "低", "高"]);
  assert.deepEqual(effortSliderLevels(choice).map(item => item.label), ["默认", "关闭", "低", "高"]);
});

test("云端模型刷新保留选择，禁用推理配置时不显示旧强度", () => {
  const model: Extract<ChatModel, { kind: "select" }> = {
    kind: "select", selected: { id: "demo", name: "示例", isDefault: true, reasoningEfforts: ["none", "high"] },
    options: [], refreshing: true, reasoningEffort: "high", revoked: false,
  };
  const active = render({ ...model, onReasoningEffort: unexpected });
  assert.match(active, /aria-label="选择模型：示例"/);
  assert.match(active, /选择下一轮使用的模型/);
  assert.match(active, />高</);
  assert.doesNotMatch(render(model), />高</);
  const revoked = render({ ...model, selected: undefined, revoked: true });
  assert.match(revoked, /模型不可用，请重选/);
  assert.doesNotMatch(revoked, /示例|>高</);
});

test("云端模型缺失、加载、失败和空目录分别呈现对应状态", () => {
  assert.equal(render(null), "");
  assert.match(render({ kind: "loading" }), /正在加载模型/);
  assert.match(render({ kind: "error" }), /模型加载失败.*重试/);
  assert.match(render({ kind: "empty" }), /暂无可用模型.*刷新/);
});

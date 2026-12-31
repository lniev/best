import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkspaceTaskPanelProps } from "../../../../src/_lib/plugin-host";

register("../local-workspace-loader.mjs", import.meta.url);
const { PluginTaskView } = await import("../../../../src/_components/plugin-tasks/task-panel.tsx");
const { PluginTaskApproval } = await import("../../../../src/_components/plugin-tasks/task-controls.tsx");
const { PluginTaskPreview } = await import("../../../../src/_components/plugin-tasks/plugin-task-preview.tsx");

function unexpected(): never {
  assert.fail("仅显示任务不能批准、执行或读取结果");
}

const panel: WorkspaceTaskPanelProps = {
  actions: { command: unexpected, readResult: unexpected },
  rows: [], names: new Map(), mobile: false,
  close: unexpected, reopen: unexpected, showList: unexpected,
};

test("插件任务面板按宿主状态显示进度，不擅自授予读写、停止或重试", () => {
  const row = {
    operation: "math.squares", taskId: "task-internal", installationId: "app-internal",
    state: "running", percent: 100, seq: 8, canCancel: false, canRead: false, canOpen: false,
  } as const;
  const html = renderToStaticMarkup(createElement(PluginTaskView, { ...panel, rows: [row] }));
  assert.match(html, /正在处理/);
  assert.match(html, /100%/);
  assert.doesNotMatch(html, /已完成|停止任务|清除结果|查看结果|打开任务|internal/);
  const detail = renderToStaticMarkup(createElement(PluginTaskView, {
    ...panel, taskId: row.taskId, status: "expired",
  }));
  assert.match(detail, /授权已失效/);
  assert.doesNotMatch(detail, /重试|停止任务|查看结果|internal/);
});

test("无法核验的插件审批只允许取消，不能暴露继续执行的入口", () => {
  const html = renderToStaticMarkup(createElement(PluginTaskApproval, {
    name: "示例", prompt: { installationId: "app-internal", kind: "call" }, respond: unexpected,
  }));
  assert.equal(html.match(/<button\b/g)?.length, 1);
  assert.match(html, /取消/);
  assert.doesNotMatch(html, /开始计算|app-internal/);
});

test("设计预览复用任务列表，展示可操作和已完成示例且无宿主视图槽位", () => {
  const html = renderToStaticMarkup(createElement(PluginTaskPreview));
  assert.match(html, /继续计算/);
  assert.match(html, /停止任务/);
  assert.match(html, /查看结果/);
  assert.doesNotMatch(html, /data-best-local|data-plugin-container|data-plugin-approval|iframe/);
});

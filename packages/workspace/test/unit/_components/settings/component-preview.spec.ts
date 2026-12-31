import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../local-workspace-loader.mjs", import.meta.url);
const { ComponentPreview } = await import("../../../../src/_components/settings/component-preview.tsx");
const { default: DesignPreview } = await import("../../../../src/_components/settings/design-preview.tsx");

test("all preview sections start in the workbench theme with local controls only", (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected preview request"));
  for (const light of [true, false]) {
    const html = renderToStaticMarkup(createElement(DesignPreview, { light }));
    for (const label of [
      "工作台示例", "基础组件", "聊天", "导航与面板", "管理页面", "今日与资料",
      "开发工具", "导读与学习", "选择与定位", "文件与产物", "授权与反馈", "视觉检查",
    ]) {
      const pressed = label === "工作台示例";
      assert.match(html, new RegExp(`<button[^>]+aria-pressed="${pressed}"[^>]*>${label}</button>`));
      assert.match(html, new RegExp(`<option[^>]+>${label}</option>`));
    }
    assert.ok(html.includes('data-light="' + light + '"'));
    assert.match(html, /data-density="standard"/);
    assert.match(html, /1 步失败/);
  }
});

test("the component example exposes named single triggers and no open overlays", () => {
  const html = renderToStaticMarkup(createElement(ComponentPreview));
  for (const label of ["收藏示例", "显示选项", "更多操作"]) {
    const buttons = html.match(/<button[^>]*>/g)?.filter(tag => tag.includes('aria-label="' + label + '"'));
    assert.equal(buttons?.length, 1);
    assert.match(buttons![0], /data-slot="icon-button"/);
    assert.match(buttons![0], /type="button"/);
  }
  assert.match(html, /<input[^>]*readOnly/i);
  assert.match(html, /<textarea[^>]*data-slot="textarea"/);
  assert.doesNotMatch(html, /<dialog|data-ev-popup=|<button[^>]*>\s*<button/);
});

test("chat preview uses the real composer and distinguishes step failures from the turn state", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected chat request"));
  const { ChatPreview } = await import("../../../../src/_components/settings/chat-preview.tsx");
  function render(state: Parameters<typeof ChatPreview>[0]["state"]) {
    return renderToStaticMarkup(createElement(ChatPreview, {
      state, change: () => assert.fail("unexpected preview action"),
    }));
  }
  const mixed = render("partial");
  assert.match(mixed, /data-chat-composer=""/);
  assert.match(mixed, /aria-label="本轮附件"/);
  assert.match(mixed, /data-activity-trigger=""[^>]*aria-label="执行过程，已完成 1 步，1 步失败"/);
  assert.match(mixed, /aria-label="复制回复"/);
  for (const [state, icon] of [
    ["reading", "file-text"], ["searching", "search"], ["running", "terminal"],
  ] as const) {
    const running = render(state);
    assert.equal(running.match(/aria-label="停止生成"/g)?.length, 1);
    assert.equal(running.match(/data-tool-motion=""/g)?.length, 1);
    assert.match(running, new RegExp("lucide-" + icon));
    assert.doesNotMatch(running, /data-reply-progress|data-everon-spinner/);
  }
  const processing = render("processing");
  assert.equal(processing.match(/data-everon-spinner="" aria-hidden="true"/g)?.length, 1);
  assert.match(processing, /data-reply-progress=""[^>]*>.*处理中…/s);
  assert.doesNotMatch(processing, /data-tool-motion/);
  for (const state of ["partial", "approval", "completed", "stopped", "failed"] as const)
    assert.doesNotMatch(render(state), /data-reply-progress|data-everon-spinner|data-tool-motion/);
  const approval = render("approval");
  assert.match(approval, /允许本次/);
  assert.doesNotMatch(approval, /data-chat-composer|<textarea/);
});

test("navigation preview uses scoped sidebar controls and one selected tool with no account or API", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected preview request"));
  const { NavigationPreview } = await import("../../../../src/_components/settings/navigation-preview.tsx");
  const html = renderToStaticMarkup(createElement(NavigationPreview));
  assert.match(html, /aria-label="示例工作区"/);
  assert.match(html, /aria-label="搜索项目和会话"/);
  assert.match(html, /data-sidebar-row="project"/);
  assert.equal(html.match(/data-sidebar-row="conversation"/g)?.length, 3);
  assert.match(html, /2 个文件已修改/);
  assert.match(html, /新增 15 行，删除 14 行/);
  assert.match(html, /预览文件变更 src\/pages\/SelfServiceBI\/components\/charts\/BiPlot.tsx/);
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1);
  assert.match(html, /role="tabpanel"/);
  assert.doesNotMatch(html, /登录|退出登录|当前账号|aria-keyshortcuts="(?:Meta|Control)\+K"/);
});

test("the visual audit compares the three interface weights using the same label", async () => {
  const { VisualCheck } = await import("../../../../src/_components/settings/visual-check.tsx");
  const html = renderToStaticMarkup(createElement(VisualCheck, { light: false }));
  assert.deepEqual([...html.matchAll(/data-weight="(\d+)"/g)].map(m => m[1]), ["400", "500", "600"]);
  assert.equal(html.match(/<bdi[^>]+>查看当前分支 · Everon<\/bdi>/g)?.length, 3);
});

test("management preview starts with isolated examples, a shared directory and accessible control names", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected management request"));
  const { ManagementPreview } = await import("../../../../src/_components/settings/management-preview.tsx");
  const html = renderToStaticMarkup(createElement(ManagementPreview));
  assert.match(html, /aria-label="示例管理页面"/);
  assert.match(html, /aria-label="示例扩展目录"/);
  assert.match(html, /aria-label="搜索插件"/);
  assert.match(html, /插件.*应用.*MCP.*技能/);
  assert.equal(html.match(/data-management-row=""/g)?.length, 2);
  assert.equal(html.match(/role="switch"/g)?.length, 2);
  assert.match(html, /aria-label="文档助手 启用状态"/);
  assert.doesNotMatch(html, /退出登录|进入会话|<dialog|<iframe/);
});

test("workday example renders real rows without connecting to a workspace", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected preview request"));
  const { WorkdayPreview } = await import("../../../../src/_components/settings/workday-preview.tsx");
  const html = renderToStaticMarkup(createElement(WorkdayPreview));
  for (const text of ["今日工作台", "我的订阅", "待我处理", "资料空间", "开始阅读", "完成待办 整理首页试用反馈"]) {
    assert.ok(html.includes(text));
  }
  assert.equal(html.match(/data-management-row=""/g)?.length, 1);
  assert.doesNotMatch(html, /<dialog|<iframe|<form/);
});

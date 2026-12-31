import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, Fragment, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LocalAgentPanelProps } from "../../../src/session";

register("./local-workspace-loader.mjs", import.meta.url);
const { LocalWorkspace } = await import("../../../src/_components/local-workspace.tsx");
const { WorkspaceProvider } = await import("../../../src/session.tsx");
const { SettingsLayout } = await import("../../../src/_components/settings/settings-layout.tsx");

test("design navigation is available with or without desktop settings slots", () => {
  for (const desktop of [false, true]) {
    const props: ComponentProps<typeof SettingsLayout> = {
      light: true,
      section: "general",
      select: () => {},
      back: () => {},
      manager: "管理面板",
      browserSettings: desktop ? "浏览器面板" : undefined,
      computerSettings: desktop ? "电脑操作面板" : undefined,
      children: "通用面板",
    };
    const html = renderToStaticMarkup(createElement(SettingsLayout, props));
    assert.equal(html.match(/设计规范/g)?.length, 1);
    assert.equal(html.includes("浏览器"), desktop);
    assert.match(html, /通用面板/);
    assert.doesNotMatch(html, /管理面板|浏览器面板|电脑操作面板|data-design-preview/);
  }
});

for (const platform of ["darwin", "win32"]) {
  test("local-only workspace mounts the desktop slots without an API on " + platform, (t) => {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { documentElement: { dataset: { bestDesktop: platform } } },
    });
    t.after(() => { Reflect.deleteProperty(globalThis, "document"); });
    const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected cloud request"));
    const login = t.mock.fn();
    const userId = 7;
    let panel!: LocalAgentPanelProps;
    const provider: ComponentProps<typeof WorkspaceProvider> = {
      children: createElement(LocalWorkspace, { userId, onLogin: login }),
      extensionSlots: {
        localAgent(props) {
          panel = props;
          return props.render({
            title: "本机标题",
            picker: "选择 Agent",
            projects(query, rows) {
              assert.equal(query, "");
              assert.deepEqual(rows, []);
              return "本机项目";
            },
            workbench(content, heading, covered) {
              assert.equal(covered, false);
              return createElement(Fragment, null, heading, content, "本机工具面板");
            },
            thread: "本机对话内容",
            manager: "管理面板",
            onNew: t.mock.fn(),
            newLabel: "选择 Agent 新建对话",
          });
        },
      },
    };
    const html = renderToStaticMarkup(createElement(WorkspaceProvider, provider));
    assert.equal(panel.userId, userId);
    assert(panel.local && panel.active && !panel.managing && !panel.cloudBusy);
    assert.equal(panel.cloud.current, null);
    assert.deepEqual(panel.cloud.history, []);
    assert.match(html, new RegExp('data-caption="' + platform + '"'));
    assert.match(html, /data-ev-workspace="" data-light="false"/);
    assert.match(html, platform === "darwin" ? /Meta\+K/ : /Control\+K/);
    for (const label of ["选择 Agent", "新对话", "搜索项目和会话", "本机项目", "本机标题",
      "本机对话内容", "本机工具面板", "调整项目栏宽度", "账号菜单"])
      assert(html.includes(label), label);
    assert.doesNotMatch(html, /aria-label="(?:设置|切换[浅深]色主题)"/);
    const trigger = html.match(/<button[^>]*aria-label="账号菜单"[^>]*>.*?<\/button>/s)?.[0] ?? "";
    assert.equal(html.match(/role="img" aria-label="Everon"/g)?.length, 1);
    assert.match(html, /data-sidebar="expanded".*?aria-label="收起侧栏".*?aria-label="Everon".*?aria-label="对话侧栏"/s);
    assert.match(html, /role="group" aria-label="新建对话".*?aria-label="新对话".*?<\/button>选择 Agent/s);
    assert.match(trigger, /aria-haspopup="menu"/);
    assert.match(trigger, /<svg/);
    assert.doesNotMatch(trigger, /登录/);
    assert.doesNotMatch(html, />登录<|>\s*登录\s*<\/button>/);
    assert.doesNotMatch(html, /退出登录|当前登录账号|当前账号|管理面板|正在加载对话/);
    assert.equal(login.mock.callCount(), 0);
    panel.requestLogin?.();
    panel.openChat(false);
    panel.newCloudChat?.();
    panel.cloud.select("unused");
    panel.reloadModels();
    assert.equal(login.mock.callCount(), 5);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { TabWindowBridge, TabWindowState } from "../../../../src/shared/tab-window";
import { pageBridge, TabWindow } from "../../../../src/renderer/src/tab-window";

const tabs: TabWindowState = {
  platform: "darwin", activeId: "first", canReopen: false,
  tabs: [
    { id: "first", title: "Example" },
    { id: "second", title: "Private", privateMode: true },
  ],
};

const page = {
  pageId: "first", url: "https://example.test", title: "Example", loading: false,
  canGoBack: true, canGoForward: false,
};

function fixture() {
  return {
    start: vi.fn(async () => tabs), ready: vi.fn(), action: vi.fn(), onTabs: vi.fn(),
    browser: vi.fn<TabWindowBridge["browser"]>(async () => page),
    onBrowser: vi.fn<TabWindowBridge["onBrowser"]>(() => () => {}),
  };
}

it("renders the current page only, using the original browser controls in a standalone tab strip", () => {
  const bridge = fixture();
  for (const active of tabs.tabs) {
    const html = renderToStaticMarkup(<TabWindow bridge={bridge} state={{ ...tabs, activeId: active.id }} />);
    expect(html).toContain('data-mac="true"');
    expect(html.match(/data-browser-tab-id="[^"]+"/g)).toEqual([
      'data-browser-tab-id="first"', 'data-browser-tab-id="second"',
    ]);
    expect(html.match(/data-page-id="[^"]+"/g)).toEqual(['data-page-id="' + active.id + '"']);
    expect(html).toContain("浏览器导航");
    expect(html).toContain('aria-label="浏览器地址"');
    expect(html).toContain('aria-label="更多"');
    expect(html).toContain('aria-label="新建无痕标签页"');
    expect(html).toContain('aria-label="移回主窗口"');
    expect(html).toContain(active.privateMode ? "开始无痕浏览" : "打开网页");
  }
  expect(bridge.browser).not.toHaveBeenCalled();
});

it("binds page and profile commands and notifications to the mounted page", async () => {
  const bridge = fixture();
  const scoped = pageBridge(bridge, "first");
  await scoped.browser({ op: "state", restoreId: "first" });
  await scoped.browser({ op: "library" });
  await scoped.browser({ op: "configure", proxy: { mode: "direct", server: "" } });
  expect(bridge.browser.mock.calls.map(([command]) => [command.op, command.pageId])).toEqual([
    ["state", "first"], ["library", "first"], ["configure", "first"],
  ]);
  const listener = vi.fn();
  scoped.onBrowser(listener);
  const [receive, pageId] = bridge.onBrowser.mock.calls[0];
  expect(pageId).toBe("first");
  receive({ ...page, pageId: "second" });
  receive(page);
  expect(listener).toHaveBeenCalledExactlyOnceWith(page);
});

it("rejects cross-tab, disposal, project, credential and sharing commands before IPC", async () => {
  const bridge = fixture();
  const scoped = pageBridge(bridge, "first");
  for (const command of [
    { op: "state", pageId: "second" },
    { op: "state", restoreId: "second" },
    { op: "dispose", pageId: "first" },
    { op: "services", projectId: "project" },
    { op: "shareBrowser", pageId: "first", enabled: true },
    { op: "browserScope", scope: "cloud" },
    { op: "browserPasswords" },
    { op: "revealBrowserPassword", id: "secret" },
  ] as const) await expect(scoped.browser(command)).rejects.toThrow();
  expect(bridge.browser).not.toHaveBeenCalled();
});

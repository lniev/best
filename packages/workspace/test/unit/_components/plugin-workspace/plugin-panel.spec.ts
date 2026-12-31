import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  PluginCatalogItem,
  StaticPluginInstallation,
} from "@best/contracts";
import type { PluginHostStatus } from "../../../../src/_lib/plugin-host";
import { createPluginView } from "../../../../src/_hooks/use-workspace-plugin-view";

register("./plugin-panel-loader.mjs", import.meta.url);
const { PluginPanel } =
  await import("../../../../src/_components/plugin-workspace/plugin-panel.tsx");

const item: StaticPluginInstallation = {
  installationId: crypto.randomUUID(),
  version: 2,
  name: "<示例>",
  enabled: true,
  icon: null,
  pluginId: "sample",
  packageVersion: "1.0.1",
  packageDigest: "a".repeat(64),
  revisionId: crypto.randomUUID(),
  source: "directory",
  kind: "legacy",
  sidebarView: null,
  openViews: ["demo"],
  unsupported: [],
  requestedPermissions: [],
  removing: false,
};
function unexpected(): never {
  assert.fail("render may not start a request or open a page");
}
function render(
  app: PluginCatalogItem,
  status: PluginHostStatus,
  desktopTask = false,
) {
  const view = createPluginView(
    { resolvePlugin: unexpected, readPluginResources: unexpected },
    undefined,
    101,
    new AbortController().signal,
    {
      current: unexpected,
      verifiedAt: unexpected,
      canOpen: unexpected,
      refresh: unexpected,
      publish: unexpected,
      onReturn: unexpected,
      conflict: unexpected,
    },
  );
  return renderToStaticMarkup(
    createElement(PluginPanel, {
      active: {
        item: app,
        trigger: {} as HTMLElement,
        status,
        viewId: "binding" in app ? undefined : "demo",
      },
      view,
      obscured: desktopTask,
      taskOpen: desktopTask,
      covered: desktopTask,
      renderCaption: desktopTask
        ? (content) => createElement("section", null, "Everon", content)
        : undefined,
      full: false,
      toggle: unexpected,
      back: unexpected,
      retry: unexpected,
      hasChat: true,
      available: true,
      checking: false,
    }),
  );
}

test("the toolbar identifies the selected package page without any independent-open control or fallback copy", () => {
  for (const status of [
    "loading",
    "displayed",
    "denied",
    "timeout",
    "unsupported",
    "blocked",
    "failed",
    "expired",
  ] as const) {
    const html = render(item, status);
    assert.match(html, /1\.0\.1 · demo/);
    assert.match(html, /返回聊天/);
    assert.match(html, /&lt;示例&gt;/);
    assert.doesNotMatch(html, /独立打开|data-plugin-external|网站|网址/);
    assert.equal(html.includes(item.packageDigest), false);
  }
});

test("the original HTTPS toolbar retains manual external open and the chat return action", () => {
  const origin = "https://example.org";
  const html = render(
    {
      installationId: item.installationId,
      version: 2,
      enabled: true,
      name: "示例",
      icon: null,
      binding: { url: origin + "/", path: "/", origin },
    },
    "displayed",
  );
  assert.match(html, /data-plugin-external/);
  assert.match(html, /独立打开/);
  assert.match(html, /返回聊天/);
  assert.match(html, /https:\/\/example.org/);
});

test("a covering desktop task leaves the mounted plugin inert and keeps controls in the trusted toolbar", () => {
  const html = render(item, "displayed", true);
  assert.match(html, /<main [^>]*inert=""[^>]*data-plugin-workspace/);
  assert.match(
    html,
    /data-plugin-toolbar[^>]*><section>Everon.*返回聊天.*&lt;示例&gt;.*全屏.*<\/section>.*1\.0\.1 · demo.*<\/header>.*data-plugin-container/,
  );
  assert.match(html, /data-obscured="true" inert="" style="visibility:hidden"/);
  assert.doesNotMatch(html, /独立打开|data-plugin-external/);
  const web = render(item, "displayed");
  assert.doesNotMatch(web, /data-caption|inert=|<section>/);
});

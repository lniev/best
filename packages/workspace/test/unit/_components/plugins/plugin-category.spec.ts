import { test } from "node:test";
import assert from "node:assert/strict";
import {
  purposes,
  splitDirectory,
  destination,
} from "../../../../src/_components/plugins/plugin-category";

const standalone = {
  kind: "app" as const,
  sidebarView: "home",
  openViews: ["home"],
  name: "Demo",
  requestedPermissions: [],
  unsupported: [],
};
const dual = { ...standalone, kind: "hybrid" as const };
const chat = {
  ...standalone,
  kind: "chat" as const,
  sidebarView: null,
  openViews: [],
};
const legacy = { ...standalone, kind: "legacy" as const, sidebarView: null };

test("standalone app, legacy and binding are apps only, chat is plugins only, hybrid without declaration is both", () => {
  assert.deepEqual(purposes(standalone), { apps: true, plugins: false });
  assert.deepEqual(purposes(legacy), { apps: true, plugins: false });
  assert.deepEqual(purposes({ binding: {} }), { apps: true, plugins: false });
  assert.deepEqual(purposes(chat), { apps: false, plugins: true });
  assert.deepEqual(purposes(dual), { apps: true, plugins: true });
});

test("declaration and SDK chat capabilities drive plugin membership", () => {
  assert.deepEqual(purposes(standalone, { chatTools: ["list"] }), {
    apps: true,
    plugins: true,
  });
  assert.deepEqual(purposes(dual, { chatTools: [] }), {
    apps: true,
    plugins: false,
  });
  const panel = {
    ...standalone,
    sdk: {
      sdkMajor: 1 as const,
      views: ["chat"],
      chatPanels: ["chat"],
      taskCards: [],
    },
  };
  assert.deepEqual(purposes(panel, { chatTools: [] }), {
    apps: true,
    plugins: true,
  });
});

test("destination keeps the source when allowed and otherwise switches section", () => {
  assert.equal(destination(dual, "apps"), "apps");
  assert.equal(destination(dual, "plugins"), "plugins");
  assert.equal(destination(chat, "apps"), "plugins");
  assert.equal(destination(chat, "plugins"), "plugins");
  assert.equal(destination(standalone, "plugins"), "apps");
  assert.equal(destination(standalone, "apps"), "apps");
});

test("splitDirectory follows the authoritative array across enable, disable and removal", () => {
  const authoritative = [{ ...dual, enabled: true }];
  const first = splitDirectory(authoritative, () => undefined);
  assert.equal(first.plugins.length, 1);
  assert.equal(first.apps.length, 1);
  assert.equal(first.plugins[0], authoritative[0]);
  assert.equal(first.apps[0], authoritative[0]);

  authoritative[0].enabled = false;
  const second = splitDirectory(authoritative, () => undefined);
  assert.equal(second.plugins[0].enabled, false);
  assert.equal(second.apps[0].enabled, false);

  authoritative.splice(0, authoritative.length);
  const third = splitDirectory(authoritative, () => undefined);
  assert.deepEqual(third.plugins, []);
  assert.deepEqual(third.apps, []);
});

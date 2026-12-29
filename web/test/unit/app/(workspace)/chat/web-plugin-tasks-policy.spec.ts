import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PLUGIN_SQUARES_TARGET as operation,
  pluginCatalogSnapshotSchema,
} from "@best/contracts";
import {
  permitted,
  validPage,
  taskPrompt,
} from "@/app/(workspace)/chat/web-plugin-tasks-policy";

const installationId = crypto.randomUUID();
const target = {
  userId: 101,
  installationId,
  revisionId: crypto.randomUUID(),
  version: 2,
  packageDigest: "a".repeat(64),
  viewId: "main",
};
const call = { action: "services.call", target: operation } as const;
const open = { action: "views.open", target: "main" } as const;
const item = {
  installationId,
  revisionId: target.revisionId,
  version: 2,
  packageDigest: target.packageDigest,
  enabled: true,
  removing: false,
  icon: null,
  source: "directory",
  pluginId: "test",
  packageVersion: "1.0.0",
  name: "视图",
  kind: "hybrid",
  sidebarView: "plain",
  openViews: ["plain"],
  unsupported: [],
  requestedPermissions: [
    { ...call, view: "main" },
    { view: "main", action: "tasks.observe", target: operation },
    { ...open, view: "progress" },
  ],
  sdk: {
    sdkMajor: 1,
    views: ["main"],
    chatPanels: ["main"],
    taskCards: [{ target: operation, view: "progress", openView: "main" }],
  },
};
const data = pluginCatalogSnapshotSchema.parse({
  userId: 101,
  pinsVersion: 1,
  catalogVersion: 2,
  list: [item],
  pinnedIds: [],
});
test("registration and current per-view grants are both required", () => {
  assert.ok(permitted(data, target, call, true));
  assert.ok(!permitted(data, target, call, false));
  assert.ok(
    !permitted(
      data,
      target,
      { action: "tasks.readResult", target: operation },
      true,
    ),
  );
  for (const patch of [
    { userId: 102 },
    { installationId: crypto.randomUUID() },
    { version: 1 },
    { revisionId: crypto.randomUUID() },
    { packageDigest: "b".repeat(64) },
    { viewId: "plain" },
  ]) {
    const wrong = { ...target, ...patch };
    assert.ok(!validPage(data, wrong, true));
    assert.ok(!permitted(data, wrong, call, true));
  }
  for (const patch of [{ enabled: false }, { removing: true }]) {
    const changed = { ...data, list: [{ ...data.list[0], ...patch }] };
    assert.ok(!validPage(changed, target, true));
    assert.ok(!permitted(changed, target, call, true));
  }
});
test("declarative card can only open its panel and static pages have no bridge", () => {
  const card = { ...target, viewId: "progress" };
  assert.ok(permitted(data, card, open, true));
  assert.ok(!permitted(data, card, call, true));
  assert.ok(!permitted(data, card, { ...open, target: "plain" }, true));
  assert.ok(!validPage(data, card, true));
  assert.ok(validPage(data, { ...target, viewId: "plain" }, false));
  assert.ok(!validPage(data, target, false));
  assert.ok(!validPage(null, target, true));
});
test("approval strips request, task, instance, anchor and prompt identifiers", () => {
  const taskId = "task";
  assert.deepEqual(
    taskPrompt(
      {
        kind: "call",
        target,
        instanceId: "instance",
        call: { target: operation, requestId: "private", input: { count: 4 } },
      },
      [],
    ),
    { kind: "call", installationId, operation, count: 4, viewId: "main" },
  );
  assert.deepEqual(
    taskPrompt(
      {
        kind: "launch",
        target,
        intent: {
          kind: "chat",
          target,
          anchor: { conversationId: "private", messageId: "private" },
        },
      },
      [],
    ),
    { kind: "launch", installationId, viewId: "main" },
  );
  const command = {
    kind: "decide",
    allow: true,
    taskId,
    promptId: "prompt",
  } as const;
  assert.equal(taskPrompt(command, []), undefined);
  assert.deepEqual(
    taskPrompt(command, [
      {
        taskId,
        operation,
        installationId,
        state: "waiting_user",
        seq: 3,
        canOpen: true,
        canRead: false,
        canCancel: false,
      },
    ]),
    { kind: "decide", allow: true, installationId, operation },
  );
});

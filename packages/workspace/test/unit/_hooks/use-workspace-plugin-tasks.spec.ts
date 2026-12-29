import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  pluginCatalogSnapshotSchema,
  type PluginResources,
} from "@best/contracts";
import type {
  PluginHost,
  WorkspaceTaskOpen,
  WorkspaceTasks,
} from "../../../src/_lib/plugin-host";
import {
  createPluginView,
  type ActivePlugin,
} from "../../../src/_hooks/use-workspace-plugin-view";
import {
  chatEntries,
  createTaskApproval,
  type TaskApproval,
} from "../../../src/_hooks/use-workspace-plugin-tasks";

const installationId = crypto.randomUUID();
const ref = { installationId, expectedVersion: 1 };
const anchor = {
  conversationId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
};
const data = pluginCatalogSnapshotSchema.parse({
  userId: 101,
  catalogVersion: 1,
  pinsVersion: 1,
  pinnedIds: [],
  list: [
    {
      name: "平方",
      installationId,
      enabled: true,
      version: 1,
      revisionId: crypto.randomUUID(),
      packageDigest: "a".repeat(64),
      icon: null,
      source: "directory",
      pluginId: "square",
      kind: "hybrid",
      packageVersion: "1.0.0",
      removing: false,
      unsupported: [],
      openViews: ["main"],
      sidebarView: "main",
      sdk: {
        sdkMajor: 1,
        views: ["main", "panel"],
        chatPanels: ["panel"],
        taskCards: [
          { target: "math.squares", view: "progress", openView: "panel" },
        ],
      },
      requestedPermissions: [
        ...["main", "panel"].flatMap((view) =>
          ["services.call", "tasks.observe"].map((action) => ({
            view,
            action,
            target: "math.squares",
          })),
        ),
        { view: "progress", action: "views.open", target: "panel" },
      ],
    },
  ],
});
const [entry] = chatEntries(data);

function setup(t: TestContext) {
  const login = new AbortController();
  for (const [target, key, value] of [
    [globalThis, "document", { hidden: false, hasFocus: () => true }],
    [navigator, "onLine", true],
  ] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    t.after(() => {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    });
  }
  t.after(() => login.abort());
  const viewport = {
    replaceChildren() {},
    dataset: {},
  } as unknown as HTMLElement;
  const opens: WorkspaceTaskOpen[] = [];
  let conflicts = 0,
    closed = 0,
    focused = 0,
    reads = 0;
  let active: ActivePlugin | undefined;
  const tasks: WorkspaceTasks = {
    hostedTargets: ["math.squares"],
    list: () =>
      ["one", "two", "blocked"].map((taskId) => ({
        taskId,
        operation: "math.squares",
        seq: 2,
        state: "running",
        installationId,
        canOpen: taskId !== "blocked",
        canRead: false,
        canCancel: false,
      })),
    open(value) {
      opens.push(value);
      return {
        focus() {
          focused++;
        },
        close() {
          closed++;
        },
      };
    },
    watch: () => () => {},
    cards: async () => [],
    command: async () => assert.fail(),
    readResult: async () => assert.fail(),
    verified: async () => {},
    suspend() {
      assert.fail();
    },
    revoke() {
      assert.fail();
    },
    beginUpgrade: async () => assert.fail(),
  };
  const host: PluginHost = {
    open: () => assert.fail(),
    openExternal: async () => assert.fail(),
    openPackage: () => assert.fail("SDK cannot downgrade to static"),
  };
  const item = data.list[0];
  assert.ok("revisionId" in item);
  const target = {
    userId: 101,
    installationId,
    version: 1,
    revisionId: item.revisionId,
    packageDigest: item.packageDigest,
    viewId: "main",
  };
  const api = {
    resolvePlugin: async () => assert.fail(),
    async readPluginResources(): Promise<PluginResources> {
      reads++;
      return { ...target, files: [] };
    },
  };
  const events = {
    tasks: tasks as WorkspaceTasks | undefined,
    current: () => data,
    canOpen: () => true,
    refresh() {},
    verifiedAt: Date.now,
    onReturn() {
      assert.fail();
    },
    conflict() {
      conflicts++;
    },
    publish(next?: ActivePlugin) {
      active = next;
    },
  };
  const view = createPluginView(api, host, 101, login.signal, events);
  return {
    view,
    login,
    viewport,
    events,
    opens,
    api,
    target,
    stats: () => ({
      closed,
      focused,
      reads,
      conflicts,
      status: active?.status,
    }),
  };
}

test("SDK sidebar never inherits an anchor or silently falls back to static execution", async (t) => {
  const { events, view, viewport, opens, stats } = setup(t);
  view.open(ref, viewport, "panel");
  assert.equal(stats().conflicts, 1);
  view.open(ref, viewport);
  assert.equal(opens.length, 0);
  await view.mount(viewport);
  assert.equal(opens[0].intent.kind, "sidebar");
  assert.equal("anchor" in opens[0].intent, false);
  assert.equal(stats().reads, 0);
  view.close();
  events.tasks = undefined;
  view.open(ref, viewport);
  await view.mount(viewport);
  assert.equal(stats().status, "unsupported");
  assert.equal(opens.length, 1);
});

test("chat, matching card and list use distinct bindings and preserve exact task identity", async (t) => {
  const { view, viewport, opens, stats, login } = setup(t);
  assert.equal(
    view.openPanel(viewport, { entry: { ...entry, viewId: "main" }, anchor }),
    false,
  );
  assert.equal(
    view.openPanel(viewport, {
      entry,
      anchor: { ...anchor, ...{ content: "private" } },
    }),
    true,
  );
  await view.mount(viewport);
  assert.equal(opens[0].intent.kind, "chat");
  assert.deepEqual(opens[0].intent.anchor, anchor);
  for (const taskId of ["blocked", "absent"])
    assert.equal(view.openPanel(viewport, { taskId }), false);
  for (const source of [
    { taskId: "one", anchor },
    { taskId: "one" },
    { taskId: "two" },
  ]) {
    assert.ok(view.openPanel(viewport, source));
    await view.mount(viewport);
    assert.ok(view.openPanel(viewport, source));
    await view.mount(viewport);
  }
  assert.deepEqual(
    opens.slice(1).map((i) => i.intent),
    [
      { kind: "card", taskId: "one", anchor },
      { kind: "list", taskId: "one" },
      { kind: "list", taskId: "two" },
    ],
  );
  assert.equal(stats().closed, 3);
  assert.equal(stats().focused, 3);
  opens[0].onStatus("denied");
  opens[0].onReturn();
  assert.equal(stats().status, "loading");
  view.retry();
  assert.equal(opens[3].signal.aborted, false);
  view.close();
  assert.equal(opens[3].signal.aborted, true);
  assert.equal(login.signal.aborted, false);
  login.abort();
  assert.equal(view.openPanel(viewport, { entry, anchor }), false);
  assert.equal(opens.length, 4);
});

test("resource projection checks owner, install, revision, digest and reachability before and after reading", async (t) => {
  const { view, viewport, opens, target, stats, api } = setup(t);
  view.open(ref, viewport);
  await view.mount(viewport);
  const read = opens[0].readResources;
  const signal = new AbortController().signal;
  for (const patch of [
    { userId: 102 },
    { installationId: crypto.randomUUID() },
    { packageDigest: "b".repeat(64) },
    { version: 2 },
    { revisionId: crypto.randomUUID() },
    { viewId: "progress" },
  ]) {
    await assert.rejects(read({ ...target, ...patch }, signal));
  }
  assert.equal(stats().reads, 0);
  assert.equal((await read(target, signal)).userId, 101);
  api.readPluginResources = async () => ({ ...target, files: [], userId: 102 });
  await assert.rejects(read(target, signal));
  const pending = read(target, signal);
  view.verified(
    { ...data, list: data.list.map((item) => ({ ...item, enabled: false })) },
    Date.now(),
  );
  await assert.rejects(pending);
  assert.equal(opens[0].signal.aborted, true);
  assert.equal(stats().status, "expired");
});

test("a pending approval cannot block stop, survive revoke or be granted by a synthetic object", async (t) => {
  const { login } = setup(t);
  let latest: TaskApproval | undefined;
  const approval = createTaskApproval(
    login.signal,
    () => data,
    (next) => {
      latest = next;
    },
  );
  const request = {
    installationId,
    kind: "call" as const,
    operation: "math.squares" as const,
    count: 3,
  };
  const signal = new AbortController();
  const first = approval.approve(request, signal.signal);
  const stale = latest!;
  assert.equal(await approval.approve(request, signal.signal), false);
  const stop = approval.approve(
    { installationId, kind: "stop" },
    signal.signal,
  );
  assert.equal(await first, false);
  stale.respond(true, {} as MouseEvent);
  assert.equal(latest?.prompt.kind, "stop");
  approval.cancel(installationId);
  assert.equal(await stop, false);
  const fake = approval.approve(request, signal.signal);
  latest!.respond(true, { isTrusted: true } as MouseEvent);
  assert.equal(await fake, false);
  const cancelled = approval.approve(request, signal.signal);
  signal.abort();
  assert.equal(await cancelled, false);
  const old = approval.approve(request, new AbortController().signal);
  login.abort();
  assert.equal(await old, false);
  assert.equal(latest, undefined);
});

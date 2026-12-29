import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApiError } from "@best/api-client";
import type {
  PluginCatalogSnapshot,
  PluginResources,
  StaticPluginInstallation,
  PluginList,
  PluginTarget,
} from "@best/contracts";
import type { PackageOpen, PluginHost } from "../../../src/_lib/plugin-host";
import type { PluginApi } from "../../../src/_lib/plugin-api";
import {
  createPluginView,
  type ActivePlugin,
} from "../../../src/_hooks/use-workspace-plugin-view";

const id = crypto.randomUUID();
const ref = { installationId: id, expectedVersion: 2 };
const target: PluginTarget = {
  userId: 101,
  installationId: id,
  version: 2,
  binding: {
    origin: "https://calendar.example.org",
    path: "/month",
    url: "https://calendar.example.org/month",
  },
};
const data: PluginList = {
  userId: 101,
  catalogVersion: 4,
  pinsVersion: 2,
  pinnedIds: [id],
  list: [
    {
      installationId: id,
      version: 2,
      binding: target.binding,
      icon: null,
      name: "日历",
      enabled: true,
    },
  ],
};
function setup(
  t: TestContext,
  current: () => PluginCatalogSnapshot = () => data,
) {
  const login = new AbortController();
  const old = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { hidden: false },
  });
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  t.after(() => {
    login.abort();
    if (old) Object.defineProperty(globalThis, "document", old);
    else Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(navigator, "onLine");
  });
  const container = {
    replaceChildren() {},
    dataset: {},
  } as unknown as HTMLElement;
  let active: ActivePlugin | undefined;
  let focus = 0,
    close = 0,
    external = 0,
    resolve = 0,
    returns = 0;
  const opens: Parameters<PluginHost["open"]>[0][] = [];
  const host: PluginHost = {
    open(options) {
      opens.push(options);
      options.onStatus("displayed");
      return {
        focus() {
          focus++;
        },
        close() {
          close++;
        },
      };
    },
    async openExternal() {
      external++;
      return true;
    },
  };
  const api: Pick<PluginApi, "resolvePlugin" | "readPluginResources"> = {
    readPluginResources: async () => assert.fail("unexpected resource request"),
    resolvePlugin: async () => {
      resolve++;
      return target;
    },
  };
  const view = createPluginView(api, host, 101, login.signal, {
    publish: (value) => {
      active = value;
    },
    onReturn: () => {
      returns++;
    },
    current,
    verifiedAt: Date.now,
    canOpen: () => true,
    refresh() {},
    conflict() {},
  });
  return {
    view,
    host,
    api,
    login,
    container,
    opens,
    open() {
      view.open(ref, container);
      return view.mount(container);
    },
    result: () => ({
      focus,
      close,
      external,
      resolve,
      returns,
      status: active?.status,
    }),
  };
}

test("same entry focuses, pin-only refresh keeps the page, install change closes it", async (t) => {
  const app = setup(t);
  await app.open();
  await app.open();
  app.view.verified({ ...data, pinsVersion: 3, pinnedIds: [] }, Date.now());
  assert.deepEqual(app.result(), {
    focus: 1,
    close: 0,
    external: 0,
    resolve: 1,
    returns: 0,
    status: "displayed",
  });
  app.view.verified(
    { ...data, list: [{ ...data.list[0], version: 3 }] },
    Date.now(),
  );
  assert.equal(app.opens[0].signal.aborted, true);
  app.opens[0].onStatus("displayed");
  app.opens[0].onReturn();
  assert.equal(app.result().status, "expired");
  assert.equal(app.result().returns, 0);
  assert.equal(app.result().close, 1);
});

test("external handoff re-resolves, failures never fall back", async (t) => {
  const app = setup(t);
  await app.open();
  app.opens[0].onStatus("unsupported");
  await app.view.external();
  assert.equal(app.result().resolve, 2);
  assert.equal(app.result().external, 1);
  app.opens[0].onStatus("failed");
  await app.view.external();
  assert.equal(app.result().external, 1);
  assert.equal(app.result().resolve, 2);
});

test("owner, installation, version and every binding component must match", async (t) => {
  const app = setup(t);
  for (const patch of [
    { userId: 102 },
    { installationId: crypto.randomUUID() },
    { version: 3 },
    ...["origin", "url", "path"].map((field) => ({
      binding: { ...target.binding, [field]: "elsewhere" },
    })),
  ]) {
    app.api.resolvePlugin = async () => ({ ...target, ...patch });
    await app.open();
    assert.equal(app.result().status, "blocked");
    await app.view.external();
  }
  assert.equal(app.opens.length, 0);
  assert.equal(app.result().external, 0);
});

test("login abort cancels a pending handoff, even if resolve ignores abort", async (t) => {
  const app = setup(t);
  await app.open();
  let reply!: (value: PluginTarget) => void;
  app.api.resolvePlugin = () =>
    new Promise((resolve) => {
      reply = resolve;
    });
  const handoff = app.view.external();
  app.login.abort();
  reply(target);
  await handoff;
  assert.equal(app.result().external, 0);
  assert.equal(app.result().close, 1);
  assert.equal(app.opens[0].signal.aborted, true);
});

test("closing during a slow resolve cannot attach a stale host", async (t) => {
  const app = setup(t);
  const opening = app.open();
  app.view.close();
  await opening;
  assert.equal(app.opens.length, 0);
});

test("an expired lease cannot be revived by a late focus or an old response", async (t) => {
  const app = setup(t);
  await app.open();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 15001);
  app.view.verified(data, now);
  app.view.focus();
  assert.equal(app.result().focus, 0);
  assert.equal(app.result().status, "expired");
  assert.equal(app.result().close, 1);
});

test("external handoff rejects a changed target even after a valid first open", async (t) => {
  const app = setup(t);
  await app.open();
  app.api.resolvePlugin = async () => ({
    ...target,
    binding: { ...target.binding, path: "/week" },
  });
  await app.view.external();
  assert.equal(app.result().status, "blocked");
  assert.equal(app.result().external, 0);
  assert.equal(app.result().close, 1);
});

test("a covered viewport never hands off a URL and stale return callbacks are ignored", async (t) => {
  const app = setup(t);
  await app.open();
  app.container.dataset.obscured = "true";
  await app.view.external();
  assert.equal(app.result().external, 0);
  app.view.close();
  await app.open();
  app.opens[0].onReturn();
  assert.equal(app.result().returns, 0);
  app.opens[1].onReturn();
  assert.equal(app.result().returns, 1);
});

const legacy: StaticPluginInstallation = {
  installationId: id,
  name: "两页",
  version: 2,
  enabled: true,
  icon: null,
  source: "directory",
  revisionId: crypto.randomUUID(),
  packageDigest: "2".repeat(64),
  pluginId: "pages",
  packageVersion: "1.0.0",
  kind: "legacy",
  sidebarView: null,
  openViews: ["first", "second"],
  requestedPermissions: [],
  unsupported: [],
  removing: false,
};
const snapshot: PluginCatalogSnapshot = {
  ...data,
  list: [legacy],
  pinnedIds: [],
};
function resources(viewId = "first"): PluginResources {
  return {
    userId: 101,
    installationId: id,
    version: 2,
    revisionId: legacy.revisionId,
    packageDigest: legacy.packageDigest,
    viewId,
    files: [],
  };
}
function packageApp(t: TestContext) {
  let current = snapshot;
  const app = setup(t, () => current);
  const mounts: PackageOpen[] = [];
  let reads = 0,
    closed = 0,
    focused = 0;
  app.api.readPluginResources = async (installationId, body) => {
    reads++;
    assert.equal(installationId, id);
    assert.deepEqual(body, {
      expectedVersion: 2,
      revisionId: legacy.revisionId,
      viewId: body.viewId,
    });
    return resources(body.viewId);
  };
  app.host.openPackage = (options) => {
    mounts.push(options);
    options.onStatus("displayed");
    return {
      focus() {
        focused++;
      },
      close() {
        closed++;
      },
    };
  };
  return {
    ...app,
    mounts,
    counts: () => ({ reads, closed, focused }),
    select(viewId?: string) {
      app.view.open(ref, app.container, viewId);
      return app.view.mount(app.container);
    },
    update(next: PluginCatalogSnapshot) {
      current = next;
      app.view.verified(next, Date.now());
    },
  };
}

test("legacy pages require explicit view IDs and a mounted viewport, focus only a matching page and never hand off", async (t) => {
  const app = packageApp(t);
  await app.select();
  await app.select("unknown");
  app.view.open(ref, app.container, "first");
  assert.equal(app.counts().reads, 0);
  await app.view.mount(app.container);
  await app.select("first");
  await app.view.external();
  assert.deepEqual(app.counts(), { reads: 1, closed: 0, focused: 1 });
  await app.select("second");
  assert.equal(app.mounts[0].signal.aborted, true);
  app.mounts[0].onStatus("failed");
  app.mounts[0].onReturn();
  assert.equal(app.mounts[1].target.viewId, "second");
  assert.equal("files" in app.mounts[1].target, false);
  assert.equal(app.result().status, "displayed");
  app.view.retry();
  await app.view.mount(app.container);
  assert.equal(app.mounts[2].target.viewId, "second");
  assert.deepEqual(app.counts(), { reads: 3, closed: 2, focused: 1 });
  assert.equal(
    app.result().resolve + app.result().external + app.result().returns,
    0,
  );
});

test("resource delivery must match all six fields; missing host and timeout have no fallback", async (t) => {
  const app = packageApp(t);
  for (const patch of [
    { userId: 102 },
    { installationId: crypto.randomUUID() },
    { version: 3 },
    { revisionId: crypto.randomUUID() },
    { packageDigest: "c".repeat(64) },
    { viewId: "second" },
  ]) {
    app.api.readPluginResources = async () => ({ ...resources(), ...patch });
    await app.select("first");
    assert.equal(app.result().status, "blocked");
  }
  app.api.readPluginResources = async () => {
    throw new ApiError("timeout", "private");
  };
  await app.select("first");
  assert.equal(app.result().status, "timeout");
  delete app.host.openPackage;
  await app.select("second");
  assert.equal(app.result().status, "unsupported");
  await app.view.external();
  assert.equal(
    app.result().external + app.result().resolve + app.mounts.length,
    0,
  );
});

test("revocation, changed digest, removal, owner or entry invalidate a running package without auto-reopening", async (t) => {
  for (const next of [
    { ...snapshot, userId: 102 },
    { ...snapshot, list: [] },
    ...[
      { enabled: false },
      { removing: true, enabled: false },
      { version: 3 },
      { revisionId: crypto.randomUUID() },
      { packageDigest: "f".repeat(64) },
      { openViews: ["second"] },
    ].map((patch) => ({ ...snapshot, list: [{ ...legacy, ...patch }] })),
  ]) {
    const app = packageApp(t);
    await app.select("first");
    app.update({ ...snapshot, pinsVersion: 3 });
    assert.equal(app.counts().closed, 0);
    app.update(next);
    app.update(snapshot);
    app.mounts[0].onStatus("displayed");
    assert.equal(app.mounts[0].signal.aborted, true);
    assert.equal(app.result().status, "expired");
    assert.equal(app.counts().closed, 1);
    assert.equal(app.counts().reads, 1);
  }
});

test("late package data is discarded after return, account change, newer catalog, or local disable", async (t) => {
  for (const reason of ["close", "logout", "remote", "disable"]) {
    const app = packageApp(t);
    let request!: AbortSignal;
    let deliver!: (value: PluginResources) => void;
    app.api.readPluginResources = (_, __, signal) =>
      new Promise((resolve) => {
        request = signal;
        deliver = resolve;
      });
    const pending = app.select("first");
    if (reason === "close") app.view.close();
    else if (reason === "logout") app.login.abort();
    else if (reason === "remote") app.update({ ...snapshot, list: [] });
    else app.view.revoke(id);
    assert.equal(request.aborted, true);
    deliver(resources());
    await pending;
    assert.equal(app.mounts.length, 0);
  }
});

test("static initialization errors close the host and status callbacks never extend a lease", async (t) => {
  const app = packageApp(t);
  for (const status of [
    "unsupported",
    "denied",
    "timeout",
    "blocked",
    "failed",
    "expired",
  ] as const) {
    await app.select("first");
    const mount = app.mounts.at(-1)!;
    mount.onStatus(status);
    mount.onStatus("displayed");
    assert.equal(app.result().status, status);
    assert.equal(mount.signal.aborted, true);
  }
  await app.select("first");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 15001);
  app.mounts.at(-1)!.onStatus("displayed");
  assert.equal(app.result().status, "expired");
  assert.equal(app.counts().closed, 7);
});

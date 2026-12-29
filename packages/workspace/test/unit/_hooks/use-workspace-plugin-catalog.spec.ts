import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "@best/api-client";
import {
  legacyPluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import type {
  PluginList,
  PluginCatalogSnapshot,
  StaticPluginInstallation,
  PluginReceipt,
  ReplacePluginPins,
} from "@best/contracts";
import type { PluginApi } from "../../../src/_lib/plugin-api";
import {
  createPluginCatalog,
  movePin,
  pluginRef,
  visiblePins,
} from "../../../src/_hooks/use-workspace-plugin-catalog";

const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
const data: PluginList = {
  userId: 101,
  catalogVersion: 8,
  pinsVersion: 4,
  pinnedIds: ids.slice(0, 3),
  list: ids.map((installationId, index) => ({
    installationId,
    enabled: index !== 1,
    version: index + 1,
    name: "日历",
    icon: null,
    binding: {
      url: "https://calendar.example.org/" + index,
      origin: "https://calendar.example.org",
      path: "/" + index,
    },
  })),
};
const ref = pluginRef(data.list[0]);
const receipt = (
  operationId: string,
  installationId: string | null = ids[0],
): PluginReceipt => ({
  userId: 101,
  installationId,
  operationId,
  catalogVersion: 8,
});

async function setup(overrides: Partial<PluginApi>) {
  const login = new AbortController();
  let error: string | null = null;
  let invalidations = 0;
  let notifications = 0;
  const revoked: string[] = [];
  const verified: number[] = [];
  const catalog = createPluginCatalog(
    {
      listPluginCatalog: async () => data,
      listPluginCatalogV2: async () => ({ ...data, protocolVersion: 2 }),
      ...overrides,
    } as PluginApi,
    101,
    login.signal,
    {
      publish: (state) => {
        error = state.error;
      },
      verified(snapshot) {
        verified.push(snapshot.catalogVersion);
        assert.equal("protocolVersion" in snapshot, false);
      },
      revoke(id) {
        revoked.push(id);
      },
      invalidateManagement() {},
      invalidate() {
        invalidations++;
      },
      notify() {
        notifications++;
      },
    },
  );
  await catalog.refresh();
  return {
    ...catalog,
    ...catalog.actions,
    verified,
    heartbeat: () => catalog.refresh(false),
    login,
    revoked,
    result: () => ({ error, invalidations, notifications }),
  };
}

test("moves only visible pins, posts all versions and keeps disabled slots", async () => {
  const bodies: ReplacePluginPins[] = [];
  const catalog = await setup({
    replacePluginCatalogPins: async (body) => {
      bodies.push(body);
      return receipt(body.operationId, null);
    },
  });
  assert.deepEqual(
    visiblePins(data).map((item) => item.installationId),
    [ids[0], ids[2]],
  );
  const order = movePin(data, ids[0], ids[2])!;
  assert.deepEqual(order, [ids[2], ids[1], ids[0]]);
  assert.equal(await catalog.reorder(order, 4), true);
  assert.equal(bodies[0].expectedPinsVersion, 4);
  assert.deepEqual(
    bodies[0].pins.map((pin) => pin.expectedVersion),
    [3, 2, 1],
  );
  assert.equal(await catalog.setPinned(pluginRef(data.list[3]), true, 4), true);
  assert.deepEqual(
    bodies[1].pins.map((pin) => pin.installationId),
    ids,
  );
  assert.equal(
    await catalog.setPinned(pluginRef(data.list[1]), false, 4),
    true,
  );
  assert.deepEqual(
    bodies[2].pins.map((pin) => pin.installationId),
    [ids[0], ids[2]],
  );
  assert.equal(new Set(bodies.map((body) => body.operationId)).size, 3);
  assert.equal(await catalog.reorder(order, 3), false);
  assert.equal(await catalog.reorder([ids[1], ids[2], ids[0]], 4), false);
  assert.equal(await catalog.reorder([ids[0], ids[1], ids[0]], 4), false);
  assert.equal(
    await catalog.setPinned({ ...ref, expectedVersion: 2 }, false, 4),
    false,
  );
  assert.equal(bodies.length, 3);
});

test("unknown writes query the same operation once, reject double clicks and never replay", async () => {
  const calls: string[] = [];
  const catalog = await setup({
    removePlugin: async (_, body) => {
      calls.push(body.operationId);
      throw Error("sensitive");
    },
    getPluginOperation: async (id) => {
      calls.push(id);
      return receipt(id);
    },
  });
  const first = catalog.remove(ref);
  assert.equal(await catalog.remove(ref), false);
  assert.equal(await first, true);
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.deepEqual(catalog.result(), {
    notifications: 1,
    error: null,
    invalidations: 0,
  });
});

test("a missing, foreign or unrelated receipt cannot confirm a write", async () => {
  for (const patch of [
    { userId: 202 },
    { installationId: ids[1] },
    { operationId: ids[2] },
    null,
  ]) {
    const catalog = await setup({
      setPluginEnabled: async () => {
        throw Error("secret");
      },
      getPluginOperation: async (id) => {
        if (!patch) throw Error("secret");
        return { ...receipt(id), ...patch };
      },
    });
    assert.equal(await catalog.setEnabled(ref, false), false);
    assert.match(catalog.result().error!, /无法确认/);
    assert.doesNotMatch(catalog.result().error!, /secret/);
    assert.equal(catalog.result().notifications, 0);
  }
});

test("explicit conflict refreshes without resubmitting or querying a receipt", async () => {
  let calls = 0,
    reads = 0;
  const catalog = await setup({
    listPluginCatalog: async () => {
      reads++;
      return data;
    },
    removePlugin: async () => {
      calls++;
      throw new ApiError("http", "secret", new Response("", { status: 409 }));
    },
    getPluginOperation: async (id) => {
      calls++;
      return receipt(id);
    },
  });
  assert.equal(await catalog.remove(ref), false);
  assert.equal(calls, 1);
  assert.equal(reads, 2);
  assert.match(catalog.result().error!, /其他地方/);
});

test("successful receipt raises the read floor even when refresh is stale", async () => {
  const catalog = await setup({
    removePlugin: async (_, body) => ({
      ...receipt(body.operationId),
      catalogVersion: 9,
    }),
  });
  assert.equal(await catalog.remove(ref), true);
  assert.equal(catalog.result().invalidations, 1);
  assert.match(catalog.result().error!, /刷新/);
  assert.equal(await catalog.remove(ref), false);
});

test("late reads and responses from a previous login never replace current state", async () => {
  let read = 0;
  let reply!: (value: PluginList) => void;
  const catalog = await setup({
    listPluginCatalog: async () =>
      ++read === 2
        ? new Promise((resolve) => {
            reply = resolve;
          })
        : { ...data, catalogVersion: 8 + read },
  });
  const slow = catalog.refresh();
  await catalog.refresh();
  reply({ ...data, catalogVersion: 12 });
  await slow;
  assert.equal(catalog.current()?.catalogVersion, 11);
  catalog.login.abort();
  assert.equal(catalog.current(), null);
  await catalog.refresh();
  assert.equal(read, 3);
  assert.equal(await catalog.remove(ref), false);
});

test("foreign list clears the snapshot and invalidates the host", async () => {
  let next = data;
  const catalog = await setup({ listPluginCatalog: async () => next });
  next = { ...data, userId: 202 };
  await catalog.refresh();
  assert.equal(catalog.current(), null);
  assert.equal(catalog.result().invalidations, 1);
});

test("creation keeps a confirmed commit when refresh fails and does not leak server details", async () => {
  let calls = 0;
  const catalog = await setup({
    createPlugin: async (body) => receipt(body.operationId),
    listPluginCatalog: async () => {
      if (++calls > 1) throw Error("secret");
      return data;
    },
  });
  assert.equal(
    await catalog.create({
      name: "日历",
      url: "https://calendar.example.org/month",
    }),
    true,
  );
  assert.match(catalog.result().error!, /刷新/);
  assert.doesNotMatch(catalog.result().error!, /secret/);
  assert.equal(catalog.result().invalidations, 1);
});

test("a form from an older revision cannot replace or remove a changed install", async () => {
  let calls = 0;
  const catalog = await setup({
    replacePlugin: async (_, body) => {
      calls++;
      return receipt(body.operationId);
    },
    removePlugin: async (_, body) => {
      calls++;
      return receipt(body.operationId);
    },
  });
  const stale = { ...ref, expectedVersion: 7 };
  assert.equal(
    await catalog.replace(stale, {
      name: "更新",
      url: "https://calendar.example.org/week",
    }),
    false,
  );
  assert.equal(await catalog.remove(stale), false);
  assert.equal(calls, 0);
});

const pack: StaticPluginInstallation = {
  installationId: ids[2],
  name: "日历",
  version: 3,
  enabled: true,
  icon: null,
  source: "directory",
  kind: "app",
  pluginId: "calendar",
  packageVersion: "1.0.0",
  packageDigest: "e".repeat(64),
  revisionId: crypto.randomUUID(),
  sidebarView: "main",
  openViews: ["main"],
  requestedPermissions: [],
  unsupported: [],
  removing: false,
};

test("mixed pin writes preserve hidden slots and never add a legacy entry", async () => {
  const legacy: StaticPluginInstallation = {
    ...pack,
    installationId: ids[3],
    pluginId: "legacy",
    kind: "legacy",
    sidebarView: null,
  };
  const mixed: PluginCatalogSnapshot = {
    ...data,
    list: [...data.list.slice(0, 2), pack, legacy],
  };
  const sent: ReplacePluginPins[] = [];
  const catalog = await setup({
    listPluginCatalog: async () => mixed,
    replacePluginCatalogPins: async (body) => {
      sent.push(body);
      return receipt(body.operationId, null);
    },
  });
  const order = movePin(mixed, ids[2], ids[0])!;
  assert.deepEqual(order, [ids[2], ids[1], ids[0]]);
  assert.equal(await catalog.reorder(order, 4), true);
  assert.deepEqual(
    sent[0].pins.map((pin) => pin.expectedVersion),
    [3, 2, 1],
  );
  assert.equal(await catalog.setPinned(pluginRef(legacy), true, 4), false);
  assert.equal(await catalog.setPinned(pluginRef(pack), false, 4), true);
  assert.deepEqual(
    sent[1].pins.map((pin) => pin.installationId),
    ids.slice(0, 2),
  );
  assert.equal(sent.length, 2);
  assert.deepEqual(catalog.revoked, []);
});

test("static disable and remove revoke before sending, reject URL edits and allow only cleanup while removing", async () => {
  let mixed: PluginCatalogSnapshot = {
    ...data,
    list: [pack],
    pinnedIds: [pack.installationId],
  };
  let calls = 0;
  const catalog = await setup({
    listPluginCatalog: async () => mixed,
    async setPluginEnabled(id, body) {
      calls++;
      assert.equal(body.enabled, false);
      assert.equal(catalog.canOpen(id), false);
      assert.deepEqual(catalog.revoked, [id]);
      return receipt(body.operationId, id);
    },
    async removePlugin(id, body) {
      calls++;
      assert.equal(catalog.canOpen(id), false);
      assert.deepEqual(catalog.revoked, [id, id]);
      return receipt(body.operationId, id);
    },
  });
  assert.equal(
    await catalog.replace(pluginRef(pack), {
      name: "测试",
      url: "https://example.org/",
    }),
    false,
  );
  assert.equal(await catalog.setEnabled(pluginRef(pack), false), true);
  const removing = { ...pack, enabled: false, removing: true, version: 4 };
  mixed = { ...mixed, catalogVersion: 9, pinnedIds: [], list: [removing] };
  await catalog.refresh();
  assert.equal(await catalog.setEnabled(pluginRef(removing), true), false);
  assert.equal(await catalog.remove(pluginRef(removing)), true);
  assert.equal(calls, 2);
});

test("an old or inconsistent catalog cannot renew authorization or write", async (t) => {
  let next: PluginCatalogSnapshot = data;
  const catalog = await setup({ listPluginCatalog: async () => next });
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 15001);
  assert.equal(catalog.current(), null);
  assert.equal(await catalog.remove(ref), false);
  next = { ...data, pinnedIds: [] };
  await catalog.refresh();
  assert.equal(catalog.current(), null);
  assert.equal(catalog.result().invalidations, 1);
});

test("V1 heartbeats neither poll management nor reinterpret a registered V2 declaration", async (t) => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const v2: PluginCatalogSnapshotV2 = {
    ...data,
    protocolVersion: 2,
    pinnedIds: [],
    list: [
      {
        ...pack,
        kind: "hybrid",
        readDeclaration: {
          kind: "remote-read",
          version: 1,
          mcp: [{ id: "calendar", label: "本人日历", transport: "remote" }],
          tools: [{ id: "events", binding: "calendar", name: "listEvents" }],
          chatTools: ["events"],
        },
      },
    ],
  };
  let v1Reads = 0,
    v2Reads = 0;
  const delayed = Promise.withResolvers<PluginCatalogSnapshotV2>();
  const started = Promise.withResolvers<void>();
  const app = await setup({
    async listPluginCatalog() {
      v1Reads++;
      return legacyPluginCatalogSnapshot(v2);
    },
    async listPluginCatalogV2() {
      if (++v2Reads === 2) {
        started.resolve();
        return delayed.promise;
      }
      return v2;
    },
  });
  const snapshot = app.management();
  assert.ok(snapshot && "readDeclaration" in snapshot.list[0]);
  assert.ok(Object.isFrozen(snapshot.list[0].readDeclaration?.tools));
  assert.equal("readDeclaration" in app.authorized()!.list[0], false);
  now += 5000;
  await app.heartbeat();
  assert.deepEqual([v1Reads, v2Reads], [2, 1]);
  assert.equal(app.management(), snapshot);
  const read = app.refresh();
  await started.promise;
  const verified = app.verifiedAt();
  now += 5000;
  await app.heartbeat();
  assert.equal(app.verifiedAt(), now);
  now += 2000;
  delayed.resolve(v2);
  await read;
  assert.equal(app.verifiedAt(), verified + 5000);
  assert.equal(app.management(), snapshot);
  assert.deepEqual([v1Reads, v2Reads], [4, 2]);
  now = app.verifiedAt() + 15000;
  assert.equal(app.authorized(), null);
  assert.equal(app.management(), null);
});

test("management ahead raises the shared floor immediately and never verifies the executing host", async () => {
  let version = 8;
  let reported = 8;
  const app = await setup({
    async listPluginCatalog() {
      return { ...data, catalogVersion: version };
    },
    async listPluginCatalogV2() {
      return { ...data, protocolVersion: 2, catalogVersion: reported };
    },
  });
  reported = 10;
  await app.refresh();
  assert.equal(app.authorized(), null);
  assert.equal(app.management(), null);
  assert.deepEqual(app.verified, [8, 8]);
  version = 9;
  await app.heartbeat();
  assert.equal(app.current(), null);
  assert.deepEqual(app.verified, [8, 8]);
  version = 10;
  await app.heartbeat();
  assert.equal(app.current()?.catalogVersion, 10);
  assert.equal(app.management()?.catalogVersion, 10);
  assert.deepEqual(app.verified, [8, 8, 10]);
  reported = 8;
  await app.refresh();
  assert.equal(app.current()?.catalogVersion, 10);
  assert.equal(app.management(), null);
});

test("wrong protocols, signed-out owners and old servers cannot refresh a management snapshot", async () => {
  for (const mode of ["v1", "v2", "foreign", "login", "unsupported", "pins"]) {
    let changed = false,
      reads = 0;
    const app = await setup({
      async listPluginCatalog() {
        return changed && mode === "v1"
          ? { ...data, protocolVersion: 2 }
          : data;
      },
      async listPluginCatalogV2() {
        reads++;
        const next = { ...data, protocolVersion: 2 as const };
        if (!changed) return next;
        if (mode === "v2") return data as PluginCatalogSnapshotV2;
        if (mode === "foreign") return { ...next, userId: 202 };
        if (mode === "pins") return { ...next, pinnedIds: [] };
        throw new ApiError(
          "http",
          "private",
          new Response(null, { status: mode === "login" ? 401 : 404 }),
        );
      },
    });
    assert.ok(app.management());
    changed = true;
    await app.refresh();
    assert.equal(app.management(), null, mode);
    assert.equal(
      !!app.current(),
      ["v2", "unsupported", "pins"].includes(mode),
      mode,
    );
    assert.doesNotMatch(app.result().error!, /private/);
    if (mode === "unsupported") {
      await app.heartbeat();
      await app.heartbeat();
      assert.equal(reads, 2);
    }
  }
});

test("a delayed management result cannot survive a higher version, another refresh or logout", async () => {
  for (const mode of ["change", "supersede", "logout", "suspend"]) {
    const started = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<PluginCatalogSnapshotV2>();
    let version = 8,
      reads = 0;
    const app = await setup({
      async listPluginCatalog() {
        return { ...data, catalogVersion: version };
      },
      async listPluginCatalogV2() {
        if (++reads === 2) {
          started.resolve();
          return delayed.promise;
        }
        return { ...data, protocolVersion: 2, catalogVersion: version };
      },
    });
    const slow = app.refresh();
    await started.promise;
    if (mode === "change") {
      version++;
      await app.heartbeat();
    }
    if (mode === "supersede") await app.refresh();
    if (mode === "logout") app.login.abort();
    if (mode === "suspend") app.fail();
    delayed.resolve({ ...data, catalogVersion: 99, protocolVersion: 2 });
    await slow;
    const expected =
      mode === "change" || mode === "supersede" ? version : undefined;
    assert.equal(app.management()?.catalogVersion, expected);
    assert.equal(app.current()?.catalogVersion, expected);
  }
});

test("the same catalog version cannot lose a declaration even when the V1 projection is identical", async () => {
  const plain: PluginCatalogSnapshot = {
    ...data,
    pinnedIds: [],
    list: [{ ...pack, kind: "hybrid", unsupported: ["chat", "tools", "mcp"] }],
  };
  let next: PluginCatalogSnapshotV2 = {
    ...plain,
    protocolVersion: 2,
    list: [
      {
        ...pack,
        kind: "hybrid",
        readDeclaration: {
          kind: "remote-read",
          version: 1,
          mcp: [{ id: "calendar", label: "本人日历", transport: "remote" }],
          tools: [{ id: "events", binding: "calendar", name: "listEvents" }],
          chatTools: ["events"],
        },
      },
    ],
  };
  const app = await setup({
    listPluginCatalog: async () => plain,
    listPluginCatalogV2: async () => next,
  });
  assert.ok(app.management());
  next = { ...plain, protocolVersion: 2 };
  await app.refresh();
  assert.equal(app.management(), null);
  await app.refresh();
  assert.equal(app.management(), null);
  assert.ok(app.current());
});

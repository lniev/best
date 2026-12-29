import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createSquaresAdapter } from "../../../src/plugin-tasks";
import {
  binding,
  call,
  fixture,
  target,
  waitFor,
} from "../plugin-tasks/fixture";
import { ApiError } from "@best/api-client";
import {
  inspectPluginPackageWrite,
  legacyPluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
  type PluginReceipt,
  type PluginCatalogSnapshot,
  type StaticPluginInstallation,
  type InstallPluginPackage,
  type UpgradePluginPackage,
} from "@best/contracts";
import type { PluginManagement } from "../../../src/_components/plugins/plugin-management";
import { createPluginImporter } from "../../../src/_lib/plugin-import";
import type { PluginApi } from "../../../src/_lib/plugin-api";
import { createPluginCatalog } from "../../../src/_hooks/use-workspace-plugin-catalog";
import { createWorkspacePluginImport } from "../../../src/_hooks/use-workspace-plugin-import";

const id = crypto.randomUUID();
const item: StaticPluginInstallation = {
  installationId: id,
  version: 2,
  enabled: true,
  icon: null,
  name: "示例",
  kind: "app",
  source: "directory",
  pluginId: "example",
  packageVersion: "1.0.0",
  packageDigest: "1".repeat(64),
  revisionId: crypto.randomUUID(),
  sidebarView: "main",
  openViews: ["main"],
  unsupported: [],
  requestedPermissions: [],
  removing: false,
};
const empty: PluginCatalogSnapshot = {
  userId: 101,
  catalogVersion: 4,
  pinsVersion: 1,
  list: [],
  pinnedIds: [],
};
const installed = { ...empty, list: [item], pinnedIds: [id] };
function picker(t: TestContext, extra: Record<string, unknown> = {}) {
  const manifest = {
    schemaVersion: 1,
    id: "example",
    name: "示例",
    packageVersion: "2.0.0",
    views: [
      {
        id: "main",
        surface: "workspace",
        kind: "page",
        source: { type: "bundle", path: "ui/index.html" },
      },
    ],
  };
  const files = () =>
    [
      ["plugin.json", JSON.stringify({ ...manifest, ...extra })],
      ["ui/index.html", "<p>ok</p>"],
    ].map(([path, value]) =>
      Object.defineProperty(
        new File([value], path.split("/").at(-1)!),
        "webkitRelativePath",
        { value: "private-root/" + path },
      ),
    );
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  });
  // Model a trusted picker selection. Use the real importer, parser and digest.
  const doc = {
    body: { append() {} },
    createElement() {
      const handlers = new Map<
        string,
        (event: { isTrusted: boolean }) => void
      >();
      return {
        files: files(),
        webkitdirectory: true,
        oncancel: null,
        remove() {},
        addEventListener(
          name: string,
          fn: (event: { isTrusted: boolean }) => void,
        ) {
          handlers.set(name, fn);
        },
        removeEventListener(name: string) {
          handlers.delete(name);
        },
        showPicker() {
          handlers.get("change")!({ isTrusted: true });
        },
      };
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: doc,
  });
  return (next: Record<string, unknown>) => {
    extra = next;
  };
}
async function setup(
  t: TestContext,
  snapshot: PluginCatalogSnapshot,
  overrides: Partial<PluginApi> = {},
  supported = true,
  beginUpgrade?: Parameters<typeof createWorkspacePluginImport>[5],
  onWaitingChange?: Parameters<typeof createWorkspacePluginImport>[6],
) {
  const login = new AbortController();
  t.after(() => login.abort());
  const uploads: (InstallPluginPackage | UpgradePluginPackage)[] = [];
  const queries: string[] = [],
    revoked: string[] = [];
  let next: PluginCatalogSnapshotV2 = { ...snapshot, protocolVersion: 2 };
  let issue: PluginManagement["packageIssue"];
  const routes: string[] = [];
  const requests: (InstallPluginPackage | UpgradePluginPackage)[] = [];
  let amend = (value: PluginCatalogSnapshotV2) => value;
  // Model the server commit only on a returned write/lookup receipt, using
  // the actual submitted bytes and contract projection for the subsequent GET.
  async function commit(receipt: PluginReceipt) {
    const body = requests.find((r) => r.operationId === receipt.operationId);
    if (!body || !receipt.installationId) return receipt;
    const { preview, summary } = await inspectPluginPackageWrite(
      "expectedVersion" in body ? receipt.installationId : null,
      body,
    );
    const prior = next.list.find(
      (i) => i.installationId === receipt.installationId,
    );
    const lose =
      !summary.sidebarView && next.pinnedIds.includes(receipt.installationId);
    next = amend({
      ...next,
      catalogVersion: receipt.catalogVersion,
      pinnedIds: lose ? [] : next.pinnedIds,
      pinsVersion: next.pinsVersion + Number(lose),
      list: [
        {
          ...summary,
          installationId: receipt.installationId,
          enabled: prior?.enabled ?? false,
          version: (prior?.version ?? 0) + 1,
          revisionId: crypto.randomUUID(),
          source: "directory",
          removing: false,
          icon: null,
          pluginId: preview.manifest.id,
          packageVersion: preview.manifest.packageVersion,
          packageDigest: preview.digest,
        },
      ],
    });
    return receipt;
  }
  let error: string | null = null;
  const receipt = (operationId: string) => ({
    userId: 101,
    installationId: id,
    catalogVersion: next.catalogVersion + 1,
    operationId,
  });
  const api = {
    listPluginCatalog: async () => legacyPluginCatalogSnapshot(next),
    listPluginCatalogV2: async () => next,
    installPluginPackageV2: async (body: InstallPluginPackage) =>
      receipt(body.operationId),
    upgradePluginPackageV2: async (_id: string, body: UpgradePluginPackage) =>
      receipt(body.operationId),
    installPluginPackage: async (body: InstallPluginPackage) => {
      uploads.push(body);
      return receipt(body.operationId);
    },
    upgradePluginPackage: async (
      target: string,
      body: UpgradePluginPackage,
    ) => {
      assert.equal(target, id);
      uploads.push(body);
      return receipt(body.operationId);
    },
    getPluginOperation: async (operationId: string) => {
      queries.push(operationId);
      return receipt(operationId);
    },
    ...overrides,
  } as PluginApi;
  const source = { ...api };
  function sent(
    route: string,
    body: InstallPluginPackage | UpgradePluginPackage,
  ) {
    routes.push(route);
    requests.push(body);
  }
  api.installPluginPackage = (body, signal) => {
    sent("install", body);
    return source.installPluginPackage(body, signal).then(commit);
  };
  api.installPluginPackageV2 = (body, signal) => {
    sent("installV2", body);
    return source.installPluginPackageV2(body, signal).then(commit);
  };
  api.upgradePluginPackage = (id, body, signal) => {
    sent("upgrade", body);
    return source.upgradePluginPackage(id, body, signal).then(commit);
  };
  api.upgradePluginPackageV2 = (id, body, signal) => {
    sent("upgradeV2", body);
    return source.upgradePluginPackageV2(id, body, signal).then(commit);
  };
  api.getPluginOperation = (id, signal) =>
    source.getPluginOperation(id, signal).then(commit);
  const catalog = createPluginCatalog(api, 101, login.signal, {
    publish(state) {
      error = state.error;
      issue = state.packageIssue;
    },
    verified() {},
    invalidateManagement() {},
    invalidate() {},
    notify() {},
    revoke(target) {
      revoked.push(target);
    },
  });
  await catalog.refresh();
  const importer = createPluginImporter({
    userId: 101,
    signal: login.signal,
    current: catalog.management,
  });
  const actions = createWorkspacePluginImport(
    api,
    catalog,
    importer,
    supported,
    login.signal,
    beginUpgrade,
    onWaitingChange,
  );
  return {
    ...actions,
    catalog,
    uploads,
    requests,
    routes,
    issue: () => issue,
    readback(fn: typeof amend) {
      amend = fn;
    },
    queries,
    revoked,
    login,
    error: () => error,
    update: async (data: PluginCatalogSnapshot) => {
      next = { ...data, protocolVersion: 2 };
      await catalog.refresh();
    },
  };
}

test("preview and cancellation never send files, explicit install submits the original snapshot once", async (t) => {
  picker(t);
  const app = await setup(t, empty, {}, true, undefined, () =>
    assert.fail("install must not report a local drain"),
  );
  const first = (await app.previewPackage())!;
  assert.equal(first.previous, null);
  assert.equal("files" in first, false);
  app.cancelPackage();
  assert.equal(await app.installPackage(first), false);
  const preview = (await app.previewPackage())!;
  assert.equal(app.uploads.length + app.queries.length, 0);
  const saving = app.installPackage(preview);
  assert.equal(await app.installPackage(preview), false);
  assert.equal(await saving, true);
  assert.equal(await app.installPackage(preview), false);
  assert.equal(app.uploads.length, 1);
  const body = app.uploads[0];
  assert.ok("expectedCatalogVersion" in body);
  assert.equal(body.expectedCatalogVersion, 4);
  assert.equal(body.packageDigest, preview.digest);
  assert.deepEqual(
    body.files.map((file) => file.path),
    ["plugin.json", "ui/index.html"],
  );
  assert.doesNotMatch(JSON.stringify(body), /private-root|userId/);
  assert.equal(app.queries.length, 0);
});

test("upgrade requires the original preview, caller intent, catalog, installation and revision", async (t) => {
  const change = picker(t);
  const app = await setup(t, installed);
  const first = (await app.previewPackage(id))!;
  assert.equal(first.losesPin, true);
  assert.equal(await app.installPackage(first), false);
  const second = (await app.previewPackage(id))!;
  assert.equal(await app.upgradePackage({ ...second }), false);
  const preview = (await app.previewPackage(id))!;
  assert.equal(await app.upgradePackage(preview), true);
  assert.equal(app.revoked.at(-1), id);
  const body = app.uploads[0];
  assert.ok("expectedRevisionId" in body);
  assert.equal(body.expectedRevisionId, item.revisionId);
  assert.equal(body.expectedVersion, item.version);
  change({ packageVersion: "3.0.0" });
  const stale = (await app.previewPackage())!;
  assert.equal(stale.blocked, null);
  await app.update({
    ...installed,
    catalogVersion: 6,
    list: [{ ...item, version: 4, revisionId: crypto.randomUUID() }],
  });
  assert.equal(await app.upgradePackage(stale), false);
  assert.equal(app.uploads.length, 1);
  assert.equal(app.queries.length, 0);
});

test("unsupported host, new login and cancellation during confirmation stop before transport", async (t) => {
  picker(t);
  for (const reason of ["unsupported", "login", "cancel"]) {
    const app = await setup(t, empty, {}, reason !== "unsupported");
    const preview = (await app.previewPackage())!;
    const result = app.installPackage(preview);
    if (reason === "login") app.login.abort();
    if (reason === "cancel") app.cancelPackage();
    assert.equal(await result, false);
    assert.equal(app.uploads.length + app.queries.length, 0);
  }
});

test("a canceled in-flight upload recovers only its receipt, never resubmits or switches accounts", async (t) => {
  picker(t);
  for (const logout of [false, true]) {
    let started!: (id: string) => void;
    const sending = new Promise<string>((resolve) => {
      started = resolve;
    });
    let calls = 0;
    const app = await setup(t, empty, {
      installPluginPackage(body, signal) {
        calls++;
        started(body.operationId);
        return new Promise((_, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new ApiError("abort", "private")),
            { once: true },
          ),
        );
      },
    });
    const result = app.installPackage((await app.previewPackage())!);
    const operationId = await sending;
    if (logout) app.login.abort();
    else app.cancelPackage();
    assert.equal(await result, !logout);
    assert.deepEqual(app.queries, logout ? [] : [operationId]);
    assert.equal(calls, 1);
  }
});

test("a version conflict is final, an unknown timeout or storage failure is never reported as success", async (t) => {
  picker(t);
  for (const status of [409, 413, 503, 0]) {
    let writes = 0,
      queries = 0;
    const app = await setup(t, installed, {
      async upgradePluginPackage() {
        writes++;
        throw status
          ? new ApiError("http", "private", new Response("", { status }))
          : new ApiError("timeout", "private");
      },
      async getPluginOperation() {
        queries++;
        throw Error("private");
      },
    });
    assert.equal(
      await app.upgradePackage((await app.previewPackage(id))!),
      false,
    );
    assert.equal(writes, 1);
    assert.equal(queries, status === 409 || status === 413 ? 0 : 1);
    assert.match(
      app.error()!,
      status === 409
        ? /冲突/
        : status === 413
          ? /过大/
          : status === 503
            ? /存储/
            : /超时/,
    );
    assert.doesNotMatch(app.error()!, /private/);
  }
});

const running: PluginCatalogSnapshot = {
  ...installed,
  list: [
    {
      ...item,
      sdk: { sdkMajor: 1, views: ["main"], chatPanels: [], taskCards: [] },
      requestedPermissions: [
        { view: "main", action: "services.call", target: "math.squares" },
      ],
    },
  ],
};

test("SDK drain starts only after consuming a real preview, outside the write lock, and releases after receipt recovery", async (t) => {
  picker(t);
  let drains = 0,
    writes = 0,
    releases = 0;
  const app = await setup(
    t,
    running,
    {
      async upgradePluginPackage() {
        writes++;
        assert.equal(releases, 0);
        throw new ApiError("timeout", "unknown");
      },
    },
    true,
    async (target, life) => {
      assert.equal(target, id);
      assert.equal(life.aborted, false);
      assert.equal(app.catalog.busy(), false);
      drains++;
      return () => {
        releases++;
      };
    },
  );
  const preview = (await app.previewPackage(id))!;
  assert.equal(await app.upgradePackage({ ...preview }), false);
  assert.equal(drains, 0);
  const next = (await app.previewPackage(id))!;
  assert.equal(await app.upgradePackage(next), true);
  assert.deepEqual(
    [drains, writes, app.queries.length, releases],
    [1, 1, 1, 1],
  );
});

test("disable, cancellation, catalog change and login loss during an SDK drain never submit an old package", async (t) => {
  picker(t);
  for (const mode of ["disable", "cancel", "catalog", "logout"]) {
    let releases = 0;
    const start = Promise.withResolvers<AbortSignal>();
    const wait = Promise.withResolvers<() => void>();
    const app = await setup(
      t,
      running,
      {
        async setPluginEnabled(_, body) {
          assert.equal(body.enabled, false);
          return {
            operationId: body.operationId,
            installationId: id,
            catalogVersion: 4,
            userId: 101,
          };
        },
      },
      true,
      async (_, signal) => {
        start.resolve(signal);
        return wait.promise;
      },
    );
    const preview = (await app.previewPackage(id))!;
    const saving = app.upgradePackage(preview);
    const life = await start.promise;
    assert.equal(app.catalog.busy(), false);
    if (mode === "disable") {
      assert.equal(
        await app.catalog.actions.setEnabled(
          { installationId: id, expectedVersion: 2 },
          false,
        ),
        true,
      );
      app.cancelWait();
    } else if (mode === "cancel") app.cancelPackage();
    else if (mode === "logout") app.login.abort();
    else await app.update({ ...running, catalogVersion: 5 });
    if (mode !== "catalog") assert.ok(life.aborted);
    wait.resolve(() => {
      releases++;
    });
    assert.equal(await saving, false);
    assert.deepEqual(
      [releases, app.uploads.length, app.queries.length],
      [1, 0, 0],
    );
  }
});

test("SDK upgrade without an adapter fails closed, and a failed upload releases the drain", async (t) => {
  picker(t);
  const unavailable = await setup(t, running);
  assert.equal(
    await unavailable.upgradePackage((await unavailable.previewPackage(id))!),
    false,
  );
  assert.equal(unavailable.uploads.length, 0);
  let released = false;
  const failed = await setup(
    t,
    running,
    {
      async upgradePluginPackage() {
        throw new ApiError(
          "http",
          "conflict",
          new Response("", { status: 409 }),
        );
      },
    },
    true,
    async () => () => {
      released = true;
    },
  );
  assert.equal(
    await failed.upgradePackage((await failed.previewPackage(id))!),
    false,
  );
  assert.equal(released, true);
  assert.equal(failed.queries.length, 0);
});

test("stopping an SDK upload holds the upgrade barrier through lookup without replay", async (t) => {
  picker(t);
  const sending = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  let barrier: AbortSignal | undefined,
    releases = 0,
    writes = 0;
  const app = await setup(
    t,
    running,
    {
      upgradePluginPackage(_id, _body, signal) {
        writes++;
        sending.resolve();
        return new Promise((_, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new ApiError("abort", "unknown")),
            { once: true },
          ),
        );
      },
      async getPluginOperation(operationId) {
        lookup.resolve();
        await receipt.promise;
        return {
          userId: 101,
          operationId,
          catalogVersion: 5,
          installationId: id,
        };
      },
    },
    true,
    async (_, life) => {
      barrier = life;
      return () => {
        releases++;
      };
    },
  );
  const saving = app.upgradePackage((await app.previewPackage(id))!);
  await sending.promise;
  app.cancelPackage();
  await lookup.promise;
  assert.equal(releases, 0);
  assert.equal(barrier?.aborted, false);
  receipt.resolve();
  assert.equal(await saving, true);
  assert.equal(writes, 1);
  assert.equal(releases, 1);
});

test("local waiting ends before upload and never cancels the accepted calculation", async (t) => {
  picker(t);
  for (const mode of ["cancel", "finish", "revoke", "logout"]) {
    const f = fixture({
      squares: createSquaresAdapter({ batchSize: 1, confirmAfter: 2 }),
    });
    const host = await f.open();
    t.after(() => host.dispose());
    const { taskId } = await host
      .bind(binding())
      .call({ ...call, input: { count: 4 } });
    await waitFor(host, "waiting_user", taskId);
    const prompt = host.list()[0].prompt!;
    const trace: string[] = [];
    const blocked = Promise.withResolvers<void>();
    const app = await setup(
      t,
      f.data,
      {
        async upgradePluginPackage(installationId, body) {
          trace.push("POST");
          assert.equal(installationId, target.installationId);
          return {
            userId: 101,
            operationId: body.operationId,
            catalogVersion: f.data.catalogVersion + 1,
            installationId,
          };
        },
      },
      true,
      async (installationId, signal) => {
        const draining = host.beginUpgrade(installationId, signal);
        blocked.resolve();
        const release = await draining;
        return () => {
          trace.push("release");
          release();
        };
      },
      (waiting) => trace.push(waiting ? "waiting" : "idle"),
    );
    const preview = (await app.previewPackage(target.installationId))!;
    const upgrading = app.upgradePackage(preview);
    await blocked.promise;
    await turn();
    assert.deepEqual(trace, ["waiting"]);
    assert.equal(app.catalog.busy(), false);
    assert.equal(await app.upgradePackage(preview), false);
    if (mode === "cancel") {
      app.cancelPackage();
      assert.equal(await upgrading, false);
      assert.deepEqual(trace, ["waiting", "idle"]);
      assert.equal(host.list()[0].prompt?.id, prompt.id);
    } else if (mode === "logout") app.login.abort();
    else if (mode === "revoke") host.revoke(target.installationId);
    if (mode === "finish" || mode === "cancel") {
      await host.decide(taskId, prompt.id, true);
      await waitFor(host, "succeeded", taskId);
      assert.equal(f.items.get(taskId)?.at(-1)?.square, 16);
    }
    assert.equal(await upgrading, mode === "finish");
    await turn();
    assert.deepEqual(
      trace,
      mode === "finish"
        ? ["waiting", "idle", "POST", "release"]
        : ["waiting", "idle"],
    );
    assert.equal(app.queries.length, 0);
    host.dispose();
    await host.settled();
  }
});

test("cancellation at the drain boundary prevents the POST and releases exactly once", async (t) => {
  picker(t);
  const trace: string[] = [];
  const app = await setup(
    t,
    running,
    {},
    true,
    async () => () => {
      trace.push("release");
    },
    (waiting) => {
      trace.push(waiting ? "waiting" : "idle");
      if (!waiting) app.cancelPackage();
    },
  );
  assert.equal(
    await app.upgradePackage((await app.previewPackage(id))!),
    false,
  );
  assert.deepEqual(trace, ["waiting", "idle", "release"]);
  assert.equal(app.uploads.length + app.queries.length, 0);
});

test("a cancelled wait clears immediately even when the platform acknowledges later", async (t) => {
  picker(t);
  const trace: boolean[] = [];
  const blocked = Promise.withResolvers<void>();
  const late = Promise.withResolvers<() => void>();
  const app = await setup(
    t,
    running,
    {},
    true,
    async () => {
      blocked.resolve();
      return late.promise;
    },
    (waiting) => trace.push(waiting),
  );
  const upgrading = app.upgradePackage((await app.previewPackage(id))!);
  await blocked.promise;
  app.cancelWait();
  await turn();
  assert.deepEqual(trace, [true, false]);
  let releases = 0;
  late.resolve(() => {
    releases++;
  });
  assert.equal(await upgrading, false);
  assert.deepEqual(trace, [true, false]);
  assert.deepEqual(
    [releases, app.uploads.length, app.queries.length],
    [1, 0, 0],
  );
});

const calendar = {
  entrypoints: {
    sidebar: { view: "main" },
    chat: { tools: ["list", "detail"] },
  },
  tools: [
    { id: "list", binding: "calendar", name: "listEvents" },
    { id: "detail", binding: "calendar", name: "getEvent" },
  ],
  mcp: [{ id: "calendar", label: "我的日历", transport: "remote" as const }],
};
const registered: PluginCatalogSnapshotV2 = {
  ...installed,
  protocolVersion: 2,
  list: [
    {
      ...item,
      kind: "hybrid",
      readDeclaration: {
        kind: "remote-read",
        version: 1,
        tools: calendar.tools,
        mcp: calendar.mcp,
        chatTools: ["list", "detail"],
      },
    },
  ],
};

test("remote declaration is immutable, requires exact consent and installs once via V2", async (t) => {
  picker(t, calendar);
  const app = await setup(t, empty);
  const first = (await app.previewPackage())!;
  assert.equal(first.readSupport, "remote-read-v1");
  assert.deepEqual(first.unsupported, []);
  assert.deepEqual(first.readDeclaration, calendarDeclaration());
  assert.ok(Object.isFrozen(first.readDeclaration?.mcp[0]));
  assert.equal(await app.installPackage(first), false);
  assert.equal(await app.installPackage(first, "remote-read-v1"), false);
  assert.deepEqual(app.routes, []);
  const preview = (await app.previewPackage())!;
  const saving = app.installPackage(preview, "remote-read-v1");
  assert.equal(await app.installPackage(preview, "remote-read-v1"), false);
  assert.equal(await saving, true);
  assert.deepEqual(app.routes, ["installV2"]);
  assert.equal(
    "readSupport" in app.requests[0] && app.requests[0].readSupport,
    "remote-read-v1",
  );
  assert.equal("readDeclaration" in app.requests[0], false);
  const after = app.catalog.management()!.list[0];
  assert.ok("source" in after);
  assert.deepEqual(after.readDeclaration, preview.readDeclaration);
  assert.equal(after.enabled, false);
  const execution = app.catalog.current()!.list[0];
  assert.ok("source" in execution);
  assert.deepEqual(execution.unsupported, ["chat", "tools", "mcp"]);
  assert.equal("readDeclaration" in execution, false);
  await app.catalog.refresh(false);
  assert.equal(app.catalog.management()!.list[0], after);
});

function calendarDeclaration() {
  const prior = registered.list[0];
  assert.ok("source" in prior);
  return prior.readDeclaration!;
}

test("registered upgrades require explicit removal or a new registration including unchanged tools", async (t) => {
  const change = picker(t);
  const remove = await setup(t, registered);
  const first = (await remove.previewPackage(id))!;
  assert.equal(first.readSupport, "none-v1");
  assert.deepEqual(first.previous?.readDeclaration, calendarDeclaration());
  assert.equal(await remove.upgradePackage(first, "remote-read-v1"), false);
  assert.equal(await remove.upgradePackage(first, "none-v1"), false);
  const plain = (await remove.previewPackage(id))!;
  assert.equal(await remove.upgradePackage(plain, "none-v1"), true);
  assert.deepEqual(remove.routes, ["upgradeV2"]);
  assert.equal(
    "readSupport" in remove.requests[0] && remove.requests[0].readSupport,
    "none-v1",
  );
  assert.equal(
    "readDeclaration" in remove.catalog.management()!.list[0],
    false,
  );
  change(calendar);
  for (const before of [installed, registered]) {
    const add = await setup(t, before);
    const preview = (await add.previewPackage(id))!;
    assert.equal(preview.readSupport, "remote-read-v1");
    assert.equal(await add.upgradePackage(preview, "remote-read-v1"), true);
    assert.deepEqual(add.routes, ["upgradeV2"]);
  }
});

test("legacy unsupported tools are never registered by inference, and cannot silently replace an existing registration", async (t) => {
  picker(t, {
    ...calendar,
    mcp: [
      ...calendar.mcp,
      { id: "unused", label: "日历乙", transport: "remote" },
    ],
  });
  const legacy = await setup(t, empty);
  const p = (await legacy.previewPackage())!;
  assert.equal(p.readSupport, undefined);
  assert.deepEqual(p.unsupported, ["chat", "tools", "mcp"]);
  assert.equal(await legacy.installPackage(p), true);
  assert.deepEqual(legacy.routes, ["install"]);
  const app = await setup(t, registered);
  const blocked = (await app.previewPackage(id))!;
  assert.match(blocked.blocked!, /声明/);
  assert.equal(await app.upgradePackage(blocked, "none-v1"), false);
  assert.deepEqual(app.routes, []);
});

test("neither package skills nor a forged read mode can enter an ordinary upload", async (t) => {
  const change = picker(t, { skills: [{ id: "demo", path: "skills/demo" }] });
  const app = await setup(t, empty);
  const skills = (await app.previewPackage())!;
  assert.match(skills.blocked!, /技能/);
  assert.equal(await app.installPackage(skills), false);
  assert.deepEqual(app.routes, []);
  change({});
  const ordinary = await setup(t, installed);
  const p = (await ordinary.previewPackage(id))!;
  assert.equal(await ordinary.upgradePackage(p, "none-v1"), false);
  assert.equal(await ordinary.upgradePackage(p), false);
  assert.deepEqual(ordinary.routes, []);
});

test("both upgrade protocols separate task busy, version conflict and uncertain failures without replay", async (t) => {
  const change = picker(t);
  for (const remote of [false, true]) {
    change(remote ? calendar : {});
    for (const code of [40001, 10005, "timeout", "unknown"]) {
      const fail = async () => {
        if (typeof code === "number")
          throw new ApiError(
            "http",
            "private",
            new Response(null, { status: 409 }),
            { code },
          );
        if (code === "timeout") throw new ApiError("timeout", "private");
        throw new Error("private");
      };
      const lookups: string[] = [];
      let reads = 0;
      const app = await setup(t, installed, {
        async listPluginCatalog() {
          reads++;
          return installed;
        },
        upgradePluginPackage: fail,
        upgradePluginPackageV2: fail,
        async getPluginOperation(op) {
          lookups.push(op);
          throw Error("private");
        },
      });
      const p = (await app.previewPackage(id))!;
      assert.equal(await app.upgradePackage(p, p.readSupport), false);
      assert.equal(
        app.issue(),
        code === 40001 ? "busy" : code === 10005 ? "conflict" : code,
      );
      assert.doesNotMatch(app.error()!, /private|尚未发送|未收到/);
      if (code === 40001) assert.equal(reads, 1);
      if (code === 40001)
        assert.match(
          app.error()!,
          /最近有任务.*可能来自其他设备.*15 秒.*重新确认/,
        );
      else assert.doesNotMatch(app.error()!, /15 秒/);
      assert.equal(await app.upgradePackage(p, p.readSupport), false);
      assert.deepEqual(app.routes, [remote ? "upgradeV2" : "upgrade"]);
      assert.deepEqual(
        lookups,
        typeof code === "number" ? [] : [app.requests[0].operationId],
      );
    }
  }
});

test("a V2 timeout recovers only the exact operation, then checks every declaration field and target", async (t) => {
  picker(t, calendar);
  for (const mutation of [
    "ok",
    "label",
    "binding",
    "name",
    "chatOrder",
    "missing",
    "revision",
    "version",
    "packageVersion",
    "digest",
    "owner",
    "id",
    "plugin",
    "active",
    "catalog",
  ]) {
    const app = await setup(t, registered, {
      async upgradePluginPackageV2() {
        throw new ApiError("timeout", "private");
      },
    });
    app.readback((next) => {
      const row = next.list[0];
      assert.ok("source" in row && row.readDeclaration);
      switch (mutation) {
        case "label":
          row.readDeclaration.mcp[0].label = "日历乙";
          break;
        case "binding":
          row.readDeclaration.mcp[0].id = "other";
          row.readDeclaration.tools.forEach((tool) => (tool.binding = "other"));
          break;
        case "name":
          row.readDeclaration.tools[1].name = "other";
          break;
        case "chatOrder":
          row.readDeclaration.chatTools.reverse();
          break;
        case "missing":
          delete row.readDeclaration;
          row.unsupported = ["chat", "tools", "mcp"];
          break;
        case "revision":
          row.revisionId = item.revisionId;
          break;
        case "version":
          row.version++;
          break;
        case "packageVersion":
          row.packageVersion = "2.0.1";
          break;
        case "digest":
          row.packageDigest = "a".repeat(64);
          break;
        case "owner":
          next.userId++;
          break;
        case "id":
          row.installationId = crypto.randomUUID();
          next.pinnedIds = [];
          break;
        case "plugin":
          row.pluginId = "other";
          break;
        case "active":
          row.enabled = false;
          break;
        case "catalog":
          next.catalogVersion--;
          break;
      }
      return next;
    });
    const p = (await app.previewPackage(id))!;
    assert.equal(
      await app.upgradePackage(p, p.readSupport),
      mutation === "ok",
      mutation,
    );
    assert.equal(
      app.issue(),
      mutation === "ok" ? null : "unverified",
      mutation,
    );
    assert.deepEqual(app.queries, [app.requests[0].operationId]);
    assert.deepEqual(app.routes, ["upgradeV2"]);
    assert.equal(await app.upgradePackage(p, p.readSupport), false);
  }
});

test("logout rejects late V2 upload receipts and forbids lookup in a new login", async (t) => {
  picker(t, calendar);
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const app = await setup(t, empty, {
    async installPluginPackageV2(body) {
      started.resolve();
      await resume.promise;
      return {
        operationId: body.operationId,
        userId: 101,
        installationId: id,
        catalogVersion: 5,
      };
    },
  });
  const p = (await app.previewPackage())!;
  const result = app.installPackage(p, "remote-read-v1");
  await started.promise;
  app.login.abort();
  resume.resolve();
  assert.equal(await result, false);
  assert.equal(app.catalog.management(), null);
  assert.deepEqual(app.queries, []);
  assert.deepEqual(app.routes, ["installV2"]);
});

test("a pending ordinary upgrade does not block disabling or removing the installation", async (t) => {
  picker(t);
  for (const action of ["disable", "remove"]) {
    const started = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const calls: string[] = [];
    const change = async (target: string, body: { operationId: string }) => {
      calls.push(target);
      return {
        userId: 101,
        installationId: target,
        catalogVersion: 4,
        operationId: body.operationId,
      };
    };
    const app = await setup(t, installed, {
      async upgradePluginPackage() {
        started.resolve();
        await resume.promise;
        throw new ApiError(
          "http",
          "private",
          new Response(null, { status: 409 }),
          { code: 10005 },
        );
      },
      setPluginEnabled: change,
      removePlugin: change,
    });
    const saving = app.upgradePackage((await app.previewPackage(id))!);
    await started.promise;
    const ref = { installationId: id, expectedVersion: 2 };
    assert.equal(
      await (action === "disable"
        ? app.catalog.actions.setEnabled(ref, false)
        : app.catalog.actions.remove(ref)),
      true,
    );
    assert.deepEqual(calls, [id]);
    resume.resolve();
    assert.equal(await saving, false);
    assert.deepEqual(app.routes, ["upgrade"]);
  }
});

test("a receipt arriving after suspension cannot restart catalog verification or report an approved upgrade", async (t) => {
  picker(t, calendar);
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let reads = 0;
  const app = await setup(t, registered, {
    async listPluginCatalog() {
      reads++;
      return legacyPluginCatalogSnapshot(registered);
    },
    async upgradePluginPackageV2(target, body) {
      started.resolve();
      await resume.promise;
      return {
        userId: 101,
        operationId: body.operationId,
        catalogVersion: 5,
        installationId: target,
      };
    },
  });
  const p = (await app.previewPackage(id))!;
  const saving = app.upgradePackage(p, p.readSupport);
  await started.promise;
  app.catalog.fail();
  resume.resolve();
  assert.equal(await saving, false);
  assert.equal(app.issue(), "unverified");
  assert.equal(app.catalog.management(), null);
  assert.equal(app.catalog.authorized(), null);
  assert.equal(reads, 1);
  assert.deepEqual(app.routes, ["upgradeV2"]);
  assert.deepEqual(app.queries, []);
});

test("a pending package confirmation loses the original management snapshot across a failed refresh", async (t) => {
  picker(t, calendar);
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let fail = false;
  const app = await setup(
    t,
    running,
    {
      async listPluginCatalogV2() {
        if (fail) throw Error("private");
        return { ...running, protocolVersion: 2 };
      },
    },
    true,
    async () => {
      started.resolve();
      await resume.promise;
      return () => {};
    },
  );
  const p = (await app.previewPackage(id))!;
  const saving = app.upgradePackage(p, p.readSupport);
  await started.promise;
  fail = true;
  await app.catalog.actions.refresh();
  assert.equal(app.catalog.management(), null);
  assert.ok(app.catalog.current());
  fail = false;
  await app.catalog.actions.refresh();
  assert.ok(app.catalog.management());
  resume.resolve();
  assert.equal(await saving, false);
  assert.deepEqual(app.routes, []);
  assert.equal(await app.upgradePackage(p, p.readSupport), false);
  assert.deepEqual(app.queries, []);
});

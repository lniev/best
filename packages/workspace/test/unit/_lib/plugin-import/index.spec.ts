import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  installPluginPackageSchema,
  upgradePluginPackageSchema,
  validatePluginPackage,
  type PluginCatalogSnapshotV2,
  type StaticPluginInstallationV2,
} from "@best/contracts";
import {
  createPluginImporter,
  PluginImportError,
} from "../../../../src/_lib/plugin-import";

const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const installationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const revisionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const item: StaticPluginInstallationV2 = {
  source: "directory",
  installationId,
  version: 2,
  revisionId,
  packageDigest: "f".repeat(64),
  pluginId: "example",
  packageVersion: "1.0.0",
  kind: "app",
  sidebarView: "main",
  openViews: ["main"],
  enabled: true,
  icon: null,
  name: "旧版",
  unsupported: [],
  requestedPermissions: [],
  removing: false,
};
function catalog(
  previous?: StaticPluginInstallationV2,
): PluginCatalogSnapshotV2 {
  return {
    protocolVersion: 2,
    catalogVersion: 3,
    pinsVersion: 2,
    userId: 7,
    list: previous ? [{ ...previous }] : [],
    pinnedIds: previous && !previous.removing ? [installationId] : [],
  };
}
function entry(path: string, text: string) {
  return Object.defineProperty(
    new File([text], path.split("/").at(-1)!),
    "webkitRelativePath",
    { value: "我的目录/" + path },
  );
}
function files(overrides: Record<string, unknown> = {}) {
  return [
    entry(
      "plugin.json",
      JSON.stringify(
        {
          schemaVersion: 1,
          id: "example",
          name: "示例",
          packageVersion: "1.1.0",
          views: [
            {
              id: "main",
              surface: "workspace",
              kind: "page",
              source: { type: "bundle", path: "ui/index.html" },
            },
          ],
          ...overrides,
        },
        null,
        2,
      ) + "\r\n",
    ),
    entry("ui/index.html", "<p>示例 🌱</p>"),
  ];
}

// The fake picker simulates events only. Files, P validation, SHA-256,
// Base64 and both Q body parsers are real.
class Picker {
  webkitdirectory = false;
  multiple = true;
  oncancel = null;
  files: File[] = [];
  listeners = new Map<string, (event: { isTrusted: boolean }) => void>();
  open = false;
  removed = false;
  addEventListener(name: string, fn: (event: { isTrusted: boolean }) => void) {
    this.listeners.set(name, fn);
  }
  removeEventListener(name: string) {
    this.listeners.delete(name);
  }
  showPicker() {
    assert.equal(this.webkitdirectory, true);
    assert.equal(this.multiple, false);
    this.open = true;
  }
  remove() {
    this.removed = true;
  }
  select(files: File[], trusted = true) {
    this.files = files;
    this.listeners.get("change")?.({ isTrusted: trusted });
  }
}
function setup(t: TestContext, initial = catalog()) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  const pickers: Picker[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement(tag: string) {
        assert.equal(tag, "input");
        const input = new Picker();
        pickers.push(input);
        return input;
      },
      body: { append() {} },
    },
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else Reflect.deleteProperty(globalThis, "document");
    for (const input of pickers) {
      assert.equal(input.listeners.size, 0);
      assert.equal(input.removed, true);
    }
  });
  const login = new AbortController();
  const state: { data: PluginCatalogSnapshotV2 | null } = { data: initial };
  const importer = createPluginImporter({
    userId: 7,
    signal: login.signal,
    current: () => state.data,
  });
  const picker = () => pickers.at(-1)!;
  async function choose(input = files(), id?: string) {
    const pending = importer.choose(id);
    assert.equal(picker().open, true);
    picker().select(input);
    const preview = await pending;
    assert.ok(preview);
    return preview;
  }
  return { importer, choose, picker, login, state };
}

test("a trusted picker event yields a deeply immutable preview and one exact installation body", async (t) => {
  const { choose, importer, picker } = setup(t);
  const selection = files();
  const originals = await Promise.all(
    selection.map(async (file) => ({
      path: file.webkitRelativePath.slice(5),
      base64: Buffer.from(await file.arrayBuffer()).toString("base64"),
    })),
  );
  const shared = await selection[1].arrayBuffer();
  selection[1].slice = () =>
    Object.assign(new Blob(), { arrayBuffer: async () => shared });
  const p = await choose(selection);
  assert.equal(picker().removed, true);
  assert.equal(p.previous, null);
  assert.equal(p.blocked, null);
  assert.equal("files" in p, false);
  assert.equal(JSON.stringify(p).includes("我的目录"), false);
  assert.equal(JSON.stringify(p).includes("🌱"), false);
  assert.throws(() => {
    p.resources[0].path = "other";
  }, TypeError);
  assert.throws(() => {
    p.manifest.views.length = 0;
  }, TypeError);
  assert.throws(() => {
    p.digest = "a".repeat(64);
  }, TypeError);
  assert.throws(() => {
    p.entries[0].path = "x";
  }, TypeError);
  await assert.rejects(importer.confirm({ ...p }, operationId), {
    code: "stale",
  });
  new Uint8Array(shared).fill(0);
  for (const file of selection)
    file.slice = () => {
      throw Error("cannot reread");
    };
  selection.splice(0);
  const first = importer.confirm(p, operationId);
  await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
  const upload = await first;
  assert.equal(upload.kind, "install");
  assert.deepEqual(installPluginPackageSchema.parse(upload.body), {
    operationId,
    source: "directory",
    expectedCatalogVersion: 3,
    packageDigest: p.digest,
    files: originals,
  });
  assert.throws(() => {
    upload.body.files[0].base64 = "AA==";
  }, TypeError);
  const verified = await validatePluginPackage(
    upload.body.files.map((file) => ({
      path: file.path,
      bytes: Buffer.from(file.base64, "base64"),
      kind: "file",
    })),
    p.digest,
  );
  assert.deepEqual(verified.resources, p.resources);
  await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
});

test("higher same-source versions select the exact revision and preview lost pins without modifying the catalog", async (t) => {
  const { choose, importer, state } = setup(t, catalog(item));
  const p = await choose(files(), installationId);
  assert.equal(p.previous?.version, 2);
  assert.equal(p.losesPin, true);
  assert.equal(p.sidebar, null);
  assert.equal(p.blocked, null);
  assert.notEqual(p.previous, state.data!.list[0]);
  assert.ok(!Object.isFrozen(state.data!.list[0]));
  assert.throws(() => {
    p.previous!.openViews.push("x");
  }, TypeError);
  const result = await importer.confirm(p, operationId);
  assert.equal(result.kind, "upgrade");
  assert.equal(result.installationId, installationId);
  const body = upgradePluginPackageSchema.parse(result.body);
  assert.equal(body.expectedRevisionId, revisionId);
  assert.equal(body.expectedVersion, 2);
  assert.equal("expectedCatalogVersion" in body, false);
  assert.equal(body.packageDigest, p.digest);
  assert.deepEqual(state.data, catalog(item));
  const next = await choose(
    files({ entrypoints: { sidebar: { view: "main" } } }),
  );
  assert.equal(next.losesPin, false);
  assert.equal(next.previous?.installationId, installationId);
  await assert.rejects(choose(files({ id: "different" }), installationId), {
    code: "target",
  });
  await assert.rejects(importer.confirm(next, operationId), { code: "stale" });
  await assert.rejects(importer.choose("unknown"), { code: "stale" });
});

test("same-version, downgrade, cleanup, unsupported host and Chat-only previews cannot submit", async (t) => {
  const { choose, state, importer } = setup(t);
  const first = await choose();
  for (const [previous, pattern] of [
    [
      { ...item, packageVersion: "1.1.0", packageDigest: first.digest },
      /已安装/,
    ],
    [{ ...item, packageVersion: "1.1.0" }, /内容不同/],
    [{ ...item, packageVersion: "1.10.0" }, /降级/],
    [{ ...item, removing: true, enabled: false }, /移除/],
  ] as const) {
    state.data = catalog(previous);
    const p = await choose();
    assert.match(p.blocked!, pattern);
    await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
  }
  state.data = catalog();
  for (const overrides of [
    { minHostVersion: "1.2.0" },
    { entrypoints: { chat: { panels: ["main"] } } },
  ]) {
    const p = await choose(files(overrides));
    assert.equal(p.installable, false);
    assert.ok(p.blocked);
    await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
  }
});

const chatPackage = {
  sdkMajor: 1,
  hostedOperations: [{ target: "math.squares" }],
  entrypoints: { chat: { panels: ["main"] } },
  permissions: [
    { view: "main", action: "services.call", target: "math.squares" },
  ],
};

test("a validated chat panel can install once without inventing a sidebar or granting actions", async (t) => {
  const { choose, importer } = setup(t);
  const preview = await choose(files(chatPackage));
  assert.equal(preview.kind, "chat");
  assert.equal(preview.blocked, null);
  assert.equal(preview.sidebar, null);
  assert.deepEqual(preview.entries, []);
  assert.deepEqual(preview.panelEntries, [
    { view: "main", path: "ui/index.html" },
  ]);
  assert.deepEqual(preview.sdk, {
    sdkMajor: 1,
    views: ["main"],
    chatPanels: ["main"],
    taskCards: [],
  });
  assert.ok(Object.isFrozen(preview.sdk?.chatPanels));
  assert.ok(Object.isFrozen(preview.panelEntries?.[0]));
  await assert.rejects(importer.confirm({ ...preview }, operationId), {
    code: "stale",
  });
  const accepted = importer.confirm(preview, operationId);
  await assert.rejects(importer.confirm(preview, operationId), {
    code: "stale",
  });
  const submission = await accepted;
  assert.equal(submission.kind, "install");
  const body = installPluginPackageSchema.parse(submission.body);
  assert.equal(body.packageDigest, preview.digest);
  assert.deepEqual(Object.keys(body).sort(), [
    "expectedCatalogVersion",
    "files",
    "operationId",
    "packageDigest",
    "source",
  ]);
});

test("chat upgrades remove old pins and a changed SDK declaration or cancellation invalidates consent", async (t) => {
  const { choose, state, importer, login } = setup(t, catalog(item));
  const first = await choose(files(chatPackage), installationId);
  assert.equal(first.losesPin, true);
  const submission = await importer.confirm(first, operationId);
  assert.equal(submission.kind, "upgrade");
  assert.equal(submission.body.expectedRevisionId, revisionId);
  state.data = catalog({
    ...item,
    sdk: { sdkMajor: 1, views: ["main"], chatPanels: [], taskCards: [] },
    requestedPermissions: structuredClone(chatPackage.permissions),
  });
  const newer = await choose(files(chatPackage), installationId);
  const previous = state.data.list[0];
  assert.ok("requestedPermissions" in previous);
  previous.requestedPermissions.push({
    view: "main",
    action: "tasks.cancel",
    target: "math.squares",
  });
  assert.equal(newer.previous?.requestedPermissions.length, 1);
  await assert.rejects(importer.confirm(newer, operationId), { code: "stale" });
  const canceled = await choose(files(chatPackage));
  importer.cancel();
  await assert.rejects(importer.confirm(canceled, operationId), {
    code: "stale",
  });
  const pending = await choose(files(chatPackage));
  login.abort();
  await assert.rejects(importer.confirm(pending, operationId), {
    code: "stale",
  });
});

test("account, catalog, pin, installation, revision and prior digest changes invalidate the preview", async (t) => {
  const { choose, state, importer, login } = setup(t);
  for (const change of [
    { version: 3 },
    { revisionId: operationId },
    { installationId: operationId },
    { packageDigest: "5".repeat(64) },
    { pluginId: "different" },
    { enabled: false },
  ]) {
    state.data = catalog(item);
    const p = await choose();
    Object.assign(state.data.list[0], change);
    await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
  }
  for (const change of [
    { userId: 8 },
    { catalogVersion: 4 },
    { pinsVersion: 3 },
    { pinnedIds: [] },
  ]) {
    state.data = catalog(item);
    const p = await choose();
    Object.assign(state.data, change);
    await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
  }
  state.data = catalog();
  const p = await choose();
  const second = createPluginImporter({
    userId: 7,
    signal: new AbortController().signal,
    current: () => state.data,
  });
  await assert.rejects(second.confirm(p, operationId), { code: "stale" });
  login.abort();
  assert.equal(await importer.choose(), null);
  await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
});

test("changing selection or canceling never restores an earlier or in-flight snapshot", async (t) => {
  const { choose, importer, picker, login } = setup(t);
  const first = await choose();
  const old = importer.choose();
  const oldInput = picker();
  const active = importer.choose();
  oldInput.select(files());
  assert.equal(await old, null);
  picker().listeners.get("cancel")!({ isTrusted: true });
  assert.equal(await active, null);
  await assert.rejects(importer.confirm(first, operationId), { code: "stale" });
  const p = await choose();
  const pending = importer.confirm(p, operationId);
  importer.cancel();
  await assert.rejects(pending, { code: "stale" });
  const other = await choose();
  importer.cancel();
  await assert.rejects(importer.confirm(other, operationId), { code: "stale" });
  const leaving = importer.choose();
  login.abort();
  assert.equal(await leaving, null);
});

test("a late file read or authorization check cannot replace a newer selection", async (t) => {
  const { importer, choose, picker, state } = setup(t);
  const delayed = files();
  const bytes = await delayed[0].arrayBuffer();
  let finish!: (bytes: ArrayBuffer) => void;
  const blocked = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  delayed[0].slice = () =>
    Object.assign(new Blob(), {
      arrayBuffer: () => {
        started();
        return blocked;
      },
    });
  const pending = importer.choose();
  picker().select(delayed);
  await reading;
  const next = await choose(files({ name: "新版" }));
  finish(bytes);
  assert.equal(await pending, null);
  const upload = importer.confirm(next, operationId);
  state.data = null;
  await assert.rejects(upload, { code: "stale" });
  state.data = catalog();
  const during = importer.choose();
  state.data.catalogVersion++;
  picker().select(files());
  await assert.rejects(during, { code: "stale" });
});

test("canceled, failed and malformed inputs cannot leak file data or yield a request", async (t) => {
  const { choose, importer, picker } = setup(t);
  const forged = importer.choose();
  picker().select(files(), false);
  await assert.rejects(forged, { code: "picker" });
  const bad = files();
  bad[0].slice = () => {
    throw Error("private-marker");
  };
  await assert.rejects(
    choose(bad),
    (error) =>
      error instanceof PluginImportError &&
      error.code === "read" &&
      !error.message.includes("private-marker"),
  );
  await assert.rejects(choose([entry("plugin.json", "not-json")]), {
    code: "json",
  });
  const p = await choose();
  await assert.rejects(importer.confirm(p, "bad-operation-id"), {
    code: "stale",
  });
  await assert.rejects(importer.confirm(p, operationId), { code: "stale" });
});

test("round trips a full MiB across 64 canonical files, including maximum-size script", async (t) => {
  const { choose, importer } = setup(t);
  const selection = files();
  const tags = Array.from(
    { length: 62 },
    (_, i) => '<script src="./script-' + i + '.js"></script>',
  ).join("");
  selection[1] = entry("ui/index.html", "<p>示例</p>" + tags);
  for (let i = 0; i < 60; i++)
    selection.push(entry("ui/script-" + i + ".js", "void 0;"));
  const padding = "void 0;";
  selection.push(entry("ui/script-60.js", padding.padEnd(524288)));
  const remaining = 1048576 - selection.reduce((n, f) => n + f.size, 0);
  selection.push(entry("ui/script-61.js", padding.padEnd(remaining)));
  const p = await choose(selection);
  assert.equal(p.resources.length, 64);
  assert.equal(p.totalBytes, 1048576);
  const { body } = await importer.confirm(p, operationId);
  assert.ok(JSON.stringify(body).length < 1572864);
  const verified = await validatePluginPackage(
    body.files.map(({ path, base64 }) => ({
      path,
      bytes: Buffer.from(base64, "base64"),
      kind: "file",
    })),
    body.packageDigest,
  );
  assert.deepEqual(verified.resources, p.resources);
  await assert.rejects(
    choose([...selection, entry("ui/overflow.js", "void 1;")]),
    { code: "files" },
  );
});

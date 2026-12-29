import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "@best/api-client";
import {
  pluginReadOptionsSchema,
  type PluginCatalogSnapshotV2,
  type PluginReadOptions,
  type PluginReadLink,
} from "@best/contracts";
import {
  bindingPlan,
  createPluginBindings,
} from "../../../src/_hooks/use-workspace-plugin-bindings";

const id = crypto.randomUUID();
const revisionId = crypto.randomUUID();
const at = {
  installationId: id,
  expectedRevisionId: revisionId,
  expectedVersion: 2,
};
const declaration = {
  kind: "remote-read" as const,
  version: 1 as const,
  mcp: [{ id: "calendar", label: "本人日历", transport: "remote" as const }],
  tools: ["listEvents", "listRooms"].map((name) => ({
    name,
    id: name,
    binding: "calendar",
  })),
  chatTools: ["listEvents", "listRooms"],
};
function candidate(origin: string) {
  const connection = {
    connectionId: crypto.randomUUID(),
    serviceId: crypto.randomUUID(),
    revision: 7,
    transport: "streamable-http" as const,
    status: "available" as const,
  };
  return {
    connection: {
      ...connection,
      label: "同名服务",
      hasCredential: true,
      enabled: true,
    },
    origin,
    tools: {
      list: declaration.tools.map(({ name }) => ({
        ...connection,
        id: "mcp.t" + crypto.randomUUID().replaceAll("-", "") + "@1",
        name,
        effect: "read" as const,
        description: "查看",
      })),
    },
  };
}
const first = candidate("https://team.example");
const other = candidate("https://personal.example");
const [events, rooms] = first.tools.list.map((tool) => ({
  ref: tool.name,
  revision: 7,
  toolId: tool.id,
  linkId: crypto.randomUUID(),
}));
const options = pluginReadOptionsSchema.parse({
  at,
  sidebarView: "month",
  declaration,
  candidates: [first, other],
  links: [events, rooms],
});
const item = {
  installationId: id,
  revisionId,
  version: 2,
  enabled: true,
  source: "directory" as const,
  removing: false,
  pluginId: "calendar",
  icon: null,
  packageDigest: "b".repeat(64),
  name: "日历",
  kind: "hybrid" as const,
  packageVersion: "1.0.0",
  sidebarView: "month",
  openViews: ["month"],
  unsupported: [],
  requestedPermissions: [],
  readDeclaration: declaration,
};
const second = {
  ...item,
  installationId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  pluginId: "other",
};
const catalog: PluginCatalogSnapshotV2 = {
  protocolVersion: 2,
  userId: 101,
  catalogVersion: 4,
  pinsVersion: 1,
  list: [item, second],
  pinnedIds: [],
};
const otherAt = {
  ...at,
  installationId: second.installationId,
  expectedRevisionId: second.revisionId,
};
const newTool = other.tools.list[0];
const linked = { ...events, toolId: newTool.id, linkId: crypto.randomUUID() };
type Api = Parameters<typeof createPluginBindings>[0];
function setup(overrides: Partial<Api> = {}) {
  const login = new AbortController();
  const calls: string[] = [];
  let current: PluginCatalogSnapshotV2 | null = catalog;
  let value = options;
  const client = createPluginBindings(
    {
      async listPluginReadOptions(installationId, target) {
        calls.push("read " + installationId);
        return { ...value, at: { installationId, ...target } };
      },
      async bindPluginReadTool(installationId, { pick }) {
        calls.push("bind " + installationId);
        assert.deepEqual(
          pick,
          bindingPlan(options, events.ref, newTool.id)?.pick,
        );
        value = { ...options, links: [linked] };
        return linked;
      },
      async unbindPluginReadTool(installationId, { linkId }) {
        calls.push("unbind " + installationId);
        assert.equal(linkId, events.linkId);
        value = { ...options, links: [rooms] };
        return null;
      },
      ...overrides,
    },
    login.signal,
    () => current,
    () => calls.push("notify"),
  );
  const owner = new AbortController();
  return {
    client,
    login,
    owner,
    signal: owner.signal,
    calls,
    catalog: (v: PluginCatalogSnapshotV2 | null) => {
      current = v;
    },
    options: (v: PluginReadOptions) => {
      value = v;
    },
  };
}

test("requires exact slot members when changing targets and never changes a sibling via an unbound ref", () => {
  const plan = bindingPlan(options, events.ref, newTool.id);
  assert.deepEqual(plan?.affected, [events, rooms]);
  assert.deepEqual(plan?.pick, {
    ref: events.ref,
    toolId: newTool.id,
    connectionId: other.connection.connectionId,
    expectedRevision: 7,
    expectedLinkId: events.linkId,
    expectedSlotLinkIds: [events.linkId, rooms.linkId],
  });
  const single = { ...options, links: [rooms] };
  assert.equal(bindingPlan(single, events.ref, newTool.id), undefined);
  assert.equal(bindingPlan(single, events.ref, rooms.toolId), undefined);
  assert.equal(bindingPlan(single, events.ref, null), undefined);
  assert.equal(
    bindingPlan(single, events.ref, events.toolId)?.pick?.expectedLinkId,
    null,
  );
  assert.equal(bindingPlan(options, events.ref, events.toolId), undefined);
  assert.deepEqual(bindingPlan(options, rooms.ref, null), {
    affected: [rooms],
    pick: null,
    linkId: rooms.linkId,
  });
});

test("only exposes bound sources and immediately retires the changed installation once, before readback", async () => {
  const { client, signal, calls } = setup();
  const old = await client.sources(at, signal);
  const sibling = await client.sources(otherAt, signal);
  assert.deepEqual(
    old.tools.map((t) => [t.name, t.origin, t.connectionId]),
    [events, rooms].map((l) => [
      l.ref,
      first.origin,
      first.connection.connectionId,
    ]),
  );
  assert.equal(Object.isFrozen(old.tools[0].link), true);
  assert.equal("options" in old, false);
  const view = await client.open(at, signal);
  assert.equal(old.current(), true);
  const pending = view.save(events.ref, newTool.id);
  assert.equal(old.signal.aborted, true);
  assert.equal(sibling.current(), true);
  await assert.rejects(view.save(events.ref, newTool.id));
  const next = await pending;
  assert.match(next.notice, /已绑定/);
  assert.deepEqual(next.view.options.links, [linked]);
  assert.deepEqual(calls, [
    "read " + id,
    "read " + second.installationId,
    "read " + id,
    "bind " + id,
    "notify",
    "read " + id,
  ]);
  client.invalidate();
  assert.equal(sibling.current(), false);
  assert.equal(next.view.signal.aborted, true);
});

test("unbind transmits only the original link and never revokes its peer", async () => {
  const { client, signal, calls } = setup();
  const initial = await client.open(at, signal);
  const { view, notice } = await initial.save(events.ref, null);
  assert.match(notice, /已解除/);
  assert.deepEqual(view.options.links, [rooms]);
  assert.deepEqual(calls, [
    "read " + id,
    "unbind " + id,
    "notify",
    "read " + id,
  ]);
});

test("unknown and denied writes only notify and read the same source once without inferring success", async () => {
  for (const problem of [
    new Error("private"),
    new ApiError("http", "private", new Response(null, { status: 403 })),
    new ApiError("http", "private", new Response(null, { status: 409 })),
  ]) {
    let writes = 0;
    const { client, signal, calls } = setup({
      async bindPluginReadTool() {
        writes++;
        throw problem;
      },
    });
    const firstView = await client.open(at, signal);
    const { view, notice } = await firstView.save(events.ref, newTool.id);
    assert.doesNotMatch(notice, /已绑定|private/);
    assert.deepEqual(view.options.links, options.links);
    assert.equal(writes, 1);
    assert.deepEqual(calls, ["read " + id, "notify", "read " + id]);
  }
});

test("a late replacement receipt never confirms a different live link or a partially cleared slot", async () => {
  for (const links of [
    [{ ...linked, linkId: crypto.randomUUID() }],
    [linked, rooms],
  ]) {
    const {
      client,
      signal,
      options: setOptions,
    } = setup({
      async bindPluginReadTool() {
        setOptions({ ...options, links });
        return linked;
      },
    });
    const view = await client.open(at, signal);
    assert.match((await view.save(events.ref, newTool.id)).notice, /未能确认/);
  }
});

test("withdraws old sources when a new authorized read finds fewer links or no longer matches the installation", async () => {
  const { client, signal, options: setOptions } = setup();
  const old = await client.sources(at, signal);
  setOptions({ ...options, links: [rooms] });
  const current = await client.sources(at, signal);
  assert.equal(old.signal.aborted, true);
  assert.deepEqual(
    current.tools.map((t) => t.link),
    [rooms],
  );
  setOptions({ ...options, sidebarView: "wrong" });
  await assert.rejects(client.sources(at, signal));
  assert.equal(current.signal.aborted, true);
  setOptions({
    ...options,
    declaration: { ...declaration, chatTools: ["listEvents"] },
  });
  await assert.rejects(client.sources(at, signal));
});

test("missing, disabled, removed and legacy revisions make zero requests", async () => {
  const { client, signal, calls, catalog: setCatalog } = setup();
  for (const entry of [
    { ...item, enabled: false },
    { ...item, removing: true },
    { ...item, readDeclaration: undefined },
    { ...item, revisionId: crypto.randomUUID() },
  ]) {
    setCatalog({ ...catalog, list: [entry] });
    await assert.rejects(client.open(at, signal));
  }
  setCatalog(null);
  await assert.rejects(client.open(at, signal));
  assert.deepEqual(calls, []);
});

test("expiry, cancellation, same-version catalog replacement and login loss consume stale choices without writing", async (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  for (const cause of ["timeout", "rollback", "owner", "account", "catalog"]) {
    const {
      client,
      signal,
      calls,
      owner,
      login,
      catalog: setCatalog,
    } = setup();
    const view = await client.open(at, signal);
    if (cause === "owner") owner.abort();
    if (cause === "account") login.abort();
    if (cause === "timeout") now += 15000;
    if (cause === "rollback") now--;
    if (cause === "catalog") setCatalog({ ...catalog });
    assert.equal(view.current(), false);
    await assert.rejects(view.save(events.ref, null));
    assert.deepEqual(calls, ["read " + id]);
  }
});

test("cancelling a dispatched change notifies once but never reads it as a different login", async () => {
  const pending = Promise.withResolvers<PluginReadLink>();
  const { client, signal, owner, calls } = setup({
    async bindPluginReadTool() {
      return pending.promise;
    },
  });
  const view = await client.open(at, signal);
  const result = view.save(events.ref, newTool.id);
  owner.abort();
  pending.resolve(linked);
  await assert.rejects(result);
  assert.deepEqual(calls, ["read " + id, "notify"]);
});

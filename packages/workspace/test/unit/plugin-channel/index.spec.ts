import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  validatePluginPackage,
  type PluginTaskSnapshot,
  type PluginSdkErrorCode,
} from "@best/contracts";
import {
  bindPluginChannel,
  createPluginRuntime,
  type ViewHost,
  type Link,
  type PluginRuntimeStatus,
} from "../../../src/plugin-runtime";

const operation = "math.squares";
const state: PluginTaskSnapshot = { taskId: "one", seq: 1, state: "queued" };
const call = { target: operation, input: { count: 4 } };
const turn = () => delay(0);

async function page(viewId = "main", plain = false) {
  const views = ["main", "panel"].map((id) => ({
    id,
    surface: "workspace",
    kind: "page",
    source: { type: "bundle", path: "ui/" + id + ".html" },
  }));
  const permissions = [
    "services.call",
    "tasks.observe",
    "tasks.cancel",
    "tasks.readResult",
  ].map((action) => ({ action, view: "main", target: operation }));
  const manifest = {
    schemaVersion: 1,
    id: "channel",
    name: "验证",
    packageVersion: "1.0.0",
    sdkMajor: 1,
    views,
    entrypoints: { sidebar: { view: "main" }, chat: { panels: ["panel"] } },
    ...(!plain && {
      hostedOperations: [{ target: operation }],
      permissions: [
        ...permissions,
        { view: "main", action: "views.open", target: "panel" },
        { view: "panel", action: "tasks.observe", target: operation },
      ],
    }),
  };
  const input = Object.entries({
    "plugin.json": JSON.stringify(manifest),
    "ui/main.html": "<p>main</p>",
    "ui/panel.html": "<p>panel</p>",
  }).map(([path, source]) => ({
    path,
    kind: "file" as const,
    bytes: Buffer.from(source),
  }));
  const pack = await validatePluginPackage(input);
  const target = {
    userId: 123,
    installationId: crypto.randomUUID(),
    version: 1,
    revisionId: crypto.randomUUID(),
    viewId,
    packageDigest: pack.digest,
  };
  const resources = {
    ...target,
    files: input.map(({ path, bytes }) => ({
      path,
      base64: bytes.toString("base64"),
    })),
  };
  const origin = new AbortController();
  const runtime = await createPluginRuntime({
    target,
    resources,
    signal: origin.signal,
  });
  return { runtime, target, origin };
}
type Page = Awaited<ReturnType<typeof page>>;
class Failure extends Error {
  code: PluginSdkErrorCode = "DENIED";
}
function fixture({ runtime, target, origin }: Page) {
  const lease = new AbortController();
  const statuses: PluginRuntimeStatus[] = [];
  const sent: Parameters<Link["send"]>[0][] = [];
  const data = {
    active: true,
    approved: false,
    opens: 0,
    creates: 0,
    stops: 0,
    gets: 0,
    bindings: 0,
    closed: 0,
    disconnected: 0,
    unsubscribed: 0,
    off: 0,
    notice: 0,
    signal: undefined as AbortSignal | undefined,
  };
  let receive: (value: unknown) => void,
    lose: () => void,
    emit: (s: PluginTaskSnapshot) => void;
  const link: Link = {
    send: (frame) => sent.push(frame),
    listen(fn, error) {
      receive = fn;
      lose = error;
      return () => {
        data.off++;
      };
    },
    close() {
      data.closed++;
    },
  };
  const tasks: ReturnType<ViewHost["bindTasks"]> = {
    async call(p) {
      assert.equal(p.requestId, "start");
      data.creates++;
      return state;
    },
    async lookup(p) {
      return p.requestId === "start"
        ? { status: "accepted", task: state }
        : { status: "unknown" };
    },
    async get(p) {
      data.gets++;
      if (p.taskId !== state.taskId) throw new Failure("internal");
      return state;
    },
    async cancel() {
      data.stops++;
      return { ...state, state: "cancelling" };
    },
    async readResult() {
      return { items: [{ index: 1, square: 1 }] };
    },
    subscribe(_p, callback) {
      emit = callback;
      emit({ ...state, state: "running", seq: 2 });
      return () => {
        data.unsubscribed++;
      };
    },
    disconnect() {
      data.disconnected++;
    },
  };
  const host: ViewHost = {
    current: () => data.active,
    authorize: () => true,
    context: () => ({ theme: "dark", platform: "web", locale: "zh-CN" }),
    bindTasks(signal) {
      data.signal = signal;
      data.bindings++;
      return tasks;
    },
    taskErrorCode: (e) => (e instanceof Failure ? e.code : undefined),
    disconnected() {
      data.notice++;
    },
    async approveOpen() {
      return data.approved;
    },
    async openView() {
      data.opens++;
      return true;
    },
  };
  const session = bindPluginChannel(
    runtime,
    target,
    link,
    host,
    lease.signal,
    (status) => statuses.push(status),
  );
  function send(
    method: string,
    params: unknown = {},
    requestId = crypto.randomUUID() as string,
  ) {
    receive({ requestId, method, params });
  }
  function ready() {
    receive("best-package:" + runtime.instanceId + ":ready");
    const frame = sent[0];
    assert.ok(frame && "challenge" in frame);
    assert.match(frame.challenge, /^[a-f0-9]{32}$/);
    return frame.challenge;
  }
  function connect() {
    const challenge = ready();
    send("connect", { sdkMajor: 1, challenge }, "first");
    assert.deepEqual(statuses, ["ready"]);
    assert.deepEqual(sent[1], { requestId: "first", ok: true, data: null });
    return challenge;
  }
  return {
    session,
    lease,
    origin,
    host,
    tasks,
    data,
    sent,
    statuses,
    send,
    connect,
    ready,
    raw: (q: unknown) => receive(q),
    lose: () => lose(),
    emit: (s: PluginTaskSnapshot) => emit(s),
  };
}

test("only an original, unused SDK projection can bind the selected view", async () => {
  const p = await page();
  assert.equal(p.runtime.sdk, true);
  assert(!p.runtime.html.includes(p.target.installationId));
  assert(!p.runtime.html.includes(operation));
  const plain = await page("main", true);
  assert.equal(plain.runtime.sdk, undefined);
  for (const invalid of [
    plain,
    { ...p, runtime: { ...p.runtime } },
    { ...p, target: { ...p.target, viewId: "panel" } },
  ]) {
    const f = fixture(invalid);
    assert.deepEqual(f.statuses, ["blocked"]);
    assert.equal(f.data.closed, 1);
  }
  const good = await page();
  const f = fixture(good);
  f.connect();
  assert.equal(fixture(good).data.closed, 1);
  f.session.close("reload");
  f.session.close("close");
  assert.equal(f.data.closed, 1);
  assert.equal(f.data.off, 1);
  assert.equal(f.data.disconnected, 1);
  assert.equal(f.data.signal?.aborted, true);
});
test("a challenge expires on navigation and cannot be replayed on the same or another port", async () => {
  const original = fixture(await page());
  const old = original.connect();
  original.send("connect", { sdkMajor: 1, challenge: old });
  assert.equal(original.data.closed, 1);
  for (const bad of [
    { sdkMajor: 1, challenge: old },
    { sdkMajor: 2 },
    { sdkMajor: 1, viewId: "main" },
  ]) {
    const f = fixture(await page());
    const challenge = f.ready();
    assert.notEqual(challenge, old);
    f.send("connect", { challenge, ...bad });
    assert.equal(f.data.bindings, 0);
    assert.deepEqual(f.statuses, ["blocked"]);
  }
});
test("refuses calls before ready, wrong ready tags, arbitrary directions, extra identity and unlisted methods", async () => {
  const early = fixture(await page());
  early.send("services.call", call);
  assert.equal(early.data.closed, 1);
  const wrong = fixture(await page());
  wrong.raw("best-package:wrong:ready");
  assert.equal(wrong.data.closed, 1);
  for (const forged of [
    { event: "task.updated", subscriptionId: "x", data: state },
    { requestId: "x", ok: true, data: state },
    { requestId: "x", method: "context.get", params: { userId: 101 } },
    { requestId: "x", method: "services.start", params: { target: "reader" } },
    {
      requestId: "x",
      method: "views.open",
      params: { target: "https://elsewhere.invalid" },
    },
    { requestId: "x", method: "context.get", params: new Map() },
  ]) {
    const f = fixture(await page());
    f.connect();
    f.raw(forged);
    assert.equal(f.data.closed, 1);
    assert.equal(f.sent.length, 2);
  }
});
test("projects only approved view capabilities and checks the resumed task before exposing its id", async () => {
  const f = fixture(await page("panel"));
  f.connect();
  f.host.context = () => ({
    locale: "zh-CN",
    theme: "dark",
    platform: "web",
    taskId: "one",
  });
  f.send("context.get", {}, "ctx");
  f.send("services.call", call, "start");
  await turn();
  assert.deepEqual(f.sent.slice(2), [
    {
      requestId: "start",
      ok: false,
      error: { code: "DENIED", message: "未获准执行此操作" },
    },
    {
      requestId: "ctx",
      ok: true,
      data: {
        locale: "zh-CN",
        theme: "dark",
        platform: "web",
        viewId: "panel",
        taskId: "one",
        capabilities: [{ action: "tasks.observe", target: operation }],
      },
    },
  ]);
  assert.equal(f.data.gets, 1);
  assert.equal(f.data.creates, 0);
  f.lease.abort();
});
test("checks approvals at dispatch and delivery, denies file methods and does not leak exceptions", async () => {
  const f = fixture(await page());
  f.connect();
  f.send("files.selectRead", { target: "pair" });
  f.send("services.call", {
    target: "reader.compare",
    input: { fileGroupRef: "ref" },
  });
  f.send("tasks.get", { taskId: "foreign" });
  f.send("views.open", { target: "other" });
  f.send("views.open", { target: "panel" });
  await turn();
  assert.equal(f.data.opens, 0);
  assert(!JSON.stringify(f.sent).includes("internal"));
  assert.deepEqual(
    f.sent.flatMap((v) => ("ok" in v && !v.ok ? [v.error.code] : [])),
    ["UNSUPPORTED", "UNSUPPORTED", "DENIED", "DENIED"],
  );
  f.data.approved = true;
  f.send("views.open", { target: "panel" });
  await turn();
  assert.equal(f.data.opens, 1);
  f.host.approveOpen = async () => {
    f.host.authorize = () => false;
    return true;
  };
  f.send("views.open", { target: "panel" });
  await turn();
  assert.equal(f.data.opens, 1);
  f.session.close("close");
});
test("one request id cannot repeat an effect or replace its validated input", async () => {
  const f = fixture(await page());
  f.connect();
  f.send("services.call", call, "start");
  f.send("services.call", { input: call.input, target: operation }, "start");
  await turn();
  f.send("services.call", call, "start");
  f.send("services.call", { ...call, input: { count: 5 } }, "start");
  const result = f.sent.at(-1);
  assert.ok(
    result && "ok" in result && !result.ok && result.error.code === "CONFLICT",
  );
  assert.equal(f.data.creates, 1);
  f.send("tasks.lookup", { target: operation, requestId: "start" }, "receipt");
  f.send("tasks.cancel", { taskId: "one" }, "stop");
  await turn();
  assert.equal(f.data.stops, 1);
  assert.ok(f.sent.some((s) => "ok" in s && s.ok && s.requestId === "receipt"));
  f.send("disconnect");
  assert.equal(f.data.notice, 1);
  assert.equal(f.data.disconnected, 1);
});
test("subscription ack precedes updates, collapses bursts and drops other tasks, stale sequence and detached callbacks", async () => {
  const f = fixture(await page());
  f.connect();
  f.send("tasks.subscribe", { taskId: "one", after: 1 }, "watch");
  assert.deepEqual(f.sent.at(-1), { requestId: "watch", ok: true, data: null });
  for (let seq = 3; seq <= 200; seq++)
    f.emit({ ...state, state: "running", seq });
  f.emit({ ...state, seq: 201, taskId: "other" });
  await delay(55);
  assert.deepEqual(f.sent.at(-1), {
    event: "task.updated",
    subscriptionId: "watch",
    data: { ...state, state: "running", seq: 200 },
  });
  f.emit({ ...state, seq: 3 });
  f.emit({ ...state, state: "running", seq: 201 });
  f.send("tasks.unsubscribe", { subscriptionId: "watch" });
  f.send("tasks.unsubscribe", { subscriptionId: "watch" });
  f.emit({ ...state, state: "running", seq: 202 });
  await delay(55);
  assert.equal(f.sent.filter((s) => "event" in s).length, 1);
  f.lose();
  assert.equal(f.data.unsubscribed, 1);
  assert.equal(f.data.closed, 1);
});
test("abort, revocation and lease changes invalidate in-flight calls, queued updates and late results", async () => {
  for (const action of ["abort", "revoke", "lease", "permission"]) {
    const f = fixture(await page());
    f.connect();
    const done = Promise.withResolvers<PluginTaskSnapshot>();
    f.tasks.get = () => done.promise;
    f.send("tasks.subscribe", { taskId: "one", after: 1 });
    f.send("tasks.get", { taskId: "one" });
    const count = f.sent.length;
    if (action === "abort") f.origin.abort();
    if (action === "revoke") f.data.active = false;
    if (action === "lease") f.lease.abort();
    if (action === "permission") f.host.authorize = () => false;
    done.resolve(state);
    await delay(50);
    assert.equal(f.sent.length, count);
    assert.equal(f.data.disconnected, 1);
    assert.equal(f.data.unsubscribed, 1);
  }
});
test("rejects an unexpected page size and closes on rate overflow", async () => {
  const f = fixture(await page());
  f.connect();
  f.tasks.readResult = async () => ({
    items: [
      { index: 1, square: 1 },
      { index: 2, square: 4 },
    ],
  });
  f.send("tasks.readResult", { taskId: "one", limit: 1 });
  await turn();
  assert.equal(f.data.closed, 1);
  const flood = fixture(await page());
  flood.connect();
  for (let i = 0; i < 70; i++)
    flood.send("tasks.unsubscribe", { subscriptionId: "a" });
  assert.equal(flood.data.closed, 1);
  assert.equal(flood.data.bindings, 1);
});

test("a pending view approval cannot be duplicated or used after closing the view", async () => {
  const f = fixture(await page());
  f.connect();
  const granted = Promise.withResolvers<boolean>();
  let prompts = 0;
  f.host.approveOpen = () => {
    prompts++;
    return granted.promise;
  };
  f.send("views.open", { target: "panel" }, "open1");
  f.send("views.open", { target: "panel" }, "open2");
  await turn();
  assert.equal(prompts, 1);
  assert.deepEqual(f.sent.at(-1), {
    requestId: "open2",
    ok: true,
    data: false,
  });
  f.session.close("close");
  granted.resolve(true);
  await turn();
  assert.equal(f.data.opens, 0);
  assert.equal(f.sent.length, 3);
});

test("withholds malformed or unauthorized context and closes once on revoked task errors", async () => {
  const f = fixture(await page());
  f.connect();
  f.host.context = () => ({
    locale: "zh-CN",
    theme: "dark",
    platform: "desktop",
    taskId: "foreign",
  });
  f.send("context.get");
  await turn();
  const denied = f.sent.at(-1);
  assert.ok(
    denied && "ok" in denied && !denied.ok && denied.error.code === "DENIED",
  );
  assert(!JSON.stringify(f.sent).includes("foreign"));
  f.tasks.get = async () => {
    const err = new Failure("private");
    err.code = "ACCESS_REVOKED";
    throw err;
  };
  f.send("tasks.get", { taskId: "one" });
  await turn();
  assert.equal(f.data.closed, 1);
  assert(!JSON.stringify(f.sent).includes("private"));
});

test("a subscription cannot outlive approval, even with a queued newer snapshot", async () => {
  const f = fixture(await page());
  f.connect();
  f.send("tasks.subscribe", { taskId: "one", after: 1 }, "watch");
  f.host.authorize = () => false;
  await delay(55);
  assert.equal(f.data.unsubscribed, 1);
  assert.equal(f.data.disconnected, 1);
  assert.equal(
    f.sent.some((frame) => "event" in frame),
    false,
  );
});

test("saturating the in-flight limit does not allocate a seventeenth task wait", async () => {
  const f = fixture(await page());
  f.connect();
  const result = Promise.withResolvers<PluginTaskSnapshot>();
  let calls = 0;
  f.tasks.get = () => {
    calls++;
    return result.promise;
  };
  for (let i = 0; i < 17; i++) f.send("tasks.get", { taskId: "one" });
  assert.equal(calls, 16);
  const response = f.sent.at(-1);
  assert.ok(
    response &&
      "ok" in response &&
      !response.ok &&
      response.error.code === "NOT_READY",
  );
  f.lease.abort();
  result.resolve(state);
  await turn();
  assert.equal(f.sent.length, 3);
});

test("handshake and in-flight deadlines abort the view, late answers cannot reopen it", async (t) => {
  const first = await page(),
    second = await page();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = fixture(first);
  const challenge = pending.ready();
  t.mock.timers.tick(10000);
  pending.send("connect", { sdkMajor: 1, challenge });
  assert.deepEqual(pending.statuses, ["timeout"]);
  assert.equal(pending.data.bindings, 0);
  const f = fixture(second);
  f.connect();
  const result = Promise.withResolvers<PluginTaskSnapshot>();
  f.tasks.call = () => result.promise;
  f.send("services.call", call, "start");
  t.mock.timers.tick(59999);
  assert.equal(f.data.signal?.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(f.data.signal?.aborted, true);
  assert.deepEqual(f.statuses, ["ready", "timeout"]);
  result.resolve(state);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.sent.length, 2);
  assert.equal(f.data.disconnected, 1);
});

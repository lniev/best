import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  canUpdatePluginTask,
  pluginPackageSummary,
  validatePluginPackage,
  type PluginTaskSnapshot,
} from "@best/contracts";
import {
  createSquaresAdapter,
  createTaskHost,
  type VerifiedAnchor,
} from "../../../src/plugin-tasks";
import {
  anchor,
  binding,
  call,
  fixture,
  gate,
  scope,
  storage,
  target,
  waitFor,
} from "./fixture";

test("one accepted command across concurrent views, no repeat confirmation, conflicting input and distinct intents", async () => {
  const before = gate(),
    entered = gate();
  let approved = 0,
    started = 0;
  const f = fixture({
    async approveCall() {
      approved++;
      entered.resolve();
      await before.promise;
      return true;
    },
    squares: (n, job) => {
      started++;
      return createSquaresAdapter()(n, job);
    },
  });
  const h = await f.open(),
    a = h.bind(binding()),
    b = h.bind(binding());
  const work = Array.from({ length: 64 }, (_, i) => (i % 2 ? b : a).call(call));
  await entered.promise;
  assert.deepEqual(
    await b.lookup({ requestId: call.requestId, target: call.target }),
    { status: "unknown" },
  );
  await assert.rejects(a.call({ ...call, input: { count: 5 } }), {
    code: "CONFLICT",
  });
  await assert.rejects(a.call({ ...call, requestId: "other" }), {
    code: "CONFLICT",
  });
  before.resolve();
  const snapshots = await Promise.all(work);
  assert.equal(new Set(snapshots.map((s) => s.taskId)).size, 1);
  await waitFor(h, "succeeded");
  assert.equal(approved, 1);
  assert.equal(started, 1);
  assert.equal((await b.call(call)).state, "succeeded");
  await assert.rejects(a.call({ ...call, input: { count: 6 } }), {
    code: "CONFLICT",
  });
  assert.equal(f.records.size, 1);
  h.dispose();
  await h.settled();
});

test("closing during approval cancels admission, rejects joiners and records a definite refusal", async () => {
  const entered = gate(),
    allow = gate<boolean>();
  const f = fixture({
    approveCall: () => {
      entered.resolve();
      return allow.promise;
    },
  });
  const h = await f.open(),
    a = h.bind(binding()),
    b = h.bind(binding());
  const first = a.call(call);
  await entered.promise;
  const second = b.call(call);
  await turn();
  a.disconnect();
  a.disconnect();
  await Promise.all([
    assert.rejects(first, { code: "DISCONNECTED" }),
    assert.rejects(second),
  ]);
  allow.resolve(true);
  assert.deepEqual(await b.lookup(call), { status: "not_accepted" });
  await assert.rejects(b.call(call), { code: "CANCELLED" });
  assert.equal(h.list().length, 0);
  assert.equal(f.items.size, 0);
  h.dispose();
});

test("commit beats a lost acknowledgement and the final panel. Reconnect, get actual pages and expire without replay", async () => {
  const saved = gate(),
    ack = gate();
  let runs = 0;
  const f = fixture({
    squares: (n, j) => {
      runs++;
      return createSquaresAdapter()(n, j);
    },
  });
  const commit = f.store.commit;
  f.store.commit = async (c, s) => {
    await commit(c, s);
    if (c.kind === "create") {
      saved.resolve();
      await ack.promise;
    }
  };
  const h = await f.open(),
    v = h.bind(binding());
  const input = { ...call, input: { count: 10000 } };
  const first = v.call(input);
  await saved.promise;
  v.disconnect();
  ack.resolve();
  await assert.rejects(first, { code: "DISCONNECTED" });
  const last = await waitFor(h, "succeeded");
  const { taskId } = last;
  const w = h.bind(binding({ resumeTaskId: taskId }));
  assert.deepEqual(await w.lookup(call), { status: "accepted", task: last });
  assert.equal((await w.call(input)).taskId, taskId);
  assert.equal(await w.get({ taskId }), last);
  assert.equal(h.list(), h.list());
  assert.equal(h.list()[0].anchor, undefined);
  assert(!JSON.stringify(h.list()).includes('"items"'));
  let cursor: string | undefined;
  let count = 0;
  do {
    const page = await w.readResult({ taskId, cursor, limit: 100 });
    assert.equal(page.items.length, 100);
    for (const item of page.items) {
      assert.equal(item.index, ++count);
      assert.equal(item.square, count ** 2);
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(count, 10000);
  assert.equal(runs, 1);
  await h.clearResult(taskId);
  const expired = await w.get({ taskId });
  assert(canUpdatePluginTask(last, expired));
  await assert.rejects(w.readResult({ taskId }), { code: "RESULT_EXPIRED" });
  assert.equal(f.items.size, 0);
  assert.equal((await w.call(input)).seq, expired.seq);
  assert.equal(runs, 1);
  h.dispose();
});

test("explicit trusted chat anchor stored as ids only, never inherited from another view or a forged object", async () => {
  let checks = 0;
  const f = fixture({
    async verifyAnchor() {
      return ++checks <= 2;
    },
  });
  const h = await f.open(),
    panel = { ...target, viewId: "panel" };
  assert.throws(
    () => h.bind(binding({ target: panel, origin: anchor as VerifiedAnchor })),
    { code: "DENIED" },
  );
  const proof = await h.anchor(anchor, new AbortController().signal);
  assert.throws(() => h.bind(binding({ origin: proof })), { code: "DENIED" });
  const v = h.bind(binding({ target: panel, origin: proof }));
  assert.throws(() => h.bind(binding({ target: panel, origin: proof })), {
    code: "DENIED",
  });
  const task = await v.call(call);
  assert.equal(checks, 2);
  assert.deepEqual(h.list()[0].anchor, anchor);
  const other = h.bind(binding());
  assert.equal((await other.call(call)).taskId, task.taskId);
  assert.equal(h.list().length, 1);
  await other.call({ ...call, requestId: "new" });
  assert.equal(h.list()[0].anchor, undefined);
  await waitFor(h, "succeeded", task.taskId);
  assert.deepEqual(Object.keys(h.list()[1].anchor!).sort(), [
    "conversationId",
    "messageId",
  ]);
  assert(!JSON.stringify(task).includes(anchor.messageId));
  h.dispose();
  await h.settled();
});

test("no registration, script denial, file reservation, untrusted fields or mismatched binding starts work", async () => {
  const f = fixture({ squares: undefined }),
    h = await f.open();
  const v = h.bind(binding());
  await assert.rejects(v.call(call), { code: "UNSUPPORTED" });
  await assert.rejects(
    v.call({
      target: "reader.compare",
      requestId: "ref",
      input: { fileGroupRef: "x" },
    }),
    { code: "UNSUPPORTED" },
  );
  await assert.rejects(v.call({ ...call, input: { count: 0 } }), {
    code: "INVALID_REQUEST",
  });
  await assert.rejects(
    v.call({
      ...call,
      input: { count: 16, allow: true },
    } as unknown as typeof call),
    { code: "INVALID_REQUEST" },
  );
  for (const diff of [
    { installationId: crypto.randomUUID() },
    { userId: 505 },
    { revisionId: crypto.randomUUID() },
    { version: 2 },
    { packageDigest: "b".repeat(64) },
    { viewId: "progress" },
  ])
    assert.throws(() => h.bind(binding({ target: { ...target, ...diff } })), {
      code: "STALE_CONTEXT",
    });
  assert.equal(h.list().length, 0);
  h.dispose();
  const denied = fixture({ approveCall: async () => false }),
    host = await denied.open();
  await assert.rejects(host.bind(binding()).call(call), { code: "DENIED" });
  assert.equal(host.list().length, 0);
  host.dispose();
});

test("no inherited abilities across views or accounts, cursors tied to a single task and protected during async reads", async () => {
  const f = fixture(),
    h = await f.open(),
    a = h.bind(binding());
  const w = h.bind(binding({ target: { ...target, viewId: "observer" } }));
  const x = await a.call(call),
    y = await a.call({ ...call, requestId: "two" });
  await waitFor(h, "succeeded", x.taskId);
  await waitFor(h, "succeeded", y.taskId);
  assert.equal((await w.get(x)).state, "succeeded");
  await assert.rejects(w.call(call), { code: "DENIED" });
  await assert.rejects(w.cancel(x), { code: "DENIED" });
  await assert.rejects(w.readResult(x), { code: "DENIED" });
  const { nextCursor: cursor } = await a.readResult({
    taskId: x.taskId,
    limit: 3,
  });
  await assert.rejects(a.readResult({ taskId: y.taskId, cursor }), {
    code: "INVALID_REQUEST",
  });
  await assert.rejects(a.readResult({ taskId: x.taskId, limit: 101 }), {
    code: "INVALID_REQUEST",
  });
  const hold = gate(),
    read = f.store.read;
  f.store.read = async (...args) => {
    const items = await read(...args);
    await hold.promise;
    return items;
  };
  const late = a.readResult({ taskId: x.taskId, cursor });
  await h.clearResult(x.taskId);
  hold.resolve();
  await assert.rejects(late, { code: "RESULT_EXPIRED" });
  f.login.abort();
  await h.settled();
  assert.equal(f.records.size, 0);
  assert.equal(f.items.size, 0);
  await assert.rejects(w.get(y), { code: "DISCONNECTED" });
  for (const diff of [
    { userId: 2 },
    { deviceScope: "elsewhere" },
    { loginScope: "another" },
  ]) {
    await assert.rejects(
      createTaskHost(fixture().deps, storage({ ...scope, ...diff }).store),
      { code: "NOT_READY" },
    );
  }
});

test("registration after an observation gap catches up once, follows monotonic updates and detaches synchronously", async () => {
  const f = fixture({
    squares: createSquaresAdapter({ batchSize: 2, confirmAfter: 5 }),
  });
  const h = await f.open(),
    a = h.bind(binding());
  const first = await a.call(call),
    { taskId } = first;
  const waiting = await waitFor(h, "waiting_user");
  const updates: PluginTaskSnapshot[] = [];
  const detach = a.subscribe({ taskId, after: first.seq }, (s) =>
    updates.push(s),
  );
  await turn();
  assert.deepEqual(updates, [waiting]);
  assert(waiting.seq > first.seq + 1);
  assert.equal(waiting.progress?.completed, 5);
  const prompt = h.list()[0].prompt!;
  await assert.rejects(h.decide(taskId, "wrong", true), { code: "DENIED" });
  await h.decide(taskId, prompt.id, true);
  await assert.rejects(h.decide(taskId, prompt.id, true), { code: "DENIED" });
  await waitFor(h, "succeeded");
  assert.equal(updates.at(-1)?.state, "succeeded");
  assert(updates.every((s, i) => !i || canUpdatePluginTask(updates[i - 1], s)));
  detach();
  detach();
  await h.clearResult(taskId);
  assert.equal(updates.at(-1)?.state, "succeeded");
  h.dispose();
});

test("validated hybrid package, same view in both entrypoints, separate trusted intent and a declaration without a grant", async () => {
  const pack = {
    schemaVersion: 1,
    id: "same-panel",
    name: "核对",
    packageVersion: "1.0.0",
    sdkMajor: 1,
    hostedOperations: [{ target: call.target, progressView: "progress" }],
    entrypoints: {
      sidebar: { view: "main" },
      chat: { panels: ["main"], cards: ["progress"] },
    },
    views: [
      {
        id: "main",
        surface: "workspace",
        kind: "page",
        source: { type: "bundle", path: "ui/index.html" },
      },
      {
        id: "progress",
        surface: "message",
        kind: "declarative",
        component: "taskCard",
        openView: "main",
      },
    ],
    permissions: [
      { view: "main", action: "services.call", target: call.target },
      { view: "main", action: "tasks.observe", target: call.target },
      { view: "progress", action: "views.open", target: "main" },
    ],
  };
  const preview = await validatePluginPackage([
    {
      path: "plugin.json",
      kind: "file",
      bytes: new TextEncoder().encode(JSON.stringify(pack)),
    },
    {
      path: "ui/index.html",
      kind: "file",
      bytes: new TextEncoder().encode("<p>示例</p>"),
    },
  ]);
  const f = fixture(),
    item = f.data.list[0];
  assert("packageDigest" in item);
  Object.assign(item, pluginPackageSummary(preview), {
    packageDigest: preview.digest,
    pluginId: pack.id,
  });
  const page = { ...target, packageDigest: preview.digest };
  const h = await f.open();
  const standalone = h.bind(binding({ target: page }));
  const first = await standalone.call(call);
  const source = await h.anchor(anchor, new AbortController().signal);
  const chat = h.bind(binding({ target: page, origin: source }));
  const second = await chat.call({ ...call, requestId: "in-chat" });
  await waitFor(h, "succeeded", second.taskId);
  assert.deepEqual(h.list()[0].anchor, anchor);
  assert.equal(h.list()[1].anchor, undefined);
  await assert.rejects(chat.readResult(first), { code: "DENIED" });
  await assert.rejects(standalone.cancel(second), { code: "DENIED" });
  delete item.sdk;
  assert.equal(h.list().length, 0);
  assert.throws(() => h.bind(binding({ target: page })), {
    code: "STALE_CONTEXT",
  });
  h.dispose();
});

test("same identity is insufficient after loss of the current login, task subscription or individual permission", async () => {
  let read = true;
  const f = fixture({
    authorize: (_t, a) => a.action !== "tasks.observe" || read,
  });
  const h = await f.open(),
    v = h.bind(binding());
  const task = await v.call(call);
  let delivered = 0;
  v.subscribe({ taskId: task.taskId, after: 0 }, () => delivered++);
  read = false;
  await turn();
  assert.equal(delivered, 0);
  await assert.rejects(v.lookup(call), { code: "DENIED" });
  assert.deepEqual(h.list(), []);
  read = true;
  await waitFor(h, "succeeded");
  assert.equal(delivered, 0);
  f.login.abort();
  assert.equal(h.list().length, 0);
  await h.settled();
});

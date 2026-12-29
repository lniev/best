import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  createTaskHost,
  TaskError,
  type CommitHooks,
  type TaskRecord,
} from "../../../src/plugin-tasks";
import {
  createTaskAdmission,
  type TaskAdmission,
} from "../../../src/plugin-tasks/admission";
import { journal, receiptLimit } from "../../../src/plugin-tasks/journal";
import {
  anchor,
  binding,
  call,
  fixture,
  gate,
  target,
  waitFor,
} from "./fixture";

test("restore committed receipts and pages, interrupt abandoned executions, never replay them", async () => {
  const f = fixture(),
    h = await f.open(),
    v = h.bind(binding());
  const first = await v.call(call);
  await waitFor(h, "succeeded");
  const [r] = f.records.values();
  assert("snapshot" in r);
  const saved = structuredClone(r);
  const copy = fixture({
    approveCall: async () => {
      throw Error("unexpected");
    },
  });
  copy.records.set(saved.key, saved);
  copy.items.set(first.taskId, structuredClone(f.items.get(first.taskId)!));
  const orphanKey = await copy.store.tag("orphan");
  copy.records.set(orphanKey, {
    ...saved,
    key: orphanKey,
    snapshot: { taskId: "orphan", seq: 7, state: "waiting_user" },
  });
  h.dispose();
  await h.settled();
  const restored = await copy.open(),
    fresh = restored.bind(binding());
  assert.deepEqual(await fresh.get({ taskId: "orphan" }), {
    taskId: "orphan",
    seq: 8,
    state: "interrupted",
  });
  assert.equal((await fresh.call(call)).taskId, first.taskId);
  assert.equal((await fresh.readResult(first)).items.at(-1)?.square, 256);
  assert.equal(copy.changes.length, 1);
  await restored.clearResult(first.taskId);
  assert.equal(copy.items.size, 0);
  assert.equal(copy.records.size, 2);
  restored.dispose();
});

test("ambiguous storage failure seals the session without publishing or dispatching; cold recovery reconciles the original key", async () => {
  const f = fixture(),
    saved = f.store.commit;
  let starts = 0;
  f.deps.squares = async () => {
    starts++;
    return [];
  };
  f.store.commit = async (c, s) => {
    await saved(c, s);
    if (c.kind === "create") throw Error("lost confirmation");
  };
  const h = await f.open(),
    v = h.bind(binding());
  await assert.rejects(v.call(call), { code: "DISCONNECTED" });
  assert.equal(starts, 0);
  assert.equal(h.list().length, 0);
  await assert.rejects(h.settled(), { code: "NOT_READY" });
  await assert.rejects(v.lookup(call), { code: "DISCONNECTED" });
  assert.equal(f.records.size, 1);
  const next = fixture();
  for (const [key, row] of f.records)
    next.records.set(key, structuredClone(row));
  const restored = await next.open();
  const response = await restored.bind(binding()).lookup(call);
  assert.equal(response.status, "accepted");
  assert.equal(response.task.state, "interrupted");
  h.dispose();
  restored.dispose();
});

test("aborted storage transaction produces a definitive negative receipt only after rollback", async () => {
  const f = fixture(),
    before = gate(),
    resume = gate();
  const commit = f.store.commit;
  f.store.commit = async (c, s) => {
    if (c.kind === "create" && "snapshot" in c.value) {
      before.resolve();
      await resume.promise;
    }
    return commit(c, s);
  };
  const h = await f.open(),
    a = h.bind(binding()),
    b = h.bind(binding());
  const job = a.call(call);
  await before.promise;
  a.disconnect();
  assert.equal((await b.lookup(call)).status, "unknown");
  resume.resolve();
  await assert.rejects(job, { code: "CANCELLED" });
  assert.equal((await b.lookup(call)).status, "not_accepted");
  assert.equal(h.list().length, 0);
  h.dispose();
});

test("a concurrent revocation erases an irrevocably committed task before the acknowledgement and fences execution", async () => {
  const f = fixture(),
    before = gate(),
    resume = gate();
  let starts = 0;
  const commit = f.store.commit;
  f.deps.squares = async () => {
    starts++;
    return [];
  };
  f.store.commit = async (c, s) => {
    await commit(c, s);
    if (c.kind === "create") {
      before.resolve();
      await resume.promise;
    }
  };
  const h = await f.open(),
    v = h.bind(binding());
  const job = v.call(call);
  await before.promise;
  h.revoke(target.installationId);
  resume.resolve();
  await assert.rejects(job, { code: "DISCONNECTED" });
  await h.settled();
  assert.equal(starts, 0);
  assert.equal(h.list().length, 0);
  const [receipt] = f.records.values();
  assert("status" in receipt && receipt.status === "revoked");
  h.dispose();
});

test("new installation versions cannot revive a revoked receipt; an actual new revision has a new namespace", async () => {
  const f = fixture(),
    h = await f.open(),
    v = h.bind(binding());
  const task = await v.call(call);
  await waitFor(h, "succeeded");
  const item = f.data.list[0];
  assert("revisionId" in item);
  item.enabled = false;
  item.version++;
  f.data.catalogVersion++;
  await h.refresh();
  assert.equal(f.items.size, 0);
  item.enabled = true;
  item.version++;
  f.data.catalogVersion++;
  await h.refresh();
  const v2 = h.bind(binding({ target: { ...target, version: item.version } }));
  await assert.rejects(v2.call(call), { code: "ACCESS_REVOKED" });
  await assert.rejects(v2.lookup(call), { code: "ACCESS_REVOKED" });
  await assert.rejects(v2.get(task), { code: "DENIED" });
  await v2.call({ ...call, requestId: "second" });
  await waitFor(h, "succeeded");
  item.version++;
  item.revisionId = crypto.randomUUID();
  f.data.catalogVersion++;
  await h.refresh();
  const v3 = h.bind(
    binding({
      target: { ...target, version: item.version, revisionId: item.revisionId },
    }),
  );
  assert.deepEqual(await v3.lookup(call), { status: "unknown" });
  assert.notEqual((await v3.call(call)).taskId, task.taskId);
  await waitFor(h, "succeeded");
  h.dispose();
  await h.settled();
});

test("a card needs a currently granted card-to-panel link as well as a trusted message", async () => {
  let open = true;
  const f = fixture({
    authorize: (t, c) =>
      c.action !== "views.open" ||
      (open && t.viewId === "progress" && c.target === "panel"),
  });
  const h = await f.open();
  const origin = await h.anchor(anchor, new AbortController().signal);
  const p = { ...target, viewId: "panel" };
  const v = h.bind(binding({ target: p, origin }));
  const { taskId } = await v.call(call);
  await waitFor(h, "succeeded");
  assert.deepEqual(h.list()[0].anchor, anchor);
  open = false;
  assert.equal(h.list()[0].anchor, undefined);
  const proof = await h.anchor(anchor, new AbortController().signal);
  assert.throws(
    () => h.bind(binding({ target: p, origin: proof, resumeTaskId: taskId })),
    { code: "DENIED" },
  );
  open = true;
  const resumed = h.bind(
    binding({ target: p, origin: proof, resumeTaskId: taskId }),
  );
  await assert.rejects(resumed.call({ ...call, requestId: "new" }), {
    code: "DENIED",
  });
  assert.equal((await resumed.get({ taskId })).taskId, taskId);
  h.dispose();
});

test("a valid anchor at open cannot substitute for deleted message access at submission", async () => {
  let present = true;
  const f = fixture({ verifyAnchor: async () => present });
  const h = await f.open();
  const proof = await h.anchor(anchor, new AbortController().signal);
  const v = h.bind(
    binding({ target: { ...target, viewId: "panel" }, origin: proof }),
  );
  present = false;
  await assert.rejects(v.call(call), { code: "DENIED" });
  assert.equal(h.list().length, 0);
  h.dispose();
});

test("a page cannot turn an unverified record or a malformed result into an authorized success", async () => {
  const f = fixture(),
    h = await f.open(),
    v = h.bind(binding());
  const result = await v.call(call);
  await waitFor(h, "succeeded");
  f.store.read = async () => [{ index: 1, square: 2 }];
  await assert.rejects(v.readResult(result), { code: "NOT_READY" });
  const [saved] = f.records.values();
  assert("snapshot" in saved);
  const copy = fixture();
  copy.records.set(saved.key, {
    ...saved,
    target: { ...saved.target, userId: 5 },
  });
  await assert.rejects(createTaskHost(copy.deps, copy.store), {
    code: "NOT_READY",
  });
  h.dispose();
  await turn();
});

test("releasing a writer for a same-login reload retains results, but actual sign-out purges the partition", async () => {
  const f = fixture(),
    h = await f.open(),
    v = h.bind(binding());
  const task = await v.call(call);
  const saved = await waitFor(h, "succeeded");
  f.login.abort("best:plugin-tasks:release");
  await h.settled();
  assert.equal(h.list().length, 0);
  await assert.rejects(v.get(task), { code: "DISCONNECTED" });
  assert.equal(f.records.size, 1);
  assert.equal(f.items.size, 1);
  const replacement = fixture();
  const restored = await createTaskHost(replacement.deps, f.store);
  const next = restored.bind(binding({ resumeTaskId: task.taskId }));
  assert.deepEqual(await next.call(call), saved);
  assert.equal((await next.readResult(task)).items.length, call.input.count);
  replacement.login.abort();
  await restored.settled();
  assert.equal(f.items.size, 0);
  assert.equal(f.records.size, 0);
});

async function admissionFixture() {
  const f = fixture();
  const events: string[] = [];
  const db = journal(
    f.store,
    f.deps.identity,
    () => events.push("publish"),
    () => events.push("fault"),
  );
  await db.load();
  const view = new AbortController();
  const record: TaskRecord = {
    key: "a".repeat(64),
    fingerprint: "b".repeat(64),
    createdAt: 1,
    target,
    snapshot: { taskId: "first", state: "queued", seq: 1 },
  };
  const job = {
    async stop() {
      events.push("stop");
      return { state: "closed" } as const;
    },
  };
  const options: TaskAdmission<typeof job> = {
    record,
    requestId: "request",
    pending: view.signal,
    authority: f.login.signal,
    checkPending: () => !view.signal.aborted,
    checkAuthority: () => !f.login.signal.aborted,
    reservation: {
      commit({ taskId, requestId }) {
        events.push(taskId + "/" + requestId);
        return job;
      },
      async rollback() {
        events.push("rollback");
      },
    },
    persist: db.createAdmission,
    dispatch(owned) {
      assert.equal(owned, job);
      assert.ok(db.tasks.has(record.snapshot.taskId));
      events.push("dispatch");
      return true;
    },
    block: db.block,
  };
  function replace(value: TaskRecord, hooks: CommitHooks) {
    const copy = structuredClone(value);
    assert.ok(!f.records.has(copy.key));
    hooks.beforeCommit();
    f.records.set(copy.key, copy);
    hooks.committed();
  }
  f.store.commitAdmission = async (value, _, hooks) => replace(value, hooks);
  return { ...f, db, events, options, view, replace, record };
}

test("admission publishes only after synchronous handoff and persistence, even when the view disconnects", async () => {
  const f = await admissionFixture();
  const written = gate(),
    release = gate();
  let boundary!: CommitHooks;
  f.store.commitAdmission = async (record, signal, hooks) => {
    boundary = hooks;
    f.replace(record, hooks);
    hooks.committed();
    f.view.abort();
    assert.equal(signal.aborted, false);
    written.resolve();
    await release.promise;
  };
  const run = createTaskAdmission(f.options);
  const calls = Array.from({ length: 16 }, run);
  await written.promise;
  assert.deepEqual(f.events, ["first/request"]);
  assert.deepEqual([...f.records.values()], [f.record]);
  assert.equal(f.db.tasks.size, 0);
  assert.equal(f.db.receipts.size, 0);
  release.resolve();
  for (const result of await Promise.all(calls))
    assert.equal(result.state, "accepted");
  boundary.committed();
  assert.throws(boundary.beforeCommit, { code: "CONFLICT" });
  assert.deepEqual(f.events, ["first/request", "publish", "dispatch"]);
  assert.equal(f.changes.length, 0);
  assert.deepEqual(f.db.receipts.get(f.record.key), f.record);
  assert.equal(f.db.tasks.get("first"), f.db.receipts.get(f.record.key));
});

test("admission serializes distinct attempts against the original key and task id, and never overwrites a legacy receipt", async () => {
  const f = await admissionFixture();
  const other = { ...f.record, key: "c".repeat(64) };
  const original = createTaskAdmission(f.options)();
  const conflicts = [
    f.record,
    { ...f.record, fingerprint: other.key },
    other,
  ].map((record) => createTaskAdmission({ ...f.options, record })());
  assert.equal((await original).state, "accepted");
  for (const result of await Promise.all(conflicts)) {
    assert.equal(result.state, "rolled_back");
    assert.equal(result.error.code, "CONFLICT");
  }
  assert.equal(f.records.size, 1);
  assert.equal(f.events.filter((e) => e === "dispatch").length, 1);
  const receipt = {
    key: other.key,
    fingerprint: other.fingerprint,
    status: "revoked",
  } as const;
  await f.db.create(
    receipt,
    f.view.signal,
    () => {},
    () => f.events.push("legacy"),
  );
  const result = await createTaskAdmission({
    ...f.options,
    record: {
      ...other,
      snapshot: { taskId: "another", state: "queued", seq: 1 },
    },
  })();
  assert.equal(result.state, "rolled_back");
  assert.equal(result.error.code, "CONFLICT");
  assert.equal(f.db.receipts.get(other.key), receipt);
  assert.deepEqual(f.events.slice(-3), ["legacy", "publish", "rollback"]);
  await f.db.settled();
});

test("admission rejects unsupported stores without falling back to commit or disabling ordinary creates", async () => {
  const f = await admissionFixture();
  delete f.store.commitAdmission;
  const result = await createTaskAdmission(f.options)();
  assert.equal(result.state, "rolled_back");
  assert.equal(result.error.code, "UNSUPPORTED");
  assert.equal(f.changes.length, 0);
  await f.db.create(
    f.record,
    f.view.signal,
    () => {},
    () => f.events.push("legacy"),
  );
  assert.deepEqual(f.events, ["rollback", "legacy", "publish"]);
  assert.equal(f.changes.length, 1);
});

test("admission pins validated data before queueing and never persists hooks or mutable caller references", async () => {
  const f = await admissionFixture();
  const pending = gate(),
    release = gate();
  const first = f.db.create(
    {
      key: "e".repeat(64),
      fingerprint: f.record.fingerprint,
      status: "not_accepted",
    },
    f.view.signal,
    () => {},
    () => {},
  );
  await first;
  f.store.commitAdmission = async (record, _, hooks) => {
    pending.resolve();
    await release.promise;
    f.replace(record, hooks);
  };
  const input = structuredClone({ ...f.record, anchor });
  const write = f.db.createAdmission(input, f.view.signal, {
    beforeCommit() {},
    committed() {},
  });
  input.key = "f".repeat(64);
  input.snapshot.taskId = "changed";
  await pending.promise;
  release.resolve();
  await write;
  const saved = f.db.tasks.get("first");
  assert.deepEqual(saved, { ...f.record, anchor });
  assert.ok(
    Object.isFrozen(saved) &&
      Object.isFrozen(saved.target) &&
      Object.isFrozen(saved.snapshot) &&
      Object.isFrozen(saved.anchor),
  );
  assert.deepEqual(f.records.get(f.record.key), saved);
});

test("admission rejects malformed, foreign, noninitial or surplus data and enforces the receipt limit before storage", async () => {
  const f = await admissionFixture();
  let writes = 0;
  f.store.commitAdmission = async () => {
    writes++;
  };
  const invalid = [
    { key: "not-a-tag" },
    { fingerprint: "bad" },
    { createdAt: -1 },
    { target: { ...target, userId: target.userId + 1 } },
    { snapshot: { ...f.record.snapshot, state: "running" } },
    { snapshot: { ...f.record.snapshot, seq: 2 } },
    {
      snapshot: { ...f.record.snapshot, progress: { completed: 1, total: 2 } },
    },
    { anchor: { ...anchor, messageId: "invalid" } },
    { status: "revoked" },
    { callback: () => {} },
  ];
  for (const fields of invalid) {
    const record = { ...f.record, ...fields } as TaskRecord;
    const result = await createTaskAdmission({ ...f.options, record })();
    assert.equal(result.state, "rolled_back");
  }
  for (let i = 0; i < receiptLimit; i++) {
    const key = i.toString(16).padStart(64, "0");
    f.db.receipts.set(key, { key, fingerprint: key, status: "not_accepted" });
  }
  const result = await createTaskAdmission(f.options)();
  assert.equal(result.state, "rolled_back");
  assert.equal(result.error.code, "NOT_READY");
  assert.equal(writes, 0);
  assert.equal(f.db.tasks.size, 0);
});

test("admission waits for explicit clean rollback on view loss, changed grants, withdrawal and changed writer", async () => {
  for (const cause of ["view", "grant", "remove", "writer", "logout"]) {
    const f = await admissionFixture();
    const entered = gate(),
      resume = gate(),
      cleaning = gate(),
      cleaned = gate();
    let allowed = true;
    f.options.checkAuthority = () => allowed;
    f.store.commitAdmission = async (_, __, hooks) => {
      entered.resolve();
      await resume.promise;
      try {
        hooks.beforeCommit();
      } catch (error) {
        assert.ok(error instanceof TaskError);
        cleaning.resolve();
        await cleaned.promise;
        return { rolledBack: error };
      }
      assert.fail("final guard allowed a stale write");
    };
    const result = createTaskAdmission(f.options)();
    await entered.promise;
    if (cause === "view") f.view.abort();
    if (cause === "grant") allowed = false;
    if (cause === "remove") f.db.remove(target.installationId);
    if (cause === "writer")
      f.store.scope = { ...f.store.scope, loginScope: "other" };
    if (cause === "logout") f.login.abort();
    resume.resolve();
    await cleaning.promise;
    assert.deepEqual(f.events, []);
    cleaned.resolve();
    assert.equal((await result).state, "rolled_back");
    await f.db.settled();
    assert.deepEqual(f.events, ["rollback"]);
    assert.equal(f.db.receipts.size, 0);
    assert.equal(f.records.size, 0);
  }
});

test("admission seals on a lost receipt and recovers the original key as interrupted without re-execution", async () => {
  const f = await admissionFixture();
  f.store.commitAdmission = async (record, _, hooks) => {
    f.replace(record, hooks);
    throw new DOMException("unconfirmed", "AbortError");
  };
  const run = createTaskAdmission(f.options);
  const result = await run();
  assert.equal(result.state, "blocked");
  assert.equal(await run(), result);
  assert.deepEqual(f.events, ["first/request", "fault", "stop"]);
  assert.equal(f.db.receipts.size, 0);
  await assert.rejects(f.db.settled(), { code: "NOT_READY" });
  assert.equal((await createTaskAdmission(f.options)()).state, "blocked");
  const recovered = journal(
    f.store,
    f.deps.identity,
    () => {},
    () => assert.fail(),
  );
  await recovered.load();
  const row = recovered.tasks.get("first");
  assert.equal(row?.snapshot.state, "interrupted");
  assert.equal(recovered.receipts.get(f.record.key), row);
  assert.deepEqual(
    f.changes.map((c) => c.kind),
    ["update"],
  );
});

test("admission refuses missing, out-of-order, asynchronous or contradictory commit evidence and ignores late notifications", async () => {
  for (const cause of ["missing", "early", "late", "mismatch", "exception"]) {
    const f = await admissionFixture();
    let boundary!: CommitHooks;
    f.store.commitAdmission = async (_, __, hooks) => {
      boundary = hooks;
      if (cause === "early") return hooks.committed();
      hooks.beforeCommit();
      if (cause === "missing") return;
      if (cause === "exception") throw new TaskError("CANCELLED");
      if (cause === "late") await turn();
      hooks.committed();
      if (cause === "mismatch")
        return { rolledBack: new TaskError("CANCELLED") };
    };
    assert.equal((await createTaskAdmission(f.options)()).state, "blocked");
    boundary.committed();
    assert.throws(boundary.beforeCommit, { code: "CONFLICT" });
    await assert.rejects(f.db.settled(), { code: "NOT_READY" });
    assert.equal(f.db.tasks.size, 0);
    assert.deepEqual(
      f.events,
      cause === "mismatch" ? ["first/request", "fault", "stop"] : ["fault"],
    );
  }
});

test("admission never publishes a failed handoff or a committed record revoked while the store finishes", async () => {
  for (const cause of ["transfer", "logout", "revoke"]) {
    const f = await admissionFixture();
    if (cause === "transfer")
      f.options.reservation.commit = () => {
        throw Error("transfer failed");
      };
    f.store.commitAdmission = async (record, _, hooks) => {
      f.replace(record, hooks);
      assert.equal(f.db.tasks.size, 0);
      if (cause === "logout") f.login.abort();
      if (cause === "revoke") f.db.remove(target.installationId);
    };
    const result = await createTaskAdmission(f.options)();
    assert.equal(result.state, "blocked");
    await assert.rejects(f.db.settled(), { code: "NOT_READY" });
    assert.equal(f.db.tasks.size, 0);
    assert.equal(f.db.receipts.size, 0);
    assert.deepEqual(
      f.events,
      cause === "transfer" ? ["fault"] : ["first/request", "fault", "stop"],
    );
    if (cause === "revoke")
      assert.deepEqual(f.records.get(f.record.key), {
        key: f.record.key,
        fingerprint: f.record.fingerprint,
        status: "revoked",
      });
  }
});

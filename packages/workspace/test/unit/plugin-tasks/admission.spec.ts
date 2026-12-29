import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { access } from "../../../src/plugin-tasks/access";
import {
  createTaskAdmission,
  type CommitHooks,
  type TaskAdmission,
} from "../../../src/plugin-tasks/admission";
import { journal } from "../../../src/plugin-tasks/journal";
import { TaskError, type TaskRecord } from "../../../src/plugin-tasks/types";
import { fixture, gate, target } from "./fixture";

function setup() {
  const verifiedAt = Date.now();
  const f = fixture({ verifiedAt: () => verifiedAt });
  const view = new AbortController();
  const events: string[] = [];
  const policy = access(f.deps, () => false);
  const job = {
    async stop(
      reason: "revoke" | "fault",
    ): Promise<{ state: "closed" | "blocked" }> {
      events.push(reason);
      return { state: "closed" };
    },
  };
  const record: TaskRecord = Object.freeze({
    key: "a".repeat(64),
    fingerprint: "b".repeat(64),
    target,
    createdAt: 1,
    snapshot: Object.freeze({ taskId: "task", seq: 1, state: "queued" }),
  });
  const options: TaskAdmission<typeof job> = {
    record,
    requestId: "request",
    reservation: {
      commit({ taskId, requestId }) {
        events.push(taskId + "/" + requestId);
        return job;
      },
      async rollback() {
        events.push("rollback");
      },
    },
    pending: view.signal,
    authority: f.login.signal,
    checkPending: () => !view.signal.aborted,
    checkAuthority() {
      policy.requireAccess(target, "services.call");
      return true;
    },
    async persist(_, __, hooks) {
      hooks.beforeCommit();
      hooks.committed();
    },
    dispatch(owned) {
      assert.equal(owned, job);
      events.push("dispatch");
      return true;
    },
    block() {
      events.push("block");
    },
  };
  return { ...f, view, job, events, options };
}

test("one admission across concurrent callers, synchronous handoff before journal publication and no view dependency after commit", async () => {
  const f = setup();
  const saved = gate(),
    ack = gate();
  const db = journal(
    f.store,
    f.deps.identity,
    () => f.events.push("publish"),
    () => assert.fail(),
  );
  const commit = f.store.commit;
  let boundary!: CommitHooks;
  let signal!: AbortSignal;
  f.store.commit = async (change, write) => {
    signal = write;
    boundary.beforeCommit();
    const stored = commit(change, write);
    // The test store inserts synchronously before returning its Promise.
    assert.ok(f.records.has(f.options.record.key));
    boundary.committed();
    boundary.committed();
    assert.throws(boundary.beforeCommit, { code: "CONFLICT" });
    saved.resolve();
    await stored;
    await ack.promise;
  };
  f.options.persist = (record, write, hooks) => {
    boundary = hooks;
    return db.create(
      record,
      write,
      () => {},
      () => {},
    );
  };
  const run = createTaskAdmission(f.options);
  const calls = Array.from({ length: 32 }, run);
  assert.equal(new Set(calls).size, 1);
  await saved.promise;
  assert.deepEqual(f.events, ["task/request"]);
  assert.equal(db.receipts.size, 0);
  // A second view closes while its own create is still in the journal queue.
  const other = setup();
  const queued = gate();
  const second = createTaskAdmission({
    ...other.options,
    requestId: "second",
    record: {
      ...other.options.record,
      key: "c".repeat(64),
      snapshot: { taskId: "other", seq: 1, state: "queued" },
    },
    authority: f.login.signal,
    checkAuthority: f.options.checkAuthority,
    async persist(record, write) {
      queued.resolve();
      try {
        await db.create(
          record,
          write,
          () => {},
          () => assert.fail(),
        );
      } catch (error) {
        // journal.write checks the aborted signal before touching the store.
        if (error instanceof TaskError && error.code === "CANCELLED")
          return { rolledBack: error };
        throw error;
      }
    },
  })();
  await queued.promise;
  other.view.abort();
  f.view.abort();
  assert.equal(signal.aborted, false);
  assert.deepEqual(other.events, []);
  ack.resolve();
  const results = await Promise.all(calls);
  assert.equal((await second).state, "rolled_back");
  assert.deepEqual(other.events, ["rollback"]);
  assert.deepEqual(results[0], { state: "accepted", record: f.options.record });
  assert.equal(await run(), results[0]);
  assert.equal(db.receipts.get(f.options.record.key), f.options.record);
  assert.equal(f.changes.length, 1);
  boundary.committed();
  assert.deepEqual(f.events, ["task/request", "publish", "dispatch"]);
  assert.equal(getEventListeners(f.login.signal, "abort").length, 0);
});

test("a lost store acknowledgement seals the journal and cold recovery interrupts the same record without replay", async () => {
  const f = setup();
  const commit = f.store.commit;
  let boundary!: CommitHooks;
  const db = journal(
    f.store,
    f.deps.identity,
    () => assert.fail(),
    () => f.events.push("faulted"),
  );
  f.store.commit = async (change, signal) => {
    boundary.beforeCommit();
    const stored = commit(change, signal);
    boundary.committed();
    await stored;
    throw Error("lost acknowledgement");
  };
  f.options.persist = (record, signal, hooks) => {
    boundary = hooks;
    return db.create(
      record,
      signal,
      () => {},
      () => {},
    );
  };
  const run = createTaskAdmission(f.options);
  const outcome = await run();
  assert.equal(outcome.state, "blocked");
  assert.equal(db.receipts.size, 0);
  await assert.rejects(db.settled(), { code: "NOT_READY" });
  assert.deepEqual(f.events, ["task/request", "faulted", "block", "fault"]);

  f.store.commit = commit;
  const restored = journal(
    f.store,
    f.deps.identity,
    () => {},
    () => assert.fail(),
  );
  await restored.load();
  const current = restored.tasks.get("task");
  assert.equal(current?.snapshot.state, "interrupted");
  assert.equal(restored.receipts.get(f.options.record.key), current);
  assert.equal(await run(), outcome);
  assert.deepEqual(
    f.changes.map((c) => c.kind),
    ["create", "update"],
  );
});

test("already closed, revoked or rejected attempts never enter persistence", async () => {
  for (const cause of ["view", "authority", "capacity"]) {
    const f = setup();
    if (cause === "view") f.view.abort();
    if (cause === "authority") f.login.abort();
    if (cause === "capacity")
      f.options.checkPending = () => {
        throw new TaskError("NOT_READY");
      };
    f.options.persist = async () => assert.fail();
    const result = await createTaskAdmission(f.options)();
    assert.equal(result.state, "rolled_back");
    assert.equal(
      result.error.code,
      cause === "view"
        ? "CANCELLED"
        : cause === "authority"
          ? "ACCESS_REVOKED"
          : "NOT_READY",
    );
    assert.deepEqual(f.events, ["rollback"]);
  }
});

test("a false grant fails closed both before writing and before dispatch", async () => {
  const f = setup();
  f.options.checkPending = () => false;
  const denied = await createTaskAdmission(f.options)();
  assert.equal(denied.state, "rolled_back");
  assert.equal(denied.error.code, "DENIED");
  assert.deepEqual(f.events, ["rollback"]);

  const g = setup();
  g.options.persist = async (_, __, hooks) => {
    hooks.beforeCommit();
    hooks.committed();
    g.options.checkAuthority = () => false;
  };
  assert.equal((await createTaskAdmission(g.options)()).state, "blocked");
  assert.deepEqual(g.events, ["task/request", "block", "fault"]);
});

test("closing or revoking during I/O signals cancellation but waits for proven rollback before releasing input", async () => {
  for (const closing of ["view", "login"] as const) {
    const f = setup();
    const entered = gate<AbortSignal>(),
      answer = gate();
    f.options.persist = async (_, signal, hooks) => {
      entered.resolve(signal);
      await answer.promise;
      assert.throws(hooks.beforeCommit, {
        code: closing === "view" ? "CANCELLED" : "ACCESS_REVOKED",
      });
      return { rolledBack: new TaskError("CANCELLED") };
    };
    const run = createTaskAdmission(f.options);
    const pending = run();
    const signal = await entered.promise;
    f[closing].abort();
    await turn();
    assert.ok(signal.aborted);
    assert.deepEqual(f.events, []);
    answer.resolve();
    assert.equal((await pending).state, "rolled_back");
    assert.equal(await run(), await pending);
    assert.deepEqual(f.events, ["rollback"]);
  }
});

test("fresh policy at the final write guard rejects a changed grant and cannot be retried", async () => {
  const f = setup();
  f.options.persist = async (_, __, hooks) => {
    f.deps.authorize = () => false;
    assert.throws(hooks.beforeCommit, { code: "DENIED" });
    f.deps.authorize = () => true;
    assert.throws(hooks.beforeCommit, { code: "CONFLICT" });
    return { rolledBack: new TaskError("DENIED") };
  };
  assert.equal((await createTaskAdmission(f.options)()).state, "rolled_back");
  assert.deepEqual(f.events, ["rollback"]);
});

test("commit uncertainty never releases the reservation or treats an abort exception as proof", async () => {
  for (const fault of ["reject", "abort", "missing", "out-of-order", "gap"]) {
    const f = setup();
    let late!: CommitHooks;
    f.options.persist = async (_, __, hooks) => {
      late = hooks;
      if (fault === "out-of-order") return hooks.committed();
      hooks.beforeCommit();
      if (fault === "reject") throw Error("private store failure");
      if (fault === "missing") return;
      f.view.abort();
      if (fault === "gap") return hooks.committed();
      throw new DOMException("Cancelled", "AbortError");
    };
    const run = createTaskAdmission(f.options);
    const result = await run();
    assert.equal(result.state, "blocked");
    assert.equal(result.error.code, "DISCONNECTED");
    assert.equal(await run(), result);
    late.committed();
    assert.throws(late.beforeCommit, { code: "CONFLICT" });
    assert.deepEqual(f.events, ["block"]);
  }
});

test("a reentrant close in the transfer cannot take back a committed reservation", async () => {
  const f = setup();
  let hooks!: CommitHooks;
  const persist = f.options.persist;
  f.options.persist = (record, signal, boundary) => {
    hooks = boundary;
    return persist(record, signal, hooks);
  };
  f.options.reservation.commit = () => {
    f.events.push("commit");
    f.view.abort();
    hooks.committed();
    return f.job;
  };
  assert.equal((await createTaskAdmission(f.options)()).state, "accepted");
  assert.deepEqual(f.events, ["commit", "dispatch"]);
});

test("failed handoff preserves the committed fence even when the store repeats its callback", async () => {
  const f = setup();
  f.options.reservation.commit = () => {
    f.events.push("commit");
    throw Error("private transfer failure");
  };
  f.options.persist = async (_, __, hooks) => {
    hooks.beforeCommit();
    hooks.committed();
    f.events.push("after");
    hooks.committed();
  };
  assert.equal((await createTaskAdmission(f.options)()).state, "blocked");
  assert.deepEqual(f.events, ["commit", "block", "after"]);
});

test("revoke while waiting for the store reply blocks immediately and waits for one verified stop", async () => {
  const f = setup();
  const acquired = gate(),
    ack = gate(),
    closed = gate();
  f.options.persist = async (_, __, hooks) => {
    hooks.beforeCommit();
    hooks.committed();
    acquired.resolve();
    await ack.promise;
  };
  f.job.stop = async (reason) => {
    f.events.push(reason);
    await closed.promise;
    return { state: "closed" };
  };
  const run = createTaskAdmission(f.options);
  let finished = false;
  const result = run().then((value) => {
    finished = true;
    return value;
  });
  await acquired.promise;
  f.login.abort();
  assert.deepEqual(f.events, ["task/request", "block"]);
  await turn();
  assert.deepEqual(f.events, ["task/request", "block", "revoke"]);
  ack.resolve();
  await turn();
  assert.equal(finished, false);
  closed.resolve();
  const outcome = await result;
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.error.code, "ACCESS_REVOKED");
  assert.equal(await run(), outcome);
  assert.equal(f.events.length, 3);
});

test("revocation inside reservation.commit fences the returned job, including a failed stop", async () => {
  for (const outcome of ["reject", "blocked"]) {
    const f = setup();
    f.options.reservation.commit = () => {
      f.login.abort();
      return f.job;
    };
    f.job.stop = async (reason) => {
      f.events.push(reason);
      if (outcome === "reject") throw Error("private stop failure");
      return { state: "blocked" };
    };
    const result = await createTaskAdmission(f.options)();
    assert.equal(result.state, "blocked");
    assert.equal(result.error.code, "DISCONNECTED");
    assert.deepEqual(f.events, ["block", "revoke"]);
  }
});

test("lost storage acknowledgement, contradictory rollback, stale authority or failed registration stop the acquired job", async () => {
  for (const cause of ["lost", "contradiction", "policy", "registration"]) {
    const f = setup();
    f.options.persist = async (_, __, hooks) => {
      hooks.beforeCommit();
      hooks.committed();
      if (cause === "lost") throw Error("write acknowledgement lost");
      if (cause === "contradiction")
        return { rolledBack: new TaskError("CANCELLED") };
      if (cause === "policy") f.deps.authorize = () => false;
    };
    if (cause === "registration")
      f.options.dispatch = () => {
        throw new TaskError("NOT_READY");
      };
    assert.equal((await createTaskAdmission(f.options)()).state, "blocked");
    assert.deepEqual(f.events, ["task/request", "block", "fault"]);
  }
});

test("rollback rejection blocks, and late store callbacks cannot re-acquire during cleanup", async () => {
  const f = setup();
  const cleaning = gate(),
    release = gate();
  let late!: CommitHooks;
  f.options.persist = async (_, __, hooks) => {
    hooks.beforeCommit();
    late = hooks;
    return { rolledBack: new TaskError("CANCELLED") };
  };
  f.options.reservation.rollback = async () => {
    f.events.push("cleanup");
    cleaning.resolve();
    await release.promise;
    throw Error("private cleanup failure");
  };
  const run = createTaskAdmission(f.options);
  const result = run();
  await cleaning.promise;
  late.committed();
  f.view.abort();
  release.resolve();
  assert.equal((await result).state, "blocked");
  assert.equal(await run(), await result);
  assert.deepEqual(f.events, ["cleanup", "block"]);
});

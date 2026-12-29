import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { createSquaresAdapter, TaskError } from "../../../src/plugin-tasks";
import { binding, call, fixture, gate, target, waitFor } from "./fixture";

test("cancel needs an independent approval, and waiting ends only after actual adapter stop", async () => {
  const stopped = gate();
  let aborts = 0;
  const f = fixture({
    approveCancel: undefined,
    async squares(n, run) {
      run.signal.addEventListener("abort", () => aborts++);
      try {
        return await createSquaresAdapter({ confirmAfter: 2 })(n, run);
      } finally {
        await stopped.promise;
      }
    },
  });
  const h = await f.open(),
    v = h.bind(binding());
  const { taskId } = await v.call(call);
  await waitFor(h, "waiting_user");
  const { id } = h.list()[0].prompt!;
  await assert.rejects(v.cancel({ taskId }), { code: "DENIED" });
  assert.equal(aborts, 0);
  const [a, b] = await Promise.all([h.stop(taskId), h.stop(taskId)]);
  assert.equal(a.state, "cancelling");
  assert.deepEqual(a, b);
  assert.equal(aborts, 1);
  await assert.rejects(h.decide(taskId, id, true), { code: "DENIED" });
  await turn();
  assert.equal(h.list()[0].snapshot.state, "cancelling");
  stopped.resolve();
  const last = await waitFor(h, "cancelled");
  assert.deepEqual(await h.stop(taskId), last);
  assert.equal(aborts, 1);
  assert.equal(f.items.size, 0);
  h.dispose();
});

test("timeout cannot masquerade as cancellation and late successful results cannot escape", async () => {
  const deliver = gate(),
    started = gate();
  const f = fixture({
    stopTimeoutMs: 10,
    async squares(n) {
      started.resolve();
      await deliver.promise;
      return Array.from({ length: n }, (_, i) => ({
        index: i + 1,
        square: (i + 1) ** 2,
      }));
    },
  });
  const h = await f.open(),
    v = h.bind(binding());
  const { taskId } = await v.call(call);
  await started.promise;
  assert.equal((await v.cancel({ taskId })).state, "cancelling");
  const end = await waitFor(h, "interrupted");
  deliver.resolve();
  await turn();
  await h.settled();
  assert.deepEqual(await v.get({ taskId }), end);
  assert.equal(f.items.size, 0);
  h.dispose();
});

test("trusted refusal and deadline both end a paused job; stale prompts and arbitrary exceptions are never published", async () => {
  for (const mode of ["refused", "expired", "throw", "invalid"]) {
    const f = fixture({
      promptTimeoutMs: mode === "expired" ? 12 : 2000,
      squares:
        mode === "throw"
          ? async () => {
              throw Error("secret-raw-input");
            }
          : mode === "invalid"
            ? async () => [{ index: 1, square: 999 }]
            : createSquaresAdapter({ confirmAfter: 3 }),
    });
    const h = await f.open(),
      v = h.bind(binding());
    const { taskId } = await v.call(call);
    let id = "";
    if (mode === "refused" || mode === "expired") {
      await waitFor(h, "waiting_user");
      id = h.list()[0].prompt!.id;
      v.disconnect();
      if (mode === "refused") await h.decide(taskId, id, false);
    }
    const failed = await waitFor(h, "failed");
    assert(failed.state === "failed");
    assert.equal(failed.error.code, id ? "DENIED" : "NOT_READY");
    assert(!JSON.stringify(h.list()).includes("secret-raw-input"));
    await assert.rejects(h.decide(taskId, id, true), { code: "DENIED" });
    assert.equal(f.items.size, 0);
    h.dispose();
  }
});

test("drain refuses new calls, waits for a detached job and is preempted by revocation", async () => {
  for (const revoking of [true, false]) {
    const f = fixture({ squares: createSquaresAdapter({ confirmAfter: 2 }) });
    const h = await f.open(),
      v = h.bind(binding());
    const { taskId } = await v.call(call);
    await waitFor(h, "waiting_user");
    let done = false;
    const draining = h
      .beginUpgrade(target.installationId, new AbortController().signal)
      .then((release) => {
        done = true;
        return release;
      });
    await turn();
    assert.equal(done, false);
    await assert.rejects(v.get({ taskId }), { code: "DISCONNECTED" });
    const next = h.bind(binding());
    await assert.rejects(next.call({ ...call, requestId: "second" }), {
      code: "NOT_READY",
    });
    if (revoking) {
      h.revoke(target.installationId);
      await assert.rejects(draining, { code: "CANCELLED" });
      assert.equal(h.list().length, 0);
      await h.settled();
      assert.equal(f.items.size, 0);
      assert([...f.records.values()].every((r) => "status" in r));
    } else {
      await h.decide(taskId, h.list()[0].prompt!.id, true);
      const release = await draining;
      assert.equal(h.list()[0].snapshot.state, "succeeded");
      release();
      release();
    }
    h.dispose();
  }
});

test("suspension prevents access, restores through fresh checks and rejects expired authority", async () => {
  const f = fixture({ squares: createSquaresAdapter({ confirmAfter: 1 }) });
  const h = await f.open(),
    v = h.bind(binding());
  const { taskId } = await v.call(call);
  await waitFor(h, "waiting_user");
  h.suspend();
  assert.equal(h.list().length, 0);
  await assert.rejects(v.get({ taskId }), { code: "DISCONNECTED" });
  await h.refresh();
  const id = h.list()[0].prompt!.id;
  await h.decide(taskId, id, true);
  await waitFor(h, "succeeded");
  const w = h.bind(binding());
  f.deps.verifiedAt = () => Date.now() - 15001;
  await assert.rejects(w.readResult({ taskId }), { code: "STALE_CONTEXT" });
  assert.equal(h.list().length, 0);
  h.dispose();
});

test("withheld execution lease and authority lost while approving cannot dispatch new work", async () => {
  for (const expired of [true, false]) {
    const entered = gate(),
      allow = gate<boolean>();
    let approved = true;
    const f = fixture({
      approveCall: () => {
        entered.resolve();
        return allow.promise;
      },
      authorize: () => approved,
      hold: async () => Date.now() - 1,
    });
    const h = await f.open();
    const p = h.bind(binding()).call(call);
    await entered.promise;
    if (!expired) approved = false;
    allow.resolve(true);
    await assert.rejects(p, { code: expired ? "NOT_READY" : "DENIED" });
    assert.equal(h.list().length, 0);
    assert.equal(f.items.size, 0);
    h.dispose();
  }
});

test("revocation fences late progress, pending publication and result delivery, without approving the new revision", async () => {
  const started = gate(),
    release = gate();
  const f = fixture({
    async squares(n, job) {
      started.resolve();
      await release.promise;
      await job.checkpoint(1, n);
      throw new TaskError("NOT_READY");
    },
  });
  const h = await f.open(),
    v = h.bind(binding());
  const { taskId } = await v.call(call);
  await started.promise;
  h.revoke(target.installationId);
  release.resolve();
  await turn();
  await h.settled();
  await assert.rejects(v.get({ taskId }), { code: "DISCONNECTED" });
  assert.equal(h.list().length, 0);
  assert.equal(f.items.size, 0);
  assert.equal(
    [...f.records.values()].filter((r) => "snapshot" in r).length,
    0,
  );
  assert.throws(() => h.bind(binding()), { code: "ACCESS_REVOKED" });
  h.dispose();
});

test("concurrent SDK cancellation shares one trusted confirmation and a second job is unaffected", async () => {
  const permit = gate<boolean>(),
    asked = gate();
  let attempts = 0;
  const f = fixture({
    squares: createSquaresAdapter({ confirmAfter: 5 }),
    approveCancel: async () => {
      attempts++;
      asked.resolve();
      return permit.promise;
    },
  });
  const h = await f.open(),
    v = h.bind(binding());
  const a = await v.call(call),
    b = await v.call({ ...call, requestId: "another" });
  await waitFor(h, "waiting_user", a.taskId);
  await waitFor(h, "waiting_user", b.taskId);
  const one = v.cancel(a),
    two = v.cancel(a);
  await asked.promise;
  assert.equal(attempts, 1);
  permit.resolve(true);
  const [first, second] = await Promise.all([one, two]);
  assert.deepEqual(first, second);
  assert.equal(first.state, "cancelling");
  await waitFor(h, "cancelled", a.taskId);
  const pending = h.list().find((row) => row.snapshot.taskId === b.taskId)!;
  assert.equal(pending.snapshot.state, "waiting_user");
  await h.decide(b.taskId, pending.prompt!.id, true);
  await waitFor(h, "succeeded", b.taskId);
  assert.equal(attempts, 1);
  h.dispose();
});

test("a stale hold interrupts a paused task, a late lease renewal cannot revive it", async () => {
  const renewal = gate<number>();
  let holds = 0;
  const f = fixture({
    hold: async () => (++holds === 1 ? Date.now() + 80 : renewal.promise),
    squares: createSquaresAdapter({ confirmAfter: 1 }),
  });
  const h = await f.open(),
    v = h.bind(binding()),
    s = await v.call(call);
  await waitFor(h, "waiting_user");
  const prompt = h.list()[0].prompt!;
  const end = await waitFor(h, "interrupted");
  renewal.resolve(Date.now() + 15000);
  await turn();
  await assert.rejects(h.decide(s.taskId, prompt.id, true), { code: "DENIED" });
  assert.equal((await v.get(s)).seq, end.seq);
  assert.equal(f.items.size, 0);
  h.dispose();
});

test("abort an upgrade while it drains, then admit a new job without replaying the previous one", async () => {
  const f = fixture({ squares: createSquaresAdapter({ confirmAfter: 1 }) });
  const h = await f.open(),
    v = h.bind(binding()),
    s = await v.call(call);
  await waitFor(h, "waiting_user");
  const ctrl = new AbortController();
  const drained = h.beginUpgrade(target.installationId, ctrl.signal);
  ctrl.abort();
  await assert.rejects(drained, { code: "CANCELLED" });
  const other = h.bind(binding());
  assert.equal((await other.call(call)).taskId, s.taskId);
  const later = await other.call({
    ...call,
    input: { count: 1 },
    requestId: "second",
  });
  await waitFor(h, "succeeded", later.taskId);
  const stop = await h.stop(s.taskId);
  assert.equal(stop.state, "cancelling");
  await waitFor(h, "cancelled", s.taskId);
  h.dispose();
});

for (const overlap of [
  "timer",
  "in-flight renewal",
  "suspend on abort",
  "lease expiry",
] as const) {
  test(`stop at 2/24 while cancelling overlaps ${overlap}`, async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["Date", "setTimeout"], now: 100000 });
    const advance = async (ms: number) => {
      clock.tick(ms);
      await turn();
    };
    const consent = gate(),
      write = gate(),
      renewal = gate<number>();
    const compute = createSquaresAdapter({ batchSize: 1, confirmAfter: 2 });
    let holds = 0,
      aborts = 0,
      exited = 0;
    const f = fixture({
      approveCancel: async () => {
        await consent.promise;
        return true;
      },
      async hold() {
        holds++;
        if (holds === 3 && overlap === "in-flight renewal")
          return renewal.promise;
        if (holds === 2 && overlap === "lease expiry") return renewal.promise;
        return Date.now() + 15000;
      },
      async squares(count, run) {
        run.signal.addEventListener("abort", () => {
          aborts++;
          if (overlap === "suspend on abort") host.suspend();
        });
        try {
          return await compute(count, run);
        } finally {
          exited++;
        }
      },
    });
    const commit = f.store.commit;
    let writing = false;
    f.store.commit = async (change, signal) => {
      if (
        change.kind === "update" &&
        change.value.snapshot.state === "cancelling"
      ) {
        writing = true;
        await write.promise;
      }
      await commit(change, signal);
    };
    const host = await f.open();
    t.after(() => host.dispose());
    const view = host.bind(binding());
    const { taskId } = await view.call({ ...call, input: { count: 24 } });
    await turn();
    await advance(1);
    await advance(1);
    const waiting = host.list()[0];
    assert.equal(waiting.snapshot.state, "waiting_user");
    assert.deepEqual(waiting.snapshot.progress, { completed: 2, total: 24 });
    // User confirmation takes about 8.6 seconds. No stop timer can run yet.
    await advance(1446);
    const response = view
      .cancel({ taskId })
      .then((s) => s.state)
      .catch((e: TaskError) => e.code);
    await turn();
    await advance(3552);
    assert.equal(holds, 2);
    await advance(overlap === "in-flight renewal" ? 5000 : 4999);
    assert.equal(aborts, 0);
    assert.equal(host.list()[0].snapshot.state, "waiting_user");
    consent.resolve();
    await turn();
    assert(writing);
    if (overlap !== "suspend on abort") await advance(1);
    if (overlap === "lease expiry") {
      // With no renewal the original deadline must still interrupt this job.
      // The late renewal must not extend an already expired lease.
      await advance(5000);
    }
    renewal.resolve(Date.now() + 15000);
    await turn();
    write.resolve();
    const reply = await response;
    await turn();
    if (overlap === "suspend on abort") await host.refresh();
    await advance(5000);
    await host.settled();
    assert.equal(aborts, 1);
    assert.equal(exited, 1);
    assert.equal(
      reply,
      overlap === "suspend on abort" ? "DISCONNECTED" : "cancelling",
    );
    assert.equal(
      host.list()[0].snapshot.state,
      overlap === "lease expiry" ? "interrupted" : "cancelled",
    );
    assert.equal(host.list()[0].snapshot.progress?.completed, 2);
    assert.equal(f.items.size, 0);
  });
}

for (const elapsed of [4999, 5000]) {
  test(`the stop timeout starts at abort and distinguishes an acknowledgement at ${elapsed}ms`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
    const acknowledgement = gate(),
      started = gate();
    const f = fixture({
      async squares(_n, run) {
        started.resolve();
        await acknowledgement.promise;
        run.signal.throwIfAborted();
        throw new Error("unexpected completion");
      },
    });
    const host = await f.open();
    t.after(() => host.dispose());
    const view = host.bind(binding());
    const { taskId } = await view.call(call);
    await started.promise;
    assert.equal((await view.cancel({ taskId })).state, "cancelling");
    t.mock.timers.tick(elapsed);
    await turn();
    acknowledgement.resolve();
    await turn();
    assert.equal(
      host.list()[0].snapshot.state,
      elapsed < 5000 ? "cancelled" : "interrupted",
    );
    assert.equal(f.items.size, 0);
  });
}

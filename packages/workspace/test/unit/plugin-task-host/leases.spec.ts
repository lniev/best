import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import {
  pluginTaskSnapshotSchema,
  type PluginTaskLease,
} from "@best/contracts";
import type { PluginTaskHostOptions } from "../../../src/plugin-task-host";
import type { PackageTarget } from "../../../src/plugin-runtime";
import { createSquaresAdapter } from "../../../src/plugin-tasks";
import { call, deferred, fixture, signal, until } from "./fixture";

const origin = 100_000;
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: origin });
  let skew = 0;
  t.mock.method(performance, "now", () => Date.now() - origin + skew);
  return {
    async tick(ms: number) {
      t.mock.timers.tick(ms);
      await turn();
    },
    skew(ms: number) {
      skew = ms;
    },
  };
}

function receipt({
  userId,
  installationId,
  version,
  revisionId,
}: PackageTarget): PluginTaskLease {
  return { userId, installationId, version, revisionId, leaseMs: 15000 };
}

async function setup(
  t: TestContext,
  options: Partial<PluginTaskHostOptions> = {},
) {
  const time = clock(t);
  const requests: { target: PackageTarget; signal: AbortSignal; at: number }[] =
    [];
  const f = await fixture(t, {
    squares: createSquaresAdapter({ batchSize: 1, confirmAfter: 1 }),
    ...options,
    async renew(target, s) {
      requests.push({ target, signal: s, at: Date.now() - origin });
      return options.renew ? options.renew(target, s) : receipt(target);
    },
  });
  async function waiting() {
    const page = await f.connect();
    const response = await page.send("services.call", call);
    assert(response.ok);
    const { taskId } = pluginTaskSnapshotSchema.parse(response.data);
    await turn();
    await time.tick(1);
    const row = f.host.list().find((r) => r.taskId === taskId);
    assert(row?.state === "waiting_user" && row.prompt);
    return {
      page,
      taskId,
      promptId: row.prompt.id,
      expires: row.prompt.expiresAt,
    };
  }
  async function refresh() {
    f.state.at = Date.now();
    await f.host.refresh();
  }
  return { ...f, ...time, requests, waiting, refresh };
}

test("leases: two tasks share one cadence across panel close and independent directory checks", async (t) => {
  let holds = 0;
  const f = await setup(t, {
    async hold() {
      holds++;
      return origin + 60_000;
    },
  });
  const a = await f.waiting();
  a.page.view.close();
  await f.tick(2000);
  const b = await f.waiting();
  b.page.view.close();
  assert.equal(f.requests.length, 1);
  await f.tick(2997);
  assert.equal(f.requests.length, 1);
  await f.tick(1);
  for (let n = 2; n <= 5; n++) {
    assert.equal(f.requests.length, n);
    assert.equal(f.state.at, origin + (n - 2) * 5000);
    await f.refresh();
    if (n < 5) await f.tick(5000);
  }
  assert.equal(holds, 2);
  assert.deepEqual(
    f.requests.map((r) => r.at),
    [0, 5000, 10000, 15000, 20000],
  );
  for (const r of f.requests) assert.deepEqual(r.target, f.target);
  assert.equal(
    f.host.list().find((r) => r.taskId === b.taskId)?.prompt?.expiresAt,
    b.expires,
  );
  await f.host.command({ kind: "stop", taskId: a.taskId }, signal);
  await turn();
  assert.equal(
    f.host.list().find((r) => r.taskId === a.taskId)?.state,
    "cancelled",
  );
  assert(!f.requests[0].signal.aborted);
  await f.tick(5000);
  assert.equal(f.requests.length, 6);
  await f.host.command(
    { kind: "decide", taskId: b.taskId, promptId: b.promptId, allow: false },
    signal,
  );
  await turn();
  assert.equal(
    f.host.list().find((r) => r.taskId === b.taskId)?.state,
    "failed",
  );
  assert(
    [...f.records.values()].some(
      (r) =>
        "snapshot" in r &&
        r.snapshot.state === "failed" &&
        r.snapshot.error.code === "DENIED",
    ),
  );
  assert(f.requests[0].signal.aborted);
  await f.tick(5000);
  assert.equal(f.requests.length, 6);
});

test("leases: an aborted waiter cannot cancel another view's request or authorize its own task", async (t) => {
  const pending = deferred<PluginTaskLease>();
  const f = await setup(t, { renew: () => pending.promise });
  const a = await f.connect(),
    b = await f.connect();
  a.receive({ method: "services.call", requestId: "first", params: call });
  const second = b.send("services.call", call, "second");
  await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.records.size, 0);
  assert.equal(f.approvals.filter((a) => a.kind === "call").length, 2);
  a.view.close();
  await turn();
  assert(!f.requests[0].signal.aborted);
  pending.resolve(receipt(f.target));
  assert((await second).ok);
  await turn();
  assert.equal(f.host.list().length, 1);
  assert.equal(
    [...f.records.values()].filter(
      (r) => "status" in r && r.status === "not_accepted",
    ).length,
    1,
  );
  assert.equal(f.requests.length, 1);
});

test("leases: abandoning the last waiter aborts transport and a late response cannot feed the next call", async (t) => {
  const first = deferred<PluginTaskLease>();
  let count = 0;
  const f = await setup(t, {
    async renew(target) {
      return ++count === 1 ? first.promise : receipt(target);
    },
  });
  const a = await f.connect();
  a.receive({ method: "services.call", requestId: "gone", params: call });
  await turn();
  a.view.close();
  await turn();
  assert(f.requests[0].signal.aborted);
  await f.waiting();
  first.resolve(receipt(f.target));
  await turn();
  assert.equal(f.requests.length, 2);
  assert.equal(f.host.list().length, 1);
  assert.equal(f.host.list()[0].state, "waiting_user");
});

for (const field of [
  "userId",
  "installationId",
  "revisionId",
  "version",
  "leaseMs",
  "extra",
  "offline",
] as const)
  test(
    "leases: no admission for invalid first response " + field,
    async (t) => {
      const f = await setup(t, {
        async renew(target) {
          if (field === "offline") throw Error("private");
          return {
            ...receipt(target),
            [field]:
              field === "installationId" || field === "revisionId"
                ? crypto.randomUUID()
                : 89,
          };
        },
      });
      const page = await f.connect();
      const result = await page.send("services.call", call, "bad");
      assert(!result.ok);
      assert.equal(f.requests.length, 1);
      assert.equal(f.host.list().length, 0);
      assert.deepEqual(
        [...f.records.values()].map((r) => "status" in r && r.status),
        ["not_accepted"],
      );
      assert(!JSON.stringify(result).includes("private"));
    },
  );

for (const change of [
  "suspend",
  "disable",
  "revoke",
  "login",
  "policy",
  "revision",
  "digest",
  "logout",
  "release",
] as const)
  test("leases: a late renewal cannot revive after " + change, async (t) => {
    const late = deferred<PluginTaskLease>();
    let allowed = true,
      n = 0;
    const f = await setup(t, {
      authorize: () => allowed,
      async renew(target) {
        return ++n === 1 ? receipt(target) : late.promise;
      },
    });
    const { page } = await f.waiting();
    page.view.close();
    await f.tick(4999);
    assert.equal(f.requests.length, 2);
    const item = f.data.list[0];
    assert(!("binding" in item));
    const owner = f.state.current;
    switch (change) {
      case "suspend":
        f.host.suspend();
        break;
      case "login":
        f.state.current = { ...f.store.scope, loginScope: "other" };
        break;
      case "policy":
        allowed = false;
        break;
      case "disable":
        item.enabled = false;
        break;
      case "revision":
        item.revisionId = crypto.randomUUID();
        break;
      case "digest":
        item.packageDigest = "f".repeat(64);
        break;
      case "revoke":
        f.host.revoke(item.installationId);
        break;
      case "logout":
        f.login.abort();
        break;
      case "release":
        f.login.abort("best:plugin-tasks:release");
        break;
    }
    if (change !== "suspend" && !f.login.signal.aborted) await f.refresh();
    assert(f.requests[1].signal.aborted);
    late.resolve(receipt(f.target));
    await turn();
    f.state.current = owner;
    allowed = true;
    if (!f.login.signal.aborted) await f.refresh();
    await f.tick(5000);
    assert.equal(f.requests.length, 2);
    assert(f.host.list().every((r) => r.state === "interrupted"));
    assert.equal(f.results.size, 0);
    if (change === "logout") assert.equal(f.records.size, 0);
    if (change === "release") assert.equal(f.records.size, 1);
  });

for (const duration of [13999, 14000, 14001])
  test(
    "leases: first response measured from request start at " + duration,
    async (t) => {
      const reply = deferred<PluginTaskLease>();
      const f = await setup(t, { renew: () => reply.promise });
      const page = await f.connect();
      page.receive({
        method: "services.call",
        params: call,
        requestId: "boundary",
      });
      await turn();
      await f.tick(duration);
      reply.resolve(receipt(f.target));
      await turn();
      assert.equal(f.host.list().length, duration < 14000 ? 1 : 0);
      if (duration >= 14000) assert(f.requests[0].signal.aborted);
    },
  );

test("leases: renewed directory cannot rescue the old deadline during a stalled request", async (t) => {
  const pending = deferred<PluginTaskLease>();
  let n = 0;
  const f = await setup(t, {
    async renew(target) {
      return ++n === 1 ? receipt(target) : pending.promise;
    },
  });
  const { taskId, promptId } = await f.waiting();
  await f.tick(4999);
  await f.refresh();
  await f.tick(8999);
  assert.equal(f.host.list()[0].state, "waiting_user");
  await f.tick(1);
  assert(f.requests[1].signal.aborted);
  assert.equal(f.host.list()[0].state, "interrupted");
  pending.resolve(receipt(f.target));
  await turn();
  await assert.rejects(
    f.host.command({ kind: "decide", taskId, promptId, allow: true }, signal),
  );
  assert.equal(f.requests.length, 2);
});

test("leases: later renewals cannot extend the original task limit or a decision deadline", async (t) => {
  const f = await setup(t, { hold: async () => origin + 10100 });
  await f.waiting();
  await f.tick(4999);
  await f.refresh();
  await f.tick(5000);
  assert.equal(f.requests.length, 3);
  await f.tick(99);
  assert.equal(f.host.list()[0].state, "waiting_user");
  await f.tick(1);
  assert.equal(f.host.list()[0].state, "interrupted");
  assert(f.requests[0].signal.aborted);
});

for (const skew of [-5001, 1000, 20000])
  test(
    "leases: dual clock discontinuity seals the waiting task " + skew,
    async (t) => {
      const f = await setup(t);
      const { taskId, promptId } = await f.waiting();
      f.skew(skew);
      await assert.rejects(
        f.host.command(
          { kind: "decide", taskId, promptId, allow: true },
          signal,
        ),
      );
      await turn();
      assert.equal(f.host.list()[0].state, "interrupted");
      assert.equal(f.requests.length, 1);
    },
  );

test("leases: renewal failure during the cancelling write preserves proven cancellation", async (t) => {
  const pending = deferred<void>(),
    write = deferred<void>();
  let n = 0;
  const f = await setup(t, {
    async renew(target) {
      if (++n === 1) return receipt(target);
      await pending.promise;
      throw Error("disconnected");
    },
  });
  const { taskId } = await f.waiting();
  const commit = f.store.commit;
  f.store.commit = async (change, s) => {
    if (
      change.kind === "update" &&
      change.value.snapshot.state === "cancelling"
    )
      await write.promise;
    await commit(change, s);
  };
  await f.tick(4999);
  const stopping = f.host.command({ kind: "stop", taskId }, signal);
  await turn();
  assert(f.requests[1].signal.aborted);
  pending.resolve();
  await turn();
  write.resolve();
  await stopping;
  await turn();
  assert.equal(f.host.list()[0].state, "cancelled");
  assert.equal(f.results.size, 0);
});

test("leases: local-only inputs, unrelated calls and launch without a task never reach the transport", async (t) => {
  const f = await setup(t);
  const local = {
    kind: "local-reader",
    localId: "local:" + crypto.randomUUID(),
    localRevisionId: "revision:" + crypto.randomUUID(),
  };
  await assert.rejects(
    f.host.prepare(
      { kind: "sidebar", target: local as unknown as PackageTarget },
      signal,
    ),
  );
  const page = await f.connect();
  assert((await page.send("context.get")).ok);
  page.receive({
    method: "services.call",
    requestId: "local",
    params: { target: "reader.compare", input: {} },
  });
  await f.tick(10000);
  assert.equal(f.host.list().length, 0);
  assert.equal(f.requests.length, 0);
});

test("leases: no transport means no local fallback even for a registered operation", async (t) => {
  const f = await fixture(t, { renew: undefined });
  const page = await f.connect();
  assert(!(await page.send("services.call", call)).ok);
  assert.equal(f.state.executions, 0);
});

for (const committed of [false, true]) {
  test("leases: loss during final write, durable=" + committed, async (t) => {
    const ack = deferred<void>();
    const f = await setup(t, {
      hold: async () => origin + 1000,
      squares: createSquaresAdapter(),
    });
    const commit = f.store.commit;
    let pending: AbortSignal | undefined;
    f.store.commit = async (change, s) => {
      if (change.kind === "update" && change.items) {
        pending = s;
        if (committed) await commit(change, s);
        await ack.promise;
        if (committed) return;
      }
      await commit(change, s);
    };
    const published: string[] = [];
    f.host.watch(() => published.push(f.host.list()[0]?.result ?? "none"));
    const page = await f.connect();
    assert((await page.send("services.call", call)).ok);
    await turn();
    await f.tick(1);
    assert(pending && !pending.aborted);
    await f.tick(999);
    assert(pending.aborted);
    ack.resolve();
    await turn();
    await f.host.settled();
    const row = f.host.list()[0];
    assert.equal(row.state, committed ? "succeeded" : "interrupted");
    assert.equal(row.result, committed ? "expired" : undefined);
    assert(!published.includes("available"));
    assert.equal(f.results.size, 0);
    await assert.rejects(f.host.readResult({ taskId: row.taskId }, signal));
  });
}

test("leases: running work is fenced at the next checkpoint after failed renewal", async (t) => {
  const resume = deferred<void>();
  let n = 0,
    advanced = false;
  const f = await setup(t, {
    async renew(target) {
      if (++n > 1) throw Error("offline");
      return receipt(target);
    },
    async squares(count, run) {
      await run.checkpoint(1, count);
      await resume.promise;
      await run.checkpoint(2, count);
      advanced = true;
      return [];
    },
  });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  await turn();
  assert.equal(f.host.list()[0].state, "running");
  await f.tick(5000);
  resume.resolve();
  await turn();
  assert.equal(f.host.list()[0].state, "interrupted");
  assert(!advanced);
  await f.tick(5000);
  assert.equal(n, 2);
});

test("leases: approval refusal and invalid local deadline make zero requests", async (t) => {
  let consent = false;
  const f = await setup(t, {
    approve: async (action) => action.kind !== "call" || consent,
    hold: async () => Date.now(),
  });
  const page = await f.connect();
  assert(!(await page.send("services.call", call)).ok);
  consent = true;
  assert(!(await page.send("services.call", call)).ok);
  assert.equal(f.requests.length, 0);
  assert.equal(f.host.list().length, 0);
});

test("leases: a new identity signal cannot pick up an earlier writer's unresolved request", async (t) => {
  const late = deferred<PluginTaskLease>();
  let calls = 0;
  const f = await setup(t, {
    async renew(target) {
      return ++calls === 1 ? late.promise : receipt(target);
    },
  });
  const a = await f.connect();
  a.receive({ method: "services.call", requestId: "old", params: call });
  await turn();
  f.login.abort();
  await f.host.settled();
  assert(f.requests[0].signal.aborted);
  const next = await f.start();
  const b = await f.connect(f.sidebar, next.host);
  assert((await b.send("services.call", call, "new")).ok);
  late.resolve(receipt(f.target));
  await turn();
  assert.equal(calls, 2);
  assert.equal(next.host.list().length, 1);
  assert.deepEqual(f.host.list(), []);
});

test("leases: the earlier clock bound wins even inside the skew margin", async (t) => {
  const late = deferred<PluginTaskLease>();
  const f = await setup(t, { renew: () => late.promise });
  const page = await f.connect();
  page.receive({ method: "services.call", requestId: "late", params: call });
  await turn();
  await f.tick(13999);
  f.skew(1);
  late.resolve(receipt(f.target));
  await turn();
  assert(f.requests[0].signal.aborted);
  assert.equal(f.host.list().length, 0);
});

test("leases: two installations never share transport or revocation", async (t) => {
  const f = await setup(t);
  const a = await f.waiting();
  const item = f.data.list[0];
  assert(!("binding" in item));
  const other = {
    ...item,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    pluginId: "another",
  };
  f.data.list.push(other);
  f.data.catalogVersion++;
  await f.refresh();
  const page = await f.connect({
    kind: "sidebar",
    target: {
      ...f.target,
      installationId: other.installationId,
      revisionId: other.revisionId,
    },
  });
  assert((await page.send("services.call", call)).ok);
  await turn();
  await f.tick(1);
  assert.equal(f.requests.length, 2);
  f.host.revoke(f.target.installationId);
  assert(a.page.view.signal.aborted);
  assert(f.requests[0].signal.aborted);
  assert(!f.requests[1].signal.aborted);
  await f.tick(4999);
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[2].target.installationId, other.installationId);
});

test("leases: a live catalog mutation fences the response before a refresh callback", async (t) => {
  const delayed = deferred<PluginTaskLease>();
  const f = await setup(t, { renew: () => delayed.promise });
  const page = await f.connect();
  page.receive({ method: "services.call", requestId: "stale", params: call });
  await turn();
  f.data.list[0].enabled = false;
  delayed.resolve(receipt(f.target));
  await turn();
  assert(f.requests[0].signal.aborted);
  assert.equal(f.host.list().length, 0);
});

test(
  "leases: real timer renews a detached waiting task, then successful delivery ends occupancy",
  { timeout: 10000 },
  async (t) => {
    const renewed = deferred<void>();
    const starts: number[] = [];
    let last: AbortSignal | undefined;
    const f = await fixture(t, {
      squares: createSquaresAdapter({ confirmAfter: 1 }),
      async renew(target, s) {
        starts.push(performance.now());
        last = s;
        if (starts.length === 2) renewed.resolve();
        return receipt(target);
      },
    });
    const page = await f.connect();
    assert((await page.send("services.call", call)).ok);
    const row = await until(f.host, "waiting_user");
    page.view.close();
    await renewed.promise;
    assert.equal(starts.length, 2);
    assert(starts[1] - starts[0] >= 4995);
    t.diagnostic("renewal interval ms " + (starts[1] - starts[0]));
    await f.host.command(
      {
        kind: "decide",
        taskId: row.taskId,
        promptId: row.prompt!.id,
        allow: true,
      },
      signal,
    );
    await until(f.host, "succeeded");
    await turn();
    assert(last?.aborted);
    assert.equal(
      (await f.host.readResult({ taskId: row.taskId, limit: 1 }, signal)).items
        .length,
      1,
    );
  },
);

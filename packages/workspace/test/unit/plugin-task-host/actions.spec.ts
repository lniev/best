import assert from "node:assert/strict";
import { test } from "node:test";
import { createSquaresAdapter } from "../../../src/plugin-tasks";
import { call, deferred, fixture, signal, until } from "./fixture";

const waiting = () => createSquaresAdapter({ batchSize: 4, confirmAfter: 8 });

test("SDK cancellation is independently confirmed by the kernel for the original instance", async (t) => {
  const f = await fixture(t, { squares: waiting() });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const { taskId } = await until(f.host, "waiting_user");
  const response = await page.send("tasks.cancel", { taskId });
  assert(response.ok);
  await until(f.host, "cancelled", taskId);
  assert.deepEqual(
    f.approvals.map((a) => a.kind),
    ["launch", "call", "cancel"],
  );
  assert.deepEqual(f.approvals[2], {
    kind: "cancel",
    taskId,
    target: f.target,
    instanceId: page.runtime.instanceId,
  });
  assert((await page.send("tasks.cancel", { taskId })).ok);
  assert.equal(f.approvals.length, 3);
  assert.equal(f.results.size, 0);
});

test("denying a page cancellation keeps the prompt, a trusted stop is a different action", async (t) => {
  const f = await fixture(t, {
    squares: waiting(),
    approve: async (a) => a.kind !== "cancel",
  });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const { taskId } = await until(f.host, "waiting_user");
  const reply = await page.send("tasks.cancel", { taskId });
  assert(!reply.ok && reply.error.code === "DENIED");
  assert.equal(f.host.list()[0].state, "waiting_user");
  await f.host.command({ kind: "stop", taskId }, signal);
  await until(f.host, "cancelled", taskId);
});

test("upgrade closes SDK views and waits for the trusted decision without switching executors", async (t) => {
  const f = await fixture(t, { squares: waiting() });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const { taskId, prompt } = await until(f.host, "waiting_user");
  assert(prompt);
  const id = f.target.installationId;
  let done = false;
  const ready = f.host.beginUpgrade(id, signal).then((release) => {
    done = true;
    return release;
  });
  assert(page.view.signal.aborted);
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  await assert.rejects(
    f.host.command(
      { kind: "decide", taskId, promptId: "wrong", allow: true },
      signal,
    ),
  );
  assert(!done);
  const command = {
    kind: "decide",
    taskId,
    promptId: prompt.id,
    allow: true,
  } as const;
  await f.host.command(command, signal);
  await assert.rejects(f.host.command(command, signal));
  const release = await ready;
  assert.equal(f.host.list()[0].state, "succeeded");
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  release();
  release();
  const view = await f.host.prepare(f.sidebar, signal);
  view.close();
});

test("upgrade cancellation releases the gate, revocation preempts the next drain", async (t) => {
  const f = await fixture(t, { squares: waiting() });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  await until(f.host, "waiting_user");
  const id = f.target.installationId;
  const cancel = new AbortController();
  const first = f.host.beginUpgrade(id, cancel.signal);
  cancel.abort();
  await assert.rejects(first);
  (await f.host.prepare(f.sidebar, signal)).close();
  const second = f.host.beginUpgrade(id, signal);
  f.host.revoke(id);
  await assert.rejects(second);
  await f.host.settled();
  assert.deepEqual(f.host.list(), []);
  assert(
    [...f.records.values()].every(
      (r) => "status" in r && r.status === "revoked",
    ),
  );
});

test("a resumed subscription delivers the current sequence, and disconnect stops further delivery", async (t) => {
  const f = await fixture(t, { squares: waiting() });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const row = await until(f.host, "waiting_user");
  page.view.close();
  const panel = await f.connect({ kind: "list", taskId: row.taskId });
  const ack = await panel.send(
    "tasks.subscribe",
    { taskId: row.taskId, after: 0 },
    "subscription",
  );
  assert(ack.ok);
  await new Promise((resolve) => setTimeout(resolve, 70));
  const event = panel.frames.at(-1);
  assert(event && "event" in event && event.subscriptionId === "subscription");
  assert.equal(event.data.seq, row.seq);
  assert.equal(event.data.state, row.state);
  assert((await panel.send("disconnect")).ok);
  assert(panel.view.signal.aborted);
  const count = panel.frames.length;
  await f.host.command(
    {
      kind: "decide",
      taskId: row.taskId,
      promptId: row.prompt!.id,
      allow: false,
    },
    signal,
  );
  await until(f.host, "failed");
  assert.equal(panel.frames.length, count);
});

test("revocation during page reads drops results and blocks the previous installation", async (t) => {
  const f = await fixture(t);
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const { taskId } = await until(f.host, "succeeded");
  const gate = deferred();
  const read = f.store.read;
  f.store.read = async (...args) => {
    const result = await read(...args);
    await gate.promise;
    return result;
  };
  const pending = f.host.readResult({ taskId }, signal);
  f.host.revoke(f.target.installationId);
  assert(page.view.signal.aborted);
  gate.resolve();
  await assert.rejects(pending);
  await f.host.settled();
  assert.equal(f.results.size, 0);
  await f.host.refresh();
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  const item = f.data.list[0];
  assert(!("binding" in item));
  item.version++;
  item.revisionId = crypto.randomUUID();
  f.data.catalogVersion++;
  await f.host.refresh();
  const next = {
    ...f.target,
    version: item.version,
    revisionId: item.revisionId,
  };
  (await f.host.prepare({ kind: "sidebar", target: next }, signal)).close();
  await assert.rejects(f.host.prepare(f.sidebar, signal));
});

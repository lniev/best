import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pluginSdkContextSchema,
  pluginTaskSnapshotSchema,
  PLUGIN_SQUARES_TARGET,
} from "@best/contracts";
import { createSquaresAdapter } from "../../../src/plugin-tasks";
import { anchor, call, fixture, signal, until } from "./fixture";

test("closing the panel preserves a real task, a trusted card, stable rows and paged results", async (t) => {
  const f = await fixture(t);
  const page = await f.connect(f.chat);
  const response = await page.send("services.call", call, "first");
  assert(response.ok);
  const { taskId } = pluginTaskSnapshotSchema.parse(response.data);
  page.view.close();
  assert(!f.login.signal.aborted);
  const row = await until(f.host, "succeeded", taskId);
  assert.equal(f.host.list(), f.host.list());
  assert.deepEqual(row, {
    installationId: f.target.installationId,
    taskId,
    seq: row.seq,
    state: "succeeded",
    operation: PLUGIN_SQUARES_TARGET,
    canOpen: true,
    canRead: true,
    canCancel: false,
    percent: 100,
    result: "available",
  });
  assert.deepEqual(await f.host.cards(anchor, signal), [
    { taskId, seq: row.seq, state: "succeeded", percent: 100, canOpen: true },
  ]);
  const first = await f.host.readResult({ taskId, limit: 30 }, signal);
  assert.equal(first.items.length, 30);
  assert(first.nextCursor);
  const last = await f.host.readResult(
    { taskId, cursor: first.nextCursor },
    signal,
  );
  assert.deepEqual(last.items.at(-1), { index: 47, square: 2209 });
  const panel = await f.connect({ kind: "card", taskId, anchor });
  assert.equal(panel.view.target.viewId, "panel");
  const reply = await panel.send("context.get");
  assert(reply.ok);
  const context = pluginSdkContextSchema.parse(reply.data);
  assert.equal(context.taskId, taskId);
  assert(!context.capabilities.some((c) => c.action === "services.call"));
  const denied = await panel.send("services.call", call);
  assert(!denied.ok && denied.error.code === "DENIED");
  assert.deepEqual((await panel.send("tasks.get", { taskId })).ok, true);
  for (const privateValue of [
    anchor.conversationId,
    anchor.messageId,
    f.target.revisionId,
    f.target.installationId,
    "login-a",
    "device-a",
    "untrusted",
  ])
    assert(!JSON.stringify(panel.frames).includes(privateValue));
  await f.host.command({ kind: "clear", taskId }, signal);
  assert.equal(f.host.list()[0].result, "expired");
  await assert.rejects(
    f.host.readResult({ taskId, cursor: first.nextCursor }, signal),
    { code: "RESULT_EXPIRED" },
  );
  assert.equal(f.results.size, 0);
  assert.equal(f.state.executions, 1);
});

test("sidebar and chat share idempotency, never move an anchor or inherit a task", async (t) => {
  const f = await fixture(t);
  const page = await f.connect();
  const context = await page.send("context.get");
  assert(
    context.ok &&
      pluginSdkContextSchema.parse(context.data).taskId === undefined,
  );
  assert((await page.send("services.call", call, "same")).ok);
  const first = await until(f.host, "succeeded");
  const chat = await f.connect(f.chat);
  assert((await chat.send("services.call", call, "same")).ok);
  assert.equal(f.state.executions, 1);
  assert.deepEqual(await f.host.cards(anchor, signal), []);
  await assert.rejects(
    f.host.prepare({ kind: "card", taskId: first.taskId, anchor }, signal),
  );
  assert((await chat.send("services.call", call, "new")).ok);
  const second = f.host.list().find((r) => r.taskId !== first.taskId)!;
  await until(f.host, "succeeded", second.taskId);
  const panel = await f.connect({ kind: "list", taskId: second.taskId });
  const other = await panel.send("tasks.get", { taskId: first.taskId });
  assert(!other.ok && other.error.code === "DENIED");
  assert.deepEqual(
    (await f.host.cards(anchor, signal)).map((r) => r.taskId),
    [second.taskId],
  );
  f.state.history = false;
  await assert.rejects(f.host.cards(anchor, signal));
  await assert.rejects(
    f.host.prepare({ kind: "card", taskId: second.taskId, anchor }, signal),
  );
  assert.equal(f.host.list().length, 2);
});

test("release retains results and receipts, a fresh owner recovers, logout purges", async (t) => {
  const f = await fixture(t);
  const page = await f.connect();
  assert((await page.send("services.call", call, "accepted")).ok);
  const row = await until(f.host, "succeeded");
  f.login.abort("best:plugin-tasks:release");
  await f.host.settled();
  assert(page.view.signal.aborted);
  assert.deepEqual(f.host.list(), []);
  assert.equal(f.results.size, 1);
  assert.equal(f.records.size, 1);
  const next = await f.start();
  assert.deepEqual(next.host.list(), [row]);
  const reopened = await f.connect(f.sidebar, next.host);
  const same = await reopened.send("services.call", call, "accepted");
  assert(
    same.ok && pluginTaskSnapshotSchema.parse(same.data).taskId === row.taskId,
  );
  assert.equal(f.state.executions, 1);
  const result = await next.host.readResult(
    { taskId: row.taskId, limit: 1 },
    signal,
  );
  assert.equal(result.items[0].square, 1);
  next.login.abort();
  await next.host.settled();
  assert(reopened.view.signal.aborted);
  assert.equal(f.results.size, 0);
  assert.equal(f.records.size, 0);
});

test("an interrupted release is never replayed, explicit dispose purges", async (t) => {
  const f = await fixture(t, {
    squares: createSquaresAdapter({ confirmAfter: 2 }),
  });
  const page = await f.connect();
  assert((await page.send("services.call", call, "held")).ok);
  const { taskId } = await until(f.host, "waiting_user");
  f.login.abort("best:plugin-tasks:release");
  await f.host.settled();
  const next = await f.start();
  assert.equal(next.host.list()[0].state, "interrupted");
  assert.equal(next.host.list()[0].taskId, taskId);
  next.host.dispose();
  await next.host.settled();
  assert.equal(f.records.size, 0);
});

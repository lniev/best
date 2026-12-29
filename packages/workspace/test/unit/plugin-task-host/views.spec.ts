import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginSdkContextSchema } from "@best/contracts";
import { createPluginRuntime } from "../../../src/plugin-runtime";
import { anchor, call, deferred, fixture, signal } from "./fixture";

test("all six target fields and the launch surface are checked before approval", async (t) => {
  const f = await fixture(t);
  for (const changed of [
    { installationId: crypto.randomUUID() },
    { userId: 42 },
    { version: 1 },
    { revisionId: crypto.randomUUID() },
    { packageDigest: "0".repeat(64) },
    { viewId: "panel" },
    { viewId: "progress" },
  ]) {
    await assert.rejects(
      f.host.prepare(
        { kind: "sidebar", target: { ...f.target, ...changed } },
        signal,
      ),
    );
  }
  const spoof = { ...f.sidebar, anchor };
  await assert.rejects(f.host.prepare(spoof, signal));
  assert.equal(f.approvals.length, 0);
  await assert.rejects(
    f.host.prepare(
      { ...f.chat, anchor: { ...anchor, messageId: crypto.randomUUID() } },
      signal,
    ),
  );
  const real = await f.connect({
    ...f.chat,
    target: { ...f.target, viewId: "panel" },
  });
  const reply = await real.send("views.open", { target: "main" });
  assert(!reply.ok && reply.error.code === "DENIED");
  assert.deepEqual(f.opened, []);
});

test("only the original matching proof can connect once, lost source invalidates the view", async (t) => {
  const f = await fixture(t);
  const first = await f.connect();
  for (const cloned of [false, true]) {
    const ticket = await f.host.prepare(f.sidebar, signal);
    const target = cloned
      ? ticket.target
      : { ...ticket.target, viewId: "panel" };
    const runtime = await createPluginRuntime({
      target,
      signal: ticket.signal,
      resources: { ...target, files: f.files },
    });
    ticket.attach(
      cloned ? { ...runtime } : runtime,
      first.link,
      first.platform,
    );
    assert(ticket.signal.aborted);
  }
  assert.throws(() =>
    first.view.attach(first.runtime, first.link, first.platform),
  );
  assert(first.view.signal.aborted);
  const second = await f.connect();
  f.state.active = false;
  second.receive({
    method: "services.call",
    params: call,
    requestId: "invalid",
  });
  assert(second.view.signal.aborted);
  assert.equal(f.state.executions, 0);
});

test("missing adapter, missing launch proof and missing per-action grants fail closed", async (t) => {
  const unregistered = await fixture(t, { squares: undefined });
  const page = await unregistered.connect();
  const response = await page.send("services.call", call);
  assert(!response.ok && response.error.code === "UNSUPPORTED");
  assert.equal(unregistered.records.size, 0);
  const denied = await fixture(t, {
    approve: async () => {
      throw new Error("private");
    },
  });
  await assert.rejects(denied.host.prepare(denied.sidebar, signal), {
    message: "DENIED",
  });
  const restricted = await fixture(t, {
    authorize: (_, c) => c.action === "tasks.observe",
  });
  const view = await restricted.connect();
  const context = await view.send("context.get");
  assert(context.ok);
  assert.deepEqual(
    pluginSdkContextSchema
      .parse(context.data)
      .capabilities.map((c) => c.action),
    ["tasks.observe"],
  );
  const callReply = await view.send("services.call", call);
  assert(!callReply.ok && callReply.error.code === "DENIED");
  assert.equal(restricted.approvals.length, 1);
});

test("views.open verifies a separate action for this exact instance and target", async (t) => {
  const f = await fixture(t);
  const page = await f.connect(f.chat);
  const opened = await page.send("views.open", { target: "panel" });
  assert(opened.ok && opened.data === true);
  assert.deepEqual(f.opened, [{ ...f.target, viewId: "panel" }]);
  assert.deepEqual(f.approvals.at(-1), {
    kind: "open",
    target: f.target,
    instanceId: page.runtime.instanceId,
    viewId: "panel",
  });
  const untrusted = await fixture(t, {
    approve: async (a) => a.kind !== "open",
  });
  const blocked = await (
    await untrusted.connect()
  ).send("views.open", { target: "panel" });
  assert(blocked.ok && blocked.data === false);
  assert.deepEqual(untrusted.opened, []);
});

test("port loss before approval aborts the prompt, drops late replies and never dispatches", async (t) => {
  const prompt = deferred<AbortSignal>();
  const late = deferred<boolean>();
  const f = await fixture(t, {
    approve: async (a, s) => {
      if (a.kind !== "call") return true;
      prompt.resolve(s);
      return late.promise;
    },
  });
  const page = await f.connect();
  const count = page.frames.length;
  page.receive({ method: "services.call", params: call, requestId: "before" });
  const active = await prompt.promise;
  page.lost();
  assert(active.aborted && page.view.signal.aborted);
  late.resolve(true);
  await new Promise((resolve) => setImmediate(resolve));
  await f.host.settled();
  assert.equal(f.state.executions, 0);
  assert.equal(page.frames.length, count);
  assert.deepEqual(f.host.list(), []);
  const reopened = await f.connect();
  const status = await reopened.send("tasks.lookup", {
    target: call.target,
    requestId: "before",
  });
  assert(status.ok);
  assert.deepEqual(status.data, { status: "not_accepted" });
});

test("chat acceptance rechecks a trusted persisted message after the call prompt", async (t) => {
  const f = await fixture(t);
  const page = await f.connect(f.chat);
  f.state.history = false;
  const reply = await page.send("services.call", call);
  assert(!reply.ok && reply.error.code === "DENIED");
  assert.equal(f.state.executions, 0);
  assert.deepEqual(f.host.list(), []);
});

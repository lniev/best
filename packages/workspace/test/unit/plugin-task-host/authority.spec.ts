import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginSdkContextSchema } from "@best/contracts";
import {
  createPluginTaskHost,
  type PluginTaskView,
} from "../../../src/plugin-task-host";
import { anchor, call, deferred, fixture, signal, until } from "./fixture";

test("login, device and storage scope must match and remain current", async (t) => {
  const f = await fixture(t);
  const same = f.store.scope;
  for (const wrong of [
    { ...same, userId: 39 },
    { ...same, deviceScope: "other" },
    { ...same, loginScope: "new-login" },
    null,
  ]) {
    f.state.current = wrong;
    await assert.rejects(createPluginTaskHost(f.options, f.store), {
      code: "STALE_CONTEXT",
    });
    await assert.rejects(f.host.prepare(f.sidebar, signal));
  }
  f.state.current = same;
  await assert.rejects(
    createPluginTaskHost(f.options, {
      ...f.store,
      scope: { ...same, loginScope: "wrong" },
    }),
  );
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const row = await until(f.host, "succeeded");
  f.state.current = { ...same, loginScope: "fresh" };
  await f.host.refresh();
  assert(page.view.signal.aborted);
  assert.deepEqual(f.host.list(), []);
  await assert.rejects(f.host.readResult({ taskId: row.taskId }, signal));
});

test("suspension seals pending launches, expired leases and catalog rollback cannot resume a view", async (t) => {
  const prompt = deferred<AbortSignal>();
  const late = deferred<boolean>();
  const f = await fixture(t, {
    approve: async (_, s) => {
      prompt.resolve(s);
      return late.promise;
    },
  });
  const opening = f.host.prepare(f.sidebar, signal);
  const waiting = await prompt.promise;
  f.host.suspend();
  assert(waiting.aborted);
  late.resolve(true);
  await assert.rejects(opening);
  f.state.at = Date.now() - 16000;
  await f.host.refresh();
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  f.state.at = Date.now();
  f.data.catalogVersion--;
  await f.host.refresh();
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  f.data.catalogVersion++;
  await f.host.refresh();
  const view = await f.host.prepare(f.sidebar, signal);
  f.data.list[0].enabled = false;
  f.data.catalogVersion++;
  await f.host.refresh();
  assert(view.signal.aborted);
});

test("revocation while suspended blocks this revision, not a newer enabled version", async (t) => {
  const f = await fixture(t);
  f.host.suspend();
  f.host.revoke(f.target.installationId);
  await f.host.refresh();
  await assert.rejects(f.host.prepare(f.sidebar, signal));
  f.data.list[0].version++;
  f.data.catalogVersion++;
  await f.host.refresh();
  const next = await f.host.prepare(
    { kind: "sidebar", target: { ...f.target, version: 3 } },
    signal,
  );
  next.close();
});

test("revocation cancels a pending trusted command even if the confirmation UI never answers", async (t) => {
  const prompt = deferred<AbortSignal>();
  const late = deferred<boolean>();
  const f = await fixture(t, {
    approve: async (a, s) => {
      if (a.kind !== "clear") return true;
      prompt.resolve(s);
      return late.promise;
    },
  });
  const page = await f.connect();
  assert((await page.send("services.call", call)).ok);
  const row = await until(f.host, "succeeded");
  const action = f.host.command({ kind: "clear", taskId: row.taskId }, signal);
  const current = await prompt.promise;
  f.host.revoke(f.target.installationId);
  assert(current.aborted);
  await assert.rejects(action);
  late.resolve(true);
  assert.deepEqual(f.host.list(), []);
});

test("unrelated messages skip history reads and a failed jump loses its ticket", async (t) => {
  let checks = 0;
  const f = await fixture(t, {
    verifyAnchor: async () => {
      checks++;
      return true;
    },
  });
  assert.deepEqual(await f.host.cards(anchor, signal), []);
  assert.equal(checks, 0);
  const source = await f.connect();
  let ticket: PluginTaskView | undefined;
  source.platform.openView = async (_, __, prepare) => {
    assert(prepare);
    ticket = await prepare();
    return false;
  };
  const reply = await source.send("views.open", { target: "panel" });
  assert(reply.ok && reply.data === false);
  assert(ticket?.signal.aborted);
});

test("a verified SDK jump has its own one-shot ticket, without the previous chat origin", async (t) => {
  const f = await fixture(t);
  const page = await f.connect(f.chat);
  let ticket: PluginTaskView | undefined;
  let captured: (() => Promise<PluginTaskView>) | undefined;
  page.platform.openView = async (target, _, prepare) => {
    assert(prepare);
    captured = prepare;
    ticket = await prepare();
    assert.deepEqual(ticket.target, target);
    await assert.rejects(prepare());
    return true;
  };
  const response = await page.send("views.open", { target: "panel" });
  assert(response.ok && response.data === true);
  assert(ticket && captured);
  await assert.rejects(captured());
  page.view.close();
  const panel = await f.attach(ticket);
  const context = await panel.send("context.get");
  assert(context.ok);
  assert.equal(pluginSdkContextSchema.parse(context.data).taskId, undefined);
  assert((await panel.send("services.call", call)).ok);
  await until(f.host, "succeeded");
  assert.deepEqual(await f.host.cards(anchor, signal), []);
  assert.deepEqual(
    f.approvals.map((a) => a.kind),
    ["launch", "open", "call"],
  );
});

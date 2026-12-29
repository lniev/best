import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { rendererSource } from "../../../src/plugin-runtime/renderer-source";

// Deterministic protocol tests. Only run the checked-in fixed renderer with
// a synthetic empty document and controllable clocks, never the Blob script.
function setup(origin = "null") {
  type Report = { data: unknown; ports: unknown[] };
  const ticks = new Set<() => void>();
  const status: string[] = [];
  const sent: unknown[][] = [];
  const revoked: string[] = [];
  const events = new Map<string, () => void>();
  const count = { workers: 0, terminated: 0, closed: 0 };
  const port = {
    onmessage: undefined as ((event: Report) => void) | undefined,
    postMessage(data: unknown[]) {
      sent.push(data);
    },
    close() {
      count.closed++;
    },
  };
  let connect: (data: Report) => void;
  class Worker {
    set onmessage(callback: typeof connect) {
      connect = callback;
    }
    constructor() {
      count.workers++;
    }
    terminate() {
      count.terminated++;
    }
  }
  const plan = {
    nodes: [],
    styles: [],
    images: [],
    scripts: [],
    workerSource: "",
    prefix: "this:",
  };
  const body = { inert: false, replaceChildren() {} };
  const document = {
    currentScript: {
      previousElementSibling: { textContent: JSON.stringify(plan) },
    },
    body,
  };
  runInNewContext(rendererSource, {
    self: { origin },
    top: {},
    parent: { parent: { postMessage: (s: string) => status.push(s) } },
    document,
    Worker,
    Blob,
    AbortController,
    MessageChannel,
    URL: {
      createObjectURL: () => "blob:one",
      revokeObjectURL: (s: string) => revoked.push(s),
    },
    setTimeout: (fn: () => void) => {
      ticks.add(fn);
      return fn;
    },
    clearTimeout: (fn: () => void) => ticks.delete(fn),
    performance: { now: () => 0 },
    addEventListener: (name: string, fn: () => void) => events.set(name, fn),
  });
  return {
    count,
    status,
    sent,
    body,
    revoked,
    ticks,
    connect() {
      connect!({ data: "port", ports: [port] });
    },
    reply(data: unknown, ports: unknown[] = []) {
      port.onmessage!({ data, ports });
    },
    hide() {
      events.get("pagehide")!();
    },
    tick() {
      assert.equal(ticks.size, 1);
      const fn = [...ticks][0];
      ticks.delete(fn);
      fn();
    },
  };
}

test("a non-opaque document gets no worker", () => {
  const env = setup("https://host.invalid");
  assert.equal(env.count.workers, 0);
  assert.deepEqual(env.status, ["this:unsupported"]);
});

test("only the matching reply enables controls, missed heartbeat tears down once", () => {
  const env = setup();
  env.connect();
  assert.equal(env.body.inert, true);
  assert.equal(env.sent[0][1], "start");
  assert.deepEqual(env.status, []);
  env.reply("[1,[]]");
  assert.equal(env.body.inert, false);
  env.tick();
  assert.equal(env.sent[1][1], "ping");
  env.tick();
  env.reply("[2,[]]");
  env.hide();
  assert.deepEqual(env.status, ["this:ready", "this:timeout"]);
  assert.deepEqual(env.count, { workers: 1, terminated: 1, closed: 1 });
  assert.deepEqual(env.revoked, ["blob:one"]);
  assert.equal(env.ticks.size, 0);
});

test("pagehide invalidates pending setup, pending acknowledgement and running views", () => {
  for (const phase of ["created", "connected", "running"]) {
    const env = setup();
    if (phase !== "created") env.connect();
    if (phase === "running") env.reply("[1,[]]");
    env.hide();
    if (phase === "created") env.connect();
    else env.reply("[1,[]]");
    assert.equal(env.ticks.size, 0);
    assert.equal(env.count.terminated, 1);
    assert.equal(env.count.closed, phase === "created" ? 0 : 1);
    assert.deepEqual(env.revoked, ["blob:one"]);
    assert.deepEqual(env.status, phase === "running" ? ["this:ready"] : []);
  }
});

test("rejects malformed, unsolicited and transferred commands", () => {
  for (const bad of [
    null,
    "broken",
    "[2,[]]",
    "[1,{}]",
    '[1,[["text","missing","x"]]]',
    " ".repeat(1600001),
  ]) {
    const env = setup();
    env.connect();
    env.reply(bad);
    assert.deepEqual(env.status, ["this:blocked"]);
    assert.equal(env.count.terminated, 1);
  }
  const env = setup();
  env.connect();
  env.reply("[1,[]]", [{}]);
  assert.deepEqual(env.status, ["this:blocked"]);
  const replay = setup();
  replay.connect();
  replay.reply("[1,[]]");
  replay.reply("[1,[]]");
  assert.deepEqual(replay.status, ["this:ready", "this:blocked"]);
});

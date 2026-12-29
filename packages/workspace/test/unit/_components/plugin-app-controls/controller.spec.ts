import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type {
  AppTool,
  AppSources,
  AppPanel,
} from "../../../../src/plugin-app-host";
import {
  createControls,
  type Screen,
  type AppControlsPort,
} from "../../../../src/_components/plugin-app-controls/controller";

const tool: AppTool = {
  link: {
    ref: "listEvents",
    linkId: crypto.randomUUID(),
    toolId: "mcp.t00000000000040008000000000000001@2",
    revision: 7,
  },
  connectionId: crypto.randomUUID(),
  serviceId: crypto.randomUUID(),
  service: "日历",
  name: "listEvents",
  origin: "https://calendar.example.org",
  hasCredential: true,
};
const input: Extract<AppPanel, { kind: "input" }> = {
  kind: "input",
  key: crypto.randomUUID(),
  fields: {
    type: "object",
    additionalProperties: false,
    properties: { future: { type: "boolean" } },
    required: ["future"],
  },
  expiresAt: "2099-01-01T00:00:00Z",
};
const approval: Extract<AppPanel, { kind: "approval" }> = {
  kind: "approval",
  key: crypto.randomUUID(),
  tool,
  args: { future: false },
  expiresAt: input.expiresAt,
};
const output = { events: [{ title: "example" }] };
const click = (isTrusted = true, detail = 1) =>
  ({ type: "click", isTrusted, detail }) as MouseEvent;

function setup(t: TestContext, change: Partial<AppControlsPort> = {}) {
  const origin = new AbortController(),
    instance = new AbortController();
  const sources: AppSources = {
    at: {
      installationId: crypto.randomUUID(),
      expectedVersion: 4,
      expectedRevisionId: crypto.randomUUID(),
    },
    sidebarView: "month",
    signal: origin.signal,
    current: () => !origin.signal.aborted,
    tools: [tool],
  };
  let screen!: Screen;
  const actions: string[] = [];
  const controls = createControls(
    {
      signal: instance.signal,
      current: () => true,
      async sources() {
        actions.push("sources");
        return sources;
      },
      async input(list, chosen) {
        assert.equal(list, sources);
        assert.equal(chosen, tool);
        actions.push("input");
        controls.clear();
        controls.present(input);
      },
      async prepare(key, args) {
        assert.equal(key, input.key);
        assert.deepEqual(args, approval.args);
        actions.push("prepare");
        controls.clear();
        controls.present(approval);
      },
      async decide(key, decision) {
        assert.equal(key, approval.key);
        actions.push(decision);
        controls.clear();
        if (decision === "allow") controls.present({ kind: "result", output });
      },
      close() {
        actions.push("close");
      },
      ...change,
    },
    (value) => {
      screen = value;
    },
  );
  t.after(() => controls.close());
  async function choose() {
    await controls.query(screen, click());
    await controls.select(screen, tool, click());
  }
  async function review() {
    await choose();
    await controls.prepare(screen, approval.args, click());
  }
  return {
    controls,
    origin,
    instance,
    actions,
    sources,
    choose,
    review,
    get: () => screen,
  };
}

test("no implicit selection; synthetic, reused, double and copied-source events cannot advance", async (t) => {
  const f = setup(t);
  const { controls, get } = f;
  assert.equal(get().kind, "idle");
  await controls.query(get(), click(false));
  assert.deepEqual(f.actions, []);
  const event = click();
  await controls.query(get(), event);
  const options = get();
  assert.equal(options.kind, "options");
  await controls.select(options, { ...tool }, click());
  await controls.select(options, tool, event);
  await controls.select(options, tool, click(true, 2));
  assert.deepEqual(f.actions, ["sources"]);
  await controls.select(options, tool, click());
  await controls.select(options, tool, click());
  assert.equal(get().kind, "input");
  assert.deepEqual(f.actions, ["sources", "input"]);
  assert.equal("key" in get(), false);
});

test("a denied approval consumes the old decision and requires a fresh choice", async (t) => {
  const f = setup(t);
  await f.review();
  const old = f.get();
  assert.deepEqual(old, { kind: "approval", tool, args: { future: false } });
  await f.controls.decide(old, "deny", click());
  await f.controls.decide(old, "allow", click());
  assert.equal(f.get().kind, "idle");
  assert.deepEqual(f.actions, ["sources", "input", "prepare", "deny"]);
});

test("a click is consumed synchronously and the exact result is cleared on revoke", async (t) => {
  const f = setup(t);
  await f.review();
  const old = f.get();
  const first = f.controls.decide(old, "allow", click());
  assert.deepEqual(f.get(), { kind: "pending", action: "allow" });
  await f.controls.decide(old, "allow", click());
  await first;
  assert.deepEqual(f.get(), { kind: "result", tool, output });
  f.origin.abort();
  assert.deepEqual(f.get(), { kind: "closed" });
  assert.deepEqual(f.actions, [
    "sources",
    "input",
    "prepare",
    "allow",
    "close",
  ]);
});

test("cancelled source requests cannot replace a fresh display or cause an input", async (t) => {
  const ticket = Promise.withResolvers<AppSources>();
  const f = setup(t, { sources: () => ticket.promise });
  const loading = f.controls.query(f.get(), click());
  f.controls.cancel(f.get());
  ticket.resolve(f.sources);
  await loading;
  assert.equal(f.get().kind, "idle");
  assert.deepEqual(f.actions, []);
});

test("expired choices can only be re-read, expired forms and previous keys never submit", async (t) => {
  const f = setup(t);
  await f.controls.query(f.get(), click());
  const previous = f.get();
  f.origin.abort();
  await f.controls.select(previous, tool, click());
  assert.equal(f.get().kind, "idle");
  const second = setup(t);
  await second.choose();
  const form = second.get();
  second.origin.abort();
  await second.controls.prepare(form, approval.args, click());
  assert.deepEqual(second.actions, ["sources", "input", "close"]);
});

test("invalid arguments never reach prepare", async (t) => {
  const f = setup(t);
  await f.choose();
  await f.controls.prepare(f.get(), { future: false, newKey: true }, click());
  assert.deepEqual(f.actions, ["sources", "input", "close"]);
});

test("wrong-source, wrong-argument and unexpected panels close without a decision", async (t) => {
  for (const panel of [
    { ...approval, args: { future: true } },
    { ...approval, tool: { ...tool, origin: "https://other.example" } },
    { kind: "result" as const, output },
  ]) {
    const f = setup(t, {
      async prepare() {
        f.controls.present(panel);
      },
    });
    await f.review();
    assert.deepEqual(f.get(), { kind: "closed" });
    assert.deepEqual(f.actions, ["sources", "input", "close"]);
  }
});

test("view loss synchronously clears a pending decision and ignores late delivery", async (t) => {
  const ticket = Promise.withResolvers<void>();
  const f = setup(t, {
    async decide() {
      await ticket.promise;
      f.controls.present({ kind: "result", output });
    },
  });
  await f.review();
  const pending = f.controls.decide(f.get(), "allow", click());
  f.instance.abort();
  assert.deepEqual(f.get(), { kind: "closed", uncertain: true });
  ticket.resolve();
  await pending;
  assert.deepEqual(f.get(), { kind: "closed", uncertain: true });
  assert.equal(f.actions.filter((v) => v === "close").length, 1);
});

test("failed input never retains the server message or retries", async (t) => {
  let calls = 0;
  const f = setup(t, {
    async input() {
      calls++;
      throw Error("private body");
    },
  });
  await f.choose();
  assert.equal(calls, 1);
  assert.deepEqual(f.get(), { kind: "closed" });
});

test("a result expires locally even with a platform that missed its own timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = setup(t);
  await f.review();
  await f.controls.decide(f.get(), "allow", click());
  assert.equal(f.get().kind, "result");
  t.mock.timers.tick(30000);
  assert.deepEqual(f.get(), { kind: "closed" });
});

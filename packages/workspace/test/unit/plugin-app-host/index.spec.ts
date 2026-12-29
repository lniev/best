import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { validatePluginPackage, type PluginAppApproval } from "@best/contracts";
import {
  createPluginAppHost,
  type AppAction,
  type AppPanel,
  type AppPost,
  type AppSources,
  type AppTool,
} from "../../../src/plugin-app-host";

const manifest = {
  schemaVersion: 1,
  id: "calendar",
  name: "Calendar",
  packageVersion: "1.0.0",
  views: [
    {
      id: "month",
      surface: "workspace",
      kind: "page",
      source: { type: "bundle", path: "ui/index.html" },
    },
  ],
  entrypoints: { sidebar: { view: "month" }, chat: { tools: ["days"] } },
  mcp: [{ id: "work", label: "Untrusted", transport: "remote" }],
  tools: [{ id: "days", binding: "work", name: "listEvents" }],
};
const closed = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  additionalProperties: false,
  required: Object.keys(properties),
});
const fields = closed({
  days: { type: "array", items: closed({ active: { type: "boolean" } }) },
});
const values = () => ({ days: [{ active: true }] });
const uuid = () => crypto.randomUUID();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const pack = await validatePluginPackage([
    {
      path: "plugin.json",
      kind: "file",
      bytes: Buffer.from(JSON.stringify(manifest)),
    },
    {
      path: "ui/index.html",
      kind: "file",
      bytes: Buffer.from("<main>Calendar</main>"),
    },
  ]);
  const target = {
    userId: 7,
    installationId: uuid(),
    revisionId: uuid(),
    version: 2,
    packageDigest: pack.digest,
    viewId: "month",
  };
  const resources = {
    ...target,
    files: pack.files.map((f) => ({
      path: f.path,
      base64: Buffer.from(f.bytes).toString("base64"),
    })),
  };
  const login = {
    userId: 7,
    sessionId: uuid(),
    expiresAt: Date.now() + 300000,
  };
  const at = {
    installationId: target.installationId,
    expectedRevisionId: target.revisionId,
    expectedVersion: 2,
  };
  const tool: AppTool = {
    link: {
      ref: "days",
      linkId: uuid(),
      revision: 3,
      toolId: "mcp.t" + uuid().replaceAll("-", "") + "@1",
    },
    connectionId: uuid(),
    serviceId: uuid(),
    name: "listEvents",
    service: "Calendar",
    origin: "https://calendar.example.org",
    hasCredential: true,
  };
  const { link, ...info } = tool;
  const expiresAt = new Date(Date.now() + 30000).toISOString();
  const input = {
    at,
    viewId: "month",
    link,
    requestId: uuid(),
    inputSchema: structuredClone(fields),
    expiresAt,
  };
  const approval: PluginAppApproval = {
    ...info,
    revision: link.revision,
    toolId: link.toolId,
    phase: "invoke",
    viewId: "month",
    requestId: input.requestId,
    approvalId: uuid(),
    callId: uuid(),
    expiresAt,
    source: {
      kind: "plugin",
      installationId: target.installationId,
      revisionId: target.revisionId,
      linkId: link.linkId,
      ref: link.ref,
    },
    arguments: values(),
  };
  const result = {
    requestId: input.requestId,
    callId: approval.callId,
    output: { count: 3 },
  };
  const lifetime = new AbortController(),
    invalidated = new AbortController();
  const events: string[] = [];
  const state = {
    login,
    shown: false,
    current: true,
    valid: true,
    panel: null as AppPanel | null,
    closeKey: uuid(),
    extra: false,
    wrongRequest: false,
    held: false,
    early: false,
    noConfirm: false,
    rejectDisplay: false,
    wrongDenial: false,
    lateReady: false,
    wrongHeader: false,
  };
  const sources: AppSources = {
    at,
    sidebarView: "month",
    tools: [tool],
    signal: invalidated.signal,
    current: () => state.valid,
  };
  const gestures = new WeakMap<object, AppAction>();
  const gesture = (kind: AppAction) => {
    const key = {};
    gestures.set(key, kind);
    return key;
  };
  let channel!: ReadableStreamDefaultController<Uint8Array>;
  const raw = new ReadableStream<Uint8Array>({
    start(c) {
      channel = c;
    },
    cancel() {
      events.push("cancel");
    },
  });
  const send = (data: unknown) =>
    channel.enqueue(new TextEncoder().encode(JSON.stringify(data) + "\n"));
  let step = uuid(),
    challenge = uuid();
  let inFlight:
    | { request: string; intent: unknown; answer: (value: Response) => void }
    | undefined;
  const release = deferred<void>();
  const json = (data: unknown) => {
    const requestId = uuid();
    return Response.json(
      {
        code: 0,
        message: "success",
        data,
        requestId,
        ...(state.extra ? { unexpected: true } : {}),
      },
      {
        headers: {
          "cache-control": "no-store",
          "x-request-id": state.wrongHeader ? uuid() : requestId,
        },
      },
    );
  };
  const ready = () => {
    step = uuid();
    send({ kind: "ready", step });
  };
  const calls: { path: string; init: AppPost }[] = [];
  const post = async (path: string, init: AppPost) => {
    calls.push({ path, init });
    assert.equal(init.method, "POST");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(
      init.credentials,
      path.startsWith("/api/auth/") ? "include" : "omit",
    );
    const body = JSON.parse(init.body);
    if (path.endsWith("/channel")) {
      init.signal.addEventListener("abort", () => events.push("abort"));
      assert.deepEqual(body, {
        installationId: target.installationId,
        expectedVersion: 2,
        revisionId: target.revisionId,
        viewId: "month",
      });
      send({ kind: "resource", step, closeKey: state.closeKey });
      return new Response(raw, {
        headers: {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
        },
      });
    }
    if (path.endsWith("/resources")) {
      assert.equal(init.headers["X-Best-App-Step"], step);
      send({ kind: "display", challenge });
      return json(resources);
    }
    if (path.endsWith("/control")) {
      if (body.kind === "close") {
        events.push("close");
        assert.deepEqual(body, { kind: "close", closeKey: state.closeKey });
        assert.equal(init.keepalive, true);
        assert.ok(!init.signal.aborted);
        return json(null);
      }
      assert.equal(body.challenge, challenge);
      if (body.kind === "activate") {
        assert.ok(state.shown);
        assert.deepEqual(body.target, target);
        ready();
        return json(null);
      }
      assert.equal(body.kind, "action");
      assert.ok(inFlight);
      assert.deepEqual(body.intent, inFlight.intent);
      assert.equal(body.request, inFlight.request);
      const active = inFlight;
      inFlight = undefined;
      const { kind } = body.intent;
      if (!state.lateReady) ready();
      if (state.held) await release.promise;
      active.answer(
        json(
          kind === "input"
            ? input
            : kind === "prepare"
              ? approval
              : body.intent.body.decision === "deny" && !state.wrongDenial
                ? null
                : result,
        ),
      );
      if (state.lateReady) setImmediate(ready);
      return json(null);
    }
    assert.equal(init.headers["X-Best-App-Step"], step);
    const request = init.headers["X-Best-App-Request"];
    const kind = path.split("/").at(-1);
    const ticket = deferred<Response>();
    inFlight = {
      request,
      intent: { kind, installationId: target.installationId, body },
      answer: ticket.resolve,
    };
    if (state.early) return json(input);
    if (state.noConfirm) return ticket.promise;
    challenge = uuid();
    send({
      kind: "confirm",
      request: state.wrongRequest ? uuid() : request,
      challenge,
    });
    return ticket.promise;
  };
  const host = createPluginAppHost({
    target,
    signal: lifetime.signal,
    login: () => state.login,
    current: () => state.current,
    displayed: () => state.shown,
    display: async (data) => {
      assert.deepEqual(data, resources);
      if (state.rejectDisplay) return false;
      state.shown = true;
      return true;
    },
    consume: (action, proof) => {
      const valid = gestures.get(proof) === action;
      gestures.delete(proof);
      return valid;
    },
    post,
    present: (panel) => {
      state.panel = panel;
    },
    clear: () => {
      events.push("clear");
      state.panel = null;
    },
  });
  t.after(() => host.close());
  const start = () => host.input(sources, tool, gesture("input"));
  const prepare = async () => {
    const panel = state.panel;
    assert.ok(panel?.kind === "input");
    await host.prepare(panel.key, values(), gesture("prepare"));
  };
  const decide = async (kind: "allow" | "deny") => {
    const panel = state.panel;
    assert.ok(panel?.kind === "approval");
    await host.decide(panel.key, kind, gesture(kind));
  };
  const pending = async () => {
    await host.open();
    await start();
    await prepare();
  };
  return {
    state,
    events,
    calls,
    input,
    approval,
    result,
    resources,
    tool,
    channel,
    invalidated,
    host,
    start,
    prepare,
    decide,
    pending,
    gesture,
    sources,
    lifetime,
    release,
  };
}

for (const lateReady of [false, true])
  test(
    "accepts ready " +
      (lateReady ? "after" : "before") +
      " the corresponding HTTP responses",
    async (t) => {
      const f = await fixture(t);
      f.state.lateReady = lateReady;
      await f.pending();
      assert.equal(f.state.panel?.kind, "approval");
      const raw = JSON.stringify(f.state.panel);
      for (const key of [
        "challenge",
        "approvalId",
        "callId",
        "requestId",
        "step",
        "closeKey",
        "Authorization",
      ])
        assert.ok(!raw.includes(key));
      await f.decide("allow");
      assert.deepEqual(f.state.panel, { kind: "result", output: { count: 3 } });
      f.host.close();
      f.host.close();
      assert.equal(f.state.panel, null);
      assert.deepEqual(f.events.slice(-4), [
        "clear",
        "cancel",
        "abort",
        "close",
      ]);
    },
  );
test("refusal clears the panel and never publishes output", async (t) => {
  const f = await fixture(t);
  await f.pending();
  await f.decide("deny");
  assert.equal(f.state.panel, null);
  assert.equal(f.host.signal.aborted, false);
});
test("rejects an unsolicited result after explicit refusal", async (t) => {
  const f = await fixture(t);
  await f.pending();
  f.state.wrongDenial = true;
  await assert.rejects(f.decide("deny"));
  assert.equal(f.state.panel, null);
});
for (const fault of [
  "recursive items",
  "extra envelope",
  "extra form field",
  "wrong request",
  "wrong request header",
  "early response",
  "wrong link",
  "expired",
]) {
  test(
    "rejects raw input with " + fault + " before presenting anything",
    async (t) => {
      const f = await fixture(t);
      await f.host.open();
      if (fault === "recursive items")
        f.input.inputSchema = closed({
          days: { type: "array", items: { type: "script" } },
        });
      if (fault === "extra envelope") f.state.extra = true;
      if (fault === "extra form field")
        Object.assign(f.input, { unexpected: true });
      if (fault === "wrong request") f.state.wrongRequest = true;
      if (fault === "wrong request header") f.state.wrongHeader = true;
      if (fault === "early response") f.state.early = true;
      if (fault === "wrong link")
        f.input.link = { ...f.input.link, linkId: uuid() };
      if (fault === "expired")
        f.input.expiresAt = new Date(Date.now() - 1000).toISOString();
      await assert.rejects(f.start());
      assert.equal(f.state.panel, null);
      assert.ok(f.host.signal.aborted);
    },
  );
}
for (const fault of [
  "extra output",
  "arguments",
  "origin",
  "service",
  "source",
  "revision",
  "credential",
]) {
  test("rejects original invoke preview with changed " + fault, async (t) => {
    const f = await fixture(t);
    await f.host.open();
    await f.start();
    if (fault === "extra output")
      Object.assign(f.approval, { output: { count: 3 } });
    if (fault === "arguments")
      f.approval.arguments = { days: [{ active: false }] };
    if (fault === "origin") f.approval.origin = "https://different.example.org";
    if (fault === "service") f.approval.serviceId = uuid();
    if (fault === "source") f.approval.source.linkId = uuid();
    if (fault === "revision") f.approval.revision++;
    if (fault === "credential") f.approval.hasCredential = false;
    await assert.rejects(f.prepare());
    assert.equal(f.state.panel, null);
    assert.ok(f.host.signal.aborted);
  });
}
test("blocks undeclared nested parameters locally even if the displayed form is mutated", async (t) => {
  const f = await fixture(t);
  await f.host.open();
  await f.start();
  const panel = f.state.panel;
  assert.ok(panel?.kind === "input");
  panel.fields.properties = {};
  const count = f.calls.length;
  await assert.rejects(
    f.host.prepare(
      panel.key,
      { days: [{ other: true }] },
      f.gesture("prepare"),
    ),
  );
  assert.ok(!f.calls.slice(count).some((c) => c.path.endsWith("/prepare")));
});
test("does not accept an object copied from other source data or a fabricated gesture", async (t) => {
  const f = await fixture(t);
  await f.host.open();
  await assert.rejects(
    f.host.input(f.sources, structuredClone(f.tool), f.gesture("input")),
  );
  const b = await fixture(t);
  await b.host.open();
  await assert.rejects(b.host.input(b.sources, b.tool, {}));
});
test("only accepts the active frame key and one in-flight decision", async (t) => {
  const f = await fixture(t);
  await f.pending();
  const panel = f.state.panel;
  assert.ok(panel?.kind === "approval");
  await assert.rejects(f.host.decide(uuid(), "allow", f.gesture("allow")));
  const one = f.host.decide(panel.key, "allow", f.gesture("allow"));
  await assert.rejects(f.host.decide(panel.key, "allow", f.gesture("allow")));
  await one;
  assert.equal(f.calls.filter((c) => c.path.endsWith("/decide")).length, 1);
});
for (const loss of ["hide", "login", "authority", "owner", "link", "EOF"]) {
  test("clears and drops a pending result on " + loss, async (t) => {
    const f = await fixture(t);
    await f.pending();
    f.state.held = true;
    const work = f.decide("allow");
    await turn();
    if (loss === "hide") f.state.shown = false;
    if (loss === "login") f.state.login = { ...f.state.login };
    if (loss === "authority") f.state.current = false;
    if (loss === "owner") f.lifetime.abort();
    if (loss === "link") f.invalidated.abort();
    if (loss === "EOF") f.channel.close();
    f.release.resolve();
    await assert.rejects(work);
    await turn();
    assert.equal(f.state.panel, null);
    assert.ok(f.host.signal.aborted);
    assert.equal(
      f.calls.filter((c) => c.init.keepalive).length,
      loss === "login" ? 0 : 1,
    );
  });
}
test("checks the exact result IDs and clears a previous display synchronously", async (t) => {
  const f = await fixture(t);
  await f.pending();
  f.result.callId = uuid();
  await assert.rejects(f.decide("allow"));
  assert.equal(f.state.panel, null);
  const b = await fixture(t);
  await b.pending();
  await b.decide("allow");
  b.invalidated.abort();
  assert.equal(b.state.panel, null);
});
test("requires the original six fields and verified bytes before display", async (t) => {
  for (const key of [
    "userId",
    "version",
    "viewId",
    "revisionId",
    "installationId",
    "packageDigest",
    "bytes",
  ]) {
    const f = await fixture(t);
    if (key === "bytes") f.resources.files[0].base64 = "YQ==";
    else
      Reflect.set(
        f.resources,
        key,
        typeof Reflect.get(f.resources, key) === "number" ? 42 : uuid(),
      );
    await assert.rejects(f.host.open());
    assert.equal(f.state.shown, false);
    assert.equal(f.host.signal.aborted, true);
  }
});
test("never waits for uncooperative traffic on close", async (t) => {
  const f = await fixture(t);
  await f.pending();
  f.state.held = true;
  const work = f.decide("allow");
  await turn();
  f.host.close();
  await assert.rejects(work);
  assert.deepEqual(f.events.slice(-4), ["clear", "cancel", "abort", "close"]);
  f.release.resolve();
});

test("will not activate a view that was never displayed", async (t) => {
  const f = await fixture(t);
  f.state.rejectDisplay = true;
  await assert.rejects(f.host.open());
  assert.equal(f.state.shown, false);
  assert.ok(!f.calls.some((c) => JSON.parse(c.init.body).kind === "activate"));
});
test("a lost original confirm cannot be revived or retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const f = await fixture(t);
  await f.host.open();
  f.state.noConfirm = true;
  const work = f.start();
  await turn();
  t.mock.timers.tick(5001);
  await assert.rejects(work);
  await assert.rejects(f.start());
  assert.equal(f.calls.filter((c) => c.path.endsWith("/input")).length, 1);
  assert.deepEqual(f.events.slice(-4), ["clear", "cancel", "abort", "close"]);
});
test("server approval expiry prevents a late gesture", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const f = await fixture(t);
  await f.host.open();
  await f.start();
  f.approval.expiresAt = new Date(Date.now() + 1500).toISOString();
  await f.prepare();
  const panel = f.state.panel;
  assert.ok(panel?.kind === "approval");
  t.mock.timers.tick(1501);
  await assert.rejects(f.host.decide(panel.key, "allow", f.gesture("allow")));
  assert.ok(!f.calls.some((c) => c.path.endsWith("/decide")));
  assert.equal(f.state.panel, null);
});
test("keeps result data only in the short-lived trusted presentation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const f = await fixture(t);
  await f.pending();
  await f.decide("allow");
  assert.equal(f.state.panel?.kind, "result");
  for (let i = 0; i < 6; i++) {
    f.channel.enqueue(new TextEncoder().encode("\n"));
    await turn();
    t.mock.timers.tick(5000);
  }
  assert.equal(f.state.panel, null);
  assert.ok(f.host.signal.aborted);
});

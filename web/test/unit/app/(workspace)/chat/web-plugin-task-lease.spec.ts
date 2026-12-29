import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createAuthClient } from "@best/auth-client";
import type { Login } from "@/app/(workspace)/chat/plugin-task-store/protection";
import {
  webTaskLeaseAccess,
  writerCatalog,
} from "@/app/(workspace)/chat/web-plugin-task-lease";

const target = {
  userId: 7,
  installationId: crypto.randomUUID(),
  revisionId: crypto.randomUUID(),
  version: 3,
  packageDigest: "a".repeat(64),
  viewId: "main",
};
const data = {
  userId: target.userId,
  installationId: target.installationId,
  revisionId: target.revisionId,
  version: target.version,
  leaseMs: 15000,
};
const envelope = (result: unknown) => ({
  code: 0,
  data: result,
  message: "ok",
  requestId: "test",
});

test("writer catalog checks V1 before the generated response can strip V2 fields", async (t) => {
  await writer(t);
  const auth = createAuthClient({ app: "web", onSessionChange() {} });
  t.after(() => auth.dispose());
  const legacy = {
    userId: 7,
    catalogVersion: 3,
    pinsVersion: 1,
    list: [],
    pinnedIds: [],
  };
  let snapshot: unknown = legacy;
  const paths: string[] = [];
  auth.fetch = async (url, init) => {
    paths.push(String(url));
    assert.equal(init?.replay, false);
    return Response.json(envelope(snapshot));
  };
  const read = writerCatalog(auth);
  const signal = new AbortController().signal;
  assert.deepEqual(await read(signal), legacy);
  snapshot = { ...legacy, protocolVersion: 2 };
  await assert.rejects(read(signal), { kind: "validation" });
  assert.deepEqual(
    paths,
    Array(2).fill("https://web.test/api/agent/plugins/catalog"),
  );
});

async function writer(t: TestContext) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL("https://web.test/chat/private") },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
  });
  const loginLife = new AbortController();
  const writerLife = new AbortController();
  const outer = new AbortController();
  const identity = {
    userId: target.userId,
    loginScope: "b".repeat(64),
    deviceScope: "c".repeat(64),
    signal: writerLife.signal,
  };
  const state = {
    live: true,
    allowed: true,
    until: Date.now() + 72000,
    calls: 0,
    signals: [] as AbortSignal[],
    reply: () => Response.json(envelope(data)),
  };
  const login: Login = {
    userId: identity.userId,
    loginScope: identity.loginScope,
    current: () => state.live,
    ended: () => loginLife.signal.aborted,
    signal: loginLife.signal,
    key: await crypto.subtle.importKey(
      "raw",
      new Uint8Array(32),
      "HKDF",
      false,
      ["deriveKey"],
    ),
    taskLeaseExpiresAt: () => state.until,
    async fetchPluginTaskLease(t, signal) {
      state.calls++;
      assert.deepEqual(t, target);
      state.signals.push(signal);
      return state.reply();
    },
  };
  const access = webTaskLeaseAccess(login, identity, () => state.allowed);
  return {
    state,
    login,
    identity,
    outer,
    loginLife,
    writerLife,
    hold: () => access.hold(target, outer.signal),
    renew: () => access.renew!(target, outer.signal),
  };
}

test("only an authorized matching writer can use the login deadline and one lease request", async (t) => {
  const { state, identity, login, hold, renew, outer } = await writer(t);
  assert.equal(await hold(), state.until);
  assert.equal(state.calls, 0);
  assert.deepEqual(await renew(), data);
  assert.equal(state.calls, 1);
  for (const invalid of [
    { loginScope: "other" },
    { userId: 8 },
    { taskLeaseExpiresAt: undefined },
    { fetchPluginTaskLease: undefined },
    { taskLeaseExpiresAt: () => Date.now() },
  ]) {
    const denied = webTaskLeaseAccess(
      { ...login, ...invalid },
      identity,
      () => true,
    );
    await assert.rejects(denied.hold(target, outer.signal));
    await assert.rejects(denied.renew!(target, outer.signal));
  }
  state.allowed = false;
  await assert.rejects(hold());
  await assert.rejects(renew());
  assert.equal(state.calls, 1);
});

test("the full response must prove the same installation and fixed lease length", async (t) => {
  const { state, renew } = await writer(t);
  const patches = [
    { userId: 8 },
    { installationId: crypto.randomUUID() },
    { revisionId: crypto.randomUUID() },
    { version: 4 },
    { leaseMs: 16000 },
    { taskId: "unexpected" },
  ];
  for (const patch of patches) {
    state.reply = () => Response.json(envelope({ ...data, ...patch }));
    await assert.rejects(renew());
  }
  for (const reply of [
    () => Response.json(envelope(data), { status: 201 }),
    () => new Response(JSON.stringify(envelope(data))),
    () => Response.json({ ...envelope(data), time: 10 }),
    () => Response.json({ ...envelope(data), code: 1 }),
  ]) {
    state.reply = reply;
    await assert.rejects(renew());
  }
  assert.equal(state.calls, patches.length + 4);
});

for (const reason of [
  "login",
  "deadline",
  "expiry",
  "revoked",
  "writer",
  "request",
  "logout",
]) {
  test(
    "lease headers do not authorize a late body after " + reason,
    async (t) => {
      const { state, renew, writerLife, outer, loginLife } = await writer(t);
      const reading = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      state.reply = () => {
        const response = Response.json(envelope(data));
        const read = response.text.bind(response);
        response.text = async () => {
          reading.resolve();
          await resume.promise;
          return read();
        };
        return response;
      };
      const pending = renew();
      await reading.promise;
      if (reason === "login") state.live = false;
      if (reason === "deadline") state.until += 30000;
      if (reason === "expiry") state.until = Date.now();
      if (reason === "revoked") state.allowed = false;
      if (reason === "writer") writerLife.abort("best:plugin-tasks:release");
      if (reason === "request") outer.abort();
      if (reason === "logout") loginLife.abort();
      resume.resolve();
      await assert.rejects(pending);
      assert.equal(state.calls, 1);
      assert.equal(
        state.signals[0].aborted,
        ["writer", "request", "logout"].includes(reason),
      );
    },
  );
}

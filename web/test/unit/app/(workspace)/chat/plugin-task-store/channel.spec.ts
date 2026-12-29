import assert from "node:assert/strict";
import { test } from "node:test";
import { channel } from "@/app/(workspace)/chat/plugin-task-store/channel";
import { protection } from "@/app/(workspace)/chat/plugin-task-store/protection";

test("peer control needs a live owner, exact schema, one challenge and separate host approval", async (t) => {
  const lifetime = new AbortController();
  const device = crypto.randomUUID();
  const keys = await protection(
    {
      userId: 1,
      loginScope: "a".repeat(64),
      signal: lifetime.signal,
      current: () => true,
      ended: () => false,
      key: await crypto.subtle.importKey(
        "raw",
        crypto.getRandomValues(new Uint8Array(32)),
        "HKDF",
        false,
        ["deriveKey"],
      ),
    },
    device,
  );
  const wire = new BroadcastChannel("best:web:tasks:" + device);
  t.after(() => {
    lifetime.abort();
    wire.close();
  });
  let count = 0,
    allowed = false;
  const current = () => !lifetime.signal.aborted;
  channel(device, keys, lifetime.signal, current, () => ({
    async command() {
      count++;
      if (!allowed) throw Error("denied");
    },
    async settled() {},
  }));
  const peer = channel(device, keys, lifetime.signal, current, () => undefined);
  const action = { kind: "stop", taskId: "task1" } as const;
  wire.postMessage(action);
  const invalid = { ...action, approved: true };
  await assert.rejects(peer.command(invalid, lifetime.signal));
  await assert.rejects(peer.command(action, lifetime.signal));
  assert.equal(count, 1);
  allowed = true;
  const captured = new Promise<unknown>((resolve) => {
    wire.onmessage = async (e) => {
      const msg = (await keys.bus.open("control", e.data)) as { kind: string };
      if (msg.kind === "command") resolve(e.data);
    };
  });
  await peer.command(action, lifetime.signal);
  assert.equal(count, 2);
  wire.postMessage(await captured);
  await peer.command(action, lifetime.signal);
  assert.equal(count, 3);
  lifetime.abort();
  await assert.rejects(peer.command(action, lifetime.signal));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  protection,
  type Login,
} from "@/app/(workspace)/chat/plugin-task-store/protection";

async function login(): Promise<Login> {
  return {
    userId: 1,
    loginScope: "a".repeat(64),
    signal: new AbortController().signal,
    current: () => true,
    ended: () => false,
    key: await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      "HKDF",
      false,
      ["deriveKey"],
    ),
  };
}

test("only the same device and login can recover ciphertext and stable private tags", async () => {
  const who = await login();
  const device = crypto.randomUUID();
  const first = await protection(who, device);
  const again = await protection(who, device);
  const packet = await first.disk.seal("key", ["example"]);
  const tag = await first.tag("input");
  assert.match(tag, /^[a-f0-9]{64}$/);
  assert.equal(await again.tag("input"), tag);
  assert.deepEqual(await again.disk.open("key", packet), ["example"]);
  for (const other of [
    await protection(who, crypto.randomUUID()),
    await protection(await login(), device),
  ]) {
    assert.notEqual(await other.tag("input"), tag);
    await assert.rejects(other.disk.open("key", packet));
  }
  await assert.rejects(first.bus.open("key", packet));
  await assert.rejects(first.disk.open("other", packet));
  new Uint8Array(packet.body)[0] ^= 1;
  await assert.rejects(first.disk.open("key", packet));
});

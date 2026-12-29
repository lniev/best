import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { controlStream } from "../../../src/plugin-app-host/stream";

const encode = (line: string) => new TextEncoder().encode(line);
const resource = () => ({
  kind: "resource",
  step: crypto.randomUUID(),
  closeKey: crypto.randomUUID(),
});
function fixture() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancels = 0,
    failures = 0;
  const stream = controlStream(() => {
    failures++;
    stream.stop();
  });
  const reader = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancels++;
    },
  });
  const first = stream.next("resource");
  stream.start(reader);
  return {
    stream,
    controller,
    first,
    send: (line: string) => controller.enqueue(encode(line)),
    counts: () => [cancels, failures],
  };
}
test("accepts split UTF-8 records, CRLF and blank keepalives, then cancels the reader once", async () => {
  const f = fixture(),
    frame = resource();
  for (const ch of JSON.stringify(frame) + "\r\n\n") f.send(ch);
  assert.deepEqual(await f.first, frame);
  const ready = f.stream.next("ready");
  const value = { kind: "ready", step: crypto.randomUUID() };
  f.send("\n" + JSON.stringify(value) + "\n");
  assert.deepEqual(await ready, value);
  f.stream.stop();
  f.stream.stop();
  assert.deepEqual(f.counts(), [1, 0]);
});
for (const [kind, line] of [
  ["truncated", "{"],
  ["unknown field", JSON.stringify({ ...resource(), instanceId: "self" })],
  [
    "wrong order",
    JSON.stringify({ kind: "display", challenge: crypto.randomUUID() }),
  ],
  [
    "missing close key",
    JSON.stringify({ kind: "resource", step: crypto.randomUUID() }),
  ],
  [
    "duplicate key",
    JSON.stringify(resource()).replace("{", '{"kind":"resource",'),
  ],
  ["overlong", "x".repeat(513)],
]) {
  test("fails closed for " + kind, async () => {
    const f = fixture();
    f.send(line + "\n");
    await assert.rejects(f.first);
    assert.deepEqual(f.counts(), [1, 1]);
  });
}
test("rejects invalid UTF-8 and EOF with an unfinished frame", async () => {
  const f = fixture();
  f.controller.enqueue(new Uint8Array([255, 10]));
  await assert.rejects(f.first);
  const truncated = fixture();
  truncated.send(JSON.stringify(resource()));
  truncated.controller.close();
  await assert.rejects(truncated.first);
});
test("rejects duplicate steps and unsolicited frames even in a coalesced network chunk", async () => {
  const f = fixture(),
    value = resource();
  f.send(JSON.stringify(value) + "\n");
  await f.first;
  const next = f.stream.next("ready");
  f.send(JSON.stringify({ kind: "ready", step: value.step }) + "\n");
  await assert.rejects(next);
  const extra = fixture();
  extra.send(
    JSON.stringify(resource()) + "\n" + JSON.stringify(resource()) + "\n",
  );
  await extra.first;
  await turn();
  assert.deepEqual(extra.counts(), [1, 1]);
});
test("a stalled stream expires without any business action", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.send(JSON.stringify(resource()) + "\n");
  await f.first;
  t.mock.timers.tick(12001);
  assert.deepEqual(f.counts(), [1, 1]);
});

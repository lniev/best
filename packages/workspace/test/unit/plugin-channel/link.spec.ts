import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPluginLink,
  pluginOfferTag,
  readPluginOffer,
} from "../../../src/plugin-runtime";

test("offer is bound to one trusted null-origin source and one port", () => {
  const runtime = {
    html: "",
    desktopPolicy: "",
    instanceId: "b".repeat(32),
    sdk: true as const,
  };
  const source = {} as Window;
  const port = {} as MessagePort;
  const frame = {
    source,
    origin: "null",
    isTrusted: true,
    data: pluginOfferTag(runtime.instanceId),
    ports: [port],
  };
  function read(patch: Partial<MessageEvent>) {
    return readPluginOffer(runtime, source, {
      ...frame,
      ...patch,
    } as MessageEvent);
  }
  assert.equal(read({}), port);
  assert.equal(
    readPluginOffer(
      { ...runtime, sdk: undefined },
      source,
      frame as unknown as MessageEvent,
    ),
    null,
  );
  assert.equal(
    readPluginOffer(runtime, null, frame as unknown as MessageEvent),
    null,
  );
  for (const patch of [
    { source: {} as Window },
    { origin: "https://other.invalid" },
    { isTrusted: false },
    { data: pluginOfferTag("a".repeat(32)) },
    { ports: [] },
    { ports: [port, port] },
  ])
    assert.equal(read(patch), null);
});

test("private links discard transferred handles and release listeners", async () => {
  const { port1, port2 } = new MessageChannel();
  const extra = new MessageChannel();
  const lost = Promise.withResolvers<void>();
  const link = createPluginLink(port1);
  const frames: unknown[] = [];
  const off = link.listen(
    (data) => frames.push(data),
    () => lost.resolve(),
  );
  try {
    port2.postMessage({ method: "context.get" });
    port2.postMessage("injected", [extra.port2]);
    await lost.promise;
    assert.deepEqual(frames, [{ method: "context.get" }]);
    off();
    const received = Promise.withResolvers<unknown>();
    port2.onmessage = (e) => received.resolve(e.data);
    const frame = { challenge: "1".repeat(32) };
    link.send(frame);
    assert.deepEqual(await received.promise, frame);
  } finally {
    off();
    extra.port1.close();
    port2.close();
    link.close();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { watchChatCards } from "../../../../src/chat/_lib/chat-cards";
import type { PluginTaskCard } from "../../../../src/plugin-task-host";

const anchor = {
  conversationId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
};
const card: PluginTaskCard = {
  taskId: "one",
  seq: 3,
  state: "running",
  percent: 15,
  canOpen: true,
};

function connect() {
  let notify!: () => void;
  let closed = 0;
  const requests: {
    signal: AbortSignal;
    result: PromiseWithResolvers<readonly PluginTaskCard[]>;
  }[] = [];
  const updates: (readonly PluginTaskCard[] | undefined)[] = [];
  const close = watchChatCards(
    {
      watch(changed) {
        notify = changed;
        return () => {
          closed++;
        };
      },
      cards(target, signal) {
        assert.deepEqual(target, anchor);
        const result = Promise.withResolvers<readonly PluginTaskCard[]>();
        requests.push({ signal, result });
        return result.promise;
      },
    },
    anchor,
    (rows) => updates.push(rows),
  );
  return { requests, updates, notify, close, closed: () => closed };
}

test("only the latest subscription response for this question can display a card", async () => {
  const app = connect();
  app.notify();
  assert.ok(app.requests[0].signal.aborted);
  app.requests[1].result.resolve([card]);
  await setImmediate();
  app.requests[0].result.resolve([{ ...card, taskId: "other" }]);
  await setImmediate();
  assert.deepEqual(app.updates.at(-1), [card]);
  app.notify();
  assert.deepEqual(app.updates.at(-1), []);
  const count = app.updates.length;
  app.close();
  app.notify();
  assert.ok(app.requests[2].signal.aborted);
  app.requests[2].result.resolve([card]);
  await setImmediate();
  assert.equal(app.requests.length, 3);
  assert.equal(app.closed(), 1);
  assert.equal(app.updates.length, count);
});

test("removes missing, inaccessible or older projections and accepts a new same-sequence permission", async () => {
  const app = connect();
  const locked = { ...card, canOpen: false };
  for (const rows of [
    [card],
    [locked],
    [{ ...card, seq: 2 }],
    [],
    undefined,
    [{ ...card, seq: 4, state: "succeeded" as const }],
  ]) {
    if (app.updates.length) app.notify();
    const read = app.requests.at(-1)!.result;
    if (rows) read.resolve(rows);
    else read.reject(new Error("denied"));
    await setImmediate();
    assert.deepEqual(app.updates.at(-1), rows?.[0]?.seq === 2 ? [] : rows);
  }
  app.close();
});

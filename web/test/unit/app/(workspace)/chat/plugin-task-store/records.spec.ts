import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskRecord } from "@best/workspace/plugin-tasks";
import {
  restore,
  plan,
  validateItems,
} from "@/app/(workspace)/chat/plugin-task-store/records";
import { openWebTaskStore } from "@/app/(workspace)/chat/plugin-task-store";
import { createAuthClient } from "@best/auth-client";

const queued: TaskRecord = {
  key: "1".repeat(64),
  fingerprint: "2".repeat(64),
  createdAt: 1,
  target: {
    userId: 1,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    packageDigest: "a".repeat(64),
    version: 1,
    viewId: "main",
  },
  snapshot: { taskId: "example", state: "queued", seq: 1 },
};
const running: TaskRecord = {
  ...queued,
  snapshot: { taskId: "example", state: "running", seq: 2 },
};
const succeeded: TaskRecord = {
  ...queued,
  snapshot: {
    taskId: "example",
    state: "succeeded",
    seq: 3,
    result: "available",
    progress: { completed: 2, total: 2 },
  },
};
const items = [
  { index: 1, square: 1 },
  { index: 2, square: 4 },
];

test("rejects SSR, missing login and incomplete browser storage", async () => {
  const auth = createAuthClient({ app: "web", onSessionChange() {} });
  await assert.rejects(openWebTaskStore(auth));
  auth.dispose();
});

test("acceptance is insert-only and rejects duplicate task IDs, wrong identities and raw input", () => {
  const rows = restore([queued], 1);
  for (const value of [
    queued,
    { ...queued, key: "b".repeat(64) },
    running,
    { ...queued, input: { count: 2 } },
  ]) {
    assert.throws(() => plan(rows, { kind: "create", value }, 1));
  }
  assert.throws(() => restore([queued], 2));
  assert.throws(() => restore([queued, queued], 1));
  assert.throws(() => restore([{ ...queued, requestId: "raw" }], 1));
  assert.throws(() => restore([{ ...queued, fingerprint: "raw" }], 1));
  assert.throws(() => restore([{ ...queued, status: "revoked" }], 1));
});

test("compare-and-swap preserves all immutable fields and enforces adjacent transitions", () => {
  const rows = restore([queued], 1);
  const update = (value: TaskRecord, expectedSeq = 1) =>
    plan(rows, { kind: "update", expectedSeq, value }, 1);
  assert.deepEqual(update(running).rows.get(queued.key), running);
  assert.throws(() => update(running, 0));
  assert.throws(() => update(succeeded));
  assert.throws(() => update({ ...running, fingerprint: "c".repeat(64) }));
  assert.throws(() =>
    update({ ...running, target: { ...running.target, version: 2 } }),
  );
  assert.throws(() =>
    update({
      ...running,
      anchor: {
        conversationId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
      },
    }),
  );
  assert.deepEqual(rows.get(queued.key), queued);
});

test("success and exact result validation share a plan, expiry deletes only that result", () => {
  const rows = restore([running], 1);
  const update = { kind: "update", value: succeeded, expectedSeq: 2 } as const;
  for (const bad of [
    undefined,
    [],
    items.slice(1),
    items.toReversed(),
    [items[0], { index: 2, square: 5 }],
  ]) {
    assert.throws(() => plan(rows, { ...update, items: bad }, 1));
  }
  const done = plan(rows, { ...update, items }, 1);
  assert.deepEqual(done.write?.items, items);
  assert.throws(() => validateItems(items, queued));
  const expired: TaskRecord = {
    ...succeeded,
    snapshot: {
      ...succeeded.snapshot,
      state: "succeeded",
      result: "expired",
      seq: 4,
    },
  };
  const next = plan(
    done.rows,
    { kind: "update", expectedSeq: 3, value: expired },
    1,
  );
  assert.deepEqual(next.remove, [queued.key]);
  assert.deepEqual(next.rows.get(queued.key), expired);
  assert.throws(() => plan(next.rows, { kind: "create", value: queued }, 1));
});

test("revocation leaves only an irreversible receipt and respects installation boundaries", () => {
  const other = {
    ...queued,
    key: "3".repeat(64),
    target: { ...queued.target, installationId: crypto.randomUUID() },
    snapshot: { ...queued.snapshot, taskId: "other" },
  };
  const rows = restore([succeeded, other], 1);
  const next = plan(
    rows,
    { kind: "revoke", installationId: queued.target.installationId },
    1,
  );
  assert.deepEqual(next.remove, [queued.key]);
  assert.deepEqual(next.rows.get(queued.key), {
    key: queued.key,
    fingerprint: queued.fingerprint,
    status: "revoked",
  });
  assert.deepEqual(next.rows.get(other.key), other);
  assert.throws(() => plan(next.rows, { kind: "create", value: queued }, 1));
});

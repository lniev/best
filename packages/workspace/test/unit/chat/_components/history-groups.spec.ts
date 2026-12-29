import assert from "node:assert/strict";
import { test } from "node:test";
import { groupConversations } from "../../../../src/chat/_components/history-groups";

function conversation(id: string, pinnedAt: string | null = null) {
  return {
    id,
    modelId: crypto.randomUUID(),
    title: "标题",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    pinnedAt,
  };
}

test("shows only non-empty pinned and recent groups in server order", () => {
  const first = conversation("a", "2026-04-11T12:00:00Z");
  const second = conversation("b", "2026-04-11T12:00:00Z");
  const recent = [conversation("d"), conversation("c")];
  assert.deepEqual(groupConversations([first, second, ...recent]), [
    ["置顶", [first, second]],
    ["最近", recent],
  ]);
  assert.deepEqual(groupConversations(recent), [["最近", recent]]);
  assert.deepEqual(groupConversations([first]), [["置顶", [first]]]);
  assert.deepEqual(groupConversations([]), []);
});

test("keeps the first occurrence when pages overlap across groups", () => {
  const pinned = conversation("a", "2026-04-11T12:00:00Z");
  const first = [pinned, conversation("b")];
  const next = [conversation("a"), conversation("b"), conversation("c")];
  assert.deepEqual(groupConversations([...first, ...next]), [
    ["置顶", [pinned]],
    ["最近", [first[1], next[2]]],
  ]);
});

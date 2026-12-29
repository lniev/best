import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import type { ChatActivityEntry, ChatMessage } from "@best/contracts";

function fixture() {
  const now = new Date().toISOString();
  const row: ChatMessage = {
    id: randomUUID(), conversationId: randomUUID(), parentId: randomUUID(),
    clientMessageId: randomUUID(), role: "assistant", content: "🌿答复",
    status: "completed", createdAt: now, updatedAt: now,
  };
  const entry: ChatActivityEntry = {
    offset: 2,
    part: {
      type: "data-activity", id: randomUUID(),
      data: {
        kind: "mcp", service: "示例", connection: "remote", name: "换算",
        status: "completed", inputCount: 1, resultBytes: 0, durationMs: 0,
      },
    },
  };
  const replies: unknown[] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async () => Response.json({
      code: 0, requestId: "history", message: "ok",
      data: { list: [replies.shift()], nextCursor: null },
    }),
  }));
  return { row, entry, replies, api };
}

test("generated message queries keep approved fields and discard future display variants", async (t) => {
  const { row, entry, replies, api } = fixture();
  const query = new QueryClient();
  t.after(() => query.clear());
  const future = { offset: 0, part: { ...entry.part, id: randomUUID(), data: { kind: "future" } } };
  replies.push({ ...row, activities: [future, entry] });
  const options = api.getListMessagesQueryOptions(row.conversationId);
  const page = await query.fetchQuery(options);
  assert.deepEqual(page.list[0].activities, [entry]);
  const data = page.list[0].activities?.[0].part.data;
  assert.ok(data?.kind === "mcp" && data.connection === "remote" && data.resultBytes === 0);

  const hidden = { ...row, content: "当前无权查看此回答", redacted: true };
  replies.push(hidden);
  const refreshed = await query.fetchQuery(options);
  assert.equal(refreshed.list[0].redacted, true);
  assert.deepEqual(query.getQueryData(options.queryKey), { list: [hidden], nextCursor: null });
});

test("generated message reads reject unsafe fields, split surrogate pairs and conflicting redactions", async () => {
  const { row, entry, replies, api } = fixture();
  const part = { ...entry.part, data: { ...entry.part.data, arguments: {} } };
  for (const invalid of [
    { ...row, activities: [{ ...entry, part }] },
    { ...row, activities: [{ ...entry, offset: 1 }] },
    { ...row, activities: [entry, entry] },
    { ...row, redacted: true },
    { ...row, content: "", redacted: true, activities: [{ ...entry, offset: 0 }] },
  ]) {
    replies.push(invalid);
    await assert.rejects(api.listMessages(row.conversationId), {
      kind: "validation", requestId: "history",
    });
  }
});

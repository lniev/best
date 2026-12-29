import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@best/contracts";
import {
  verifyChatAnchor,
  type ChatAnchorReader,
} from "../../../../src/chat/_lib/chat-anchor";

const now = new Date().toISOString();
const conversation = {
  id: crypto.randomUUID(),
  modelId: crypto.randomUUID(),
  title: "会话",
  createdAt: now,
  updatedAt: now,
  pinnedAt: null,
};
const question: ChatMessage = {
  id: crypto.randomUUID(),
  conversationId: conversation.id,
  clientMessageId: crypto.randomUUID(),
  parentId: null,
  createdAt: now,
  updatedAt: now,
  content: "问题",
  role: "user",
  status: "completed",
};
const anchor = { conversationId: conversation.id, messageId: question.id };
const signal = new AbortController().signal;
const reader: ChatAnchorReader = {
  current: (id) => id === conversation.id,
  getConversation: async () => conversation,
  listMessages: async () => ({ list: [question], nextCursor: null }),
};

test("verifies the exact persisted question on a later page without sending its id", async () => {
  const reads: unknown[] = [];
  const trusted: ChatAnchorReader = {
    ...reader,
    async getConversation(id, life) {
      reads.push([id, life === signal]);
      return conversation;
    },
    async listMessages(id, query, life) {
      reads.push([id, query, life === signal]);
      return query.cursor
        ? { list: [question], nextCursor: null }
        : {
            list: [
              {
                ...question,
                id: crypto.randomUUID(),
                role: "assistant",
                parentId: question.id,
              },
            ],
            nextCursor: "older",
          };
    },
  };
  assert.ok(await verifyChatAnchor(anchor, signal, trusted));
  assert.deepEqual(reads, [
    [conversation.id, true],
    [conversation.id, { limit: 100, cursor: undefined }, true],
    [conversation.id, { limit: 100, cursor: "older" }, true],
  ]);
});

test("rejects optimistic, missing, foreign, hidden, malformed and incomplete rows", async () => {
  for (const row of [
    { id: question.clientMessageId },
    { clientMessageId: question.id },
    { conversationId: crypto.randomUUID() },
    { role: "assistant" },
    { redacted: true },
    { status: "generating" },
    { status: "failed" },
    { status: "stopped" },
    { parentId: crypto.randomUUID() },
    { content: " " },
    { content: null },
  ]) {
    assert.equal(
      await verifyChatAnchor(anchor, signal, {
        ...reader,
        listMessages: async () => ({
          list: [{ ...question, ...row }],
          nextCursor: null,
        }),
      }),
      false,
    );
  }
  assert.equal(
    await verifyChatAnchor(
      { ...anchor, messageId: question.clientMessageId },
      signal,
      reader,
    ),
    false,
  );
});

test("fails closed on logout, stale navigation, missing access or invalid conversation before reading messages", async () => {
  let pages = 0;
  for (const overrides of [
    { current: () => false },
    {
      getConversation: async () => {
        throw new Error("404");
      },
    },
    {
      getConversation: async () => ({
        ...conversation,
        id: crypto.randomUUID(),
      }),
    },
    { getConversation: async () => ({ id: conversation.id }) },
  ]) {
    assert.equal(
      await verifyChatAnchor(anchor, signal, {
        ...reader,
        ...overrides,
        listMessages: async () => ++pages,
      }),
      false,
    );
  }
  assert.equal(pages, 0);
  let reads = 0;
  const probe = { ...reader, getConversation: async () => ++reads };
  assert.equal(
    await verifyChatAnchor({ ...anchor, messageId: "" }, signal, probe),
    false,
  );
  assert.equal(
    await verifyChatAnchor(anchor, AbortSignal.abort(), probe),
    false,
  );
  assert.equal(reads, 0);
});

test("does not reuse a previous success or trust late reads after a session change or abort", async () => {
  for (const phase of ["detail", "history", "abort"]) {
    const stop = new AbortController();
    let active = true;
    let pages = 0;
    assert.ok(await verifyChatAnchor(anchor, stop.signal, reader));
    const result = await verifyChatAnchor(anchor, stop.signal, {
      current: () => active,
      async getConversation() {
        if (phase === "detail") active = false;
        return conversation;
      },
      async listMessages() {
        pages++;
        if (phase === "abort") stop.abort();
        else active = false;
        return { list: [question], nextCursor: null };
      },
    });
    assert.equal(result, false);
    assert.equal(pages, phase === "detail" ? 0 : 1);
  }
});

test("stops at empty, duplicated, failed or cycling history pages", async () => {
  for (const list of [
    [],
    [question, question],
    [
      question,
      {
        ...question,
        id: crypto.randomUUID(),
        conversationId: crypto.randomUUID(),
      },
    ],
  ]) {
    assert.equal(
      await verifyChatAnchor(anchor, signal, {
        ...reader,
        listMessages: async () => ({ list, nextCursor: null }),
      }),
      false,
    );
  }
  assert.equal(
    await verifyChatAnchor(anchor, signal, {
      ...reader,
      listMessages: async () => {
        throw new Error("offline");
      },
    }),
    false,
  );
  let pages = 0;
  assert.equal(
    await verifyChatAnchor(anchor, signal, {
      ...reader,
      listMessages: async () => {
        pages++;
        return {
          list: [{ ...question, id: crypto.randomUUID() }],
          nextCursor: pages > 2 ? null : "again",
        };
      },
    }),
    false,
  );
  assert.equal(pages, 2);
});

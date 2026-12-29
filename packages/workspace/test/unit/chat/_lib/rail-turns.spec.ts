import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@best/contracts";
import { cloudRailTurns } from "../../../../src/chat/_lib/rail-turns";

const id = () => crypto.randomUUID();
const now = new Date().toISOString();

function user(
  conversationId: string,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: id(),
    conversationId,
    clientMessageId: id(),
    parentId: null,
    role: "user",
    content: "问题",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function assistant(
  conversationId: string,
  parentId: string,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: id(),
    conversationId,
    clientMessageId: id(),
    parentId,
    role: "assistant",
    content: "回答",
    status: "completed",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test("orders current conversation turns and matches answers only by parentId", () => {
  const conversationId = id();
  const other = id();
  const first = user(conversationId, { content: "第一问" });
  const second = user(conversationId, { content: "第二问" });
  const foreign = user(other, { content: "别的会话" });
  const firstAnswer = assistant(conversationId, first.id, {
    id: "answer-1",
    content: "第一答",
  });
  const secondAnswer = assistant(conversationId, second.id, {
    id: "answer-2",
    content: "第二答",
  });
  // Array adjacency is deliberately broken: foreign/other messages are interleaved.
  const foreignAnswer = assistant(other, foreign.id, { content: "别处回答" });

  const turns = cloudRailTurns(
    [first, foreignAnswer, secondAnswer, foreign, firstAnswer, second],
    conversationId,
  );

  assert.deepEqual(turns, [
    {
      id: first.id,
      bookmarkId: first.clientMessageId,
      question: "第一问",
      answer: "第一答",
    },
    {
      id: second.id,
      bookmarkId: second.clientMessageId,
      question: "第二问",
      answer: "第二答",
    },
  ]);
});

test("retries take the latest answer and a newer redacted answer hides old text", () => {
  const conversationId = id();
  const question = user(conversationId, { content: "问题" });
  const oldAnswer = assistant(conversationId, question.id, {
    content: "旧正文",
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
  });
  const retryAnswer = assistant(conversationId, question.id, {
    content: "重试正文",
    createdAt: "2025-01-02T00:00:00.000Z",
    updatedAt: "2025-01-02T00:00:00.000Z",
  });

  const retried = cloudRailTurns(
    [question, oldAnswer, retryAnswer],
    conversationId,
  );
  assert.equal(retried[0].answer, "重试正文");

  const redacted = assistant(conversationId, question.id, {
    content: "当前无权查看此回答",
    redacted: true,
    createdAt: "2025-01-03T00:00:00.000Z",
    updatedAt: "2025-01-03T00:00:00.000Z",
  });
  const hidden = cloudRailTurns(
    [question, oldAnswer, retryAnswer, redacted],
    conversationId,
  );
  assert.equal(hidden[0].answer, "回答已隐藏");
  for (const turn of hidden) {
    assert.ok(!turn.answer.includes("重试正文"));
    assert.ok(!turn.answer.includes("旧正文"));
  }
});

test("parentless answers resolve only via a unique optimistic clientMessageId", () => {
  const conversationId = id();
  const question = user(conversationId, { content: "乐观问题" });
  const clientMessageId = question.clientMessageId;

  // Optimistic assistant has no parentId; pairing must rely on clientMessageId.
  const optimistic = {
    ...assistant(conversationId, question.id, {
      clientMessageId,
      content: "乐观回答",
    }),
    parentId: null,
  } as ChatMessage;

  const withOptimistic = cloudRailTurns([question, optimistic], conversationId);
  assert.deepEqual(withOptimistic, [
    {
      id: question.id,
      bookmarkId: clientMessageId,
      question: "乐观问题",
      answer: "乐观回答",
    },
  ]);

  // Optimistic user id is replaced by the persisted id while the clientMessageId
  // (and thus bookmarkId) stays stable.
  const confirmed = user(conversationId, {
    id: id(),
    clientMessageId,
    content: "乐观问题",
  });
  const persisted = assistant(conversationId, confirmed.id, {
    clientMessageId,
    content: "正式回答",
  });
  const replaced = cloudRailTurns([confirmed, persisted], conversationId);
  assert.deepEqual(replaced, [
    {
      id: confirmed.id,
      bookmarkId: clientMessageId,
      question: "乐观问题",
      answer: "正式回答",
    },
  ]);

  // Two users sharing a clientMessageId: the parentless answer is ambiguous and
  // must not be attached by array adjacency.
  const duplicate = user(conversationId, { id: id(), clientMessageId });
  const ambiguous = cloudRailTurns(
    [question, duplicate, optimistic],
    conversationId,
  );
  assert.equal(ambiguous.length, 2);
  assert.equal(
    ambiguous.every((turn) => turn.answer === ""),
    true,
  );
});

test("attachment-only questions display a placeholder without file names", () => {
  const conversationId = id();
  const secret = "secret-report-2025.pdf";
  const question = user(conversationId, {
    content: "",
    attachmentNames: [secret],
  });
  const answer = assistant(conversationId, question.id, { content: "好的" });

  const turns = cloudRailTurns([question, answer], conversationId);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].question, "附件消息");
  assert.ok(!turns[0].question.includes(secret));
  assert.ok(!turns[0].answer.includes(secret));
});

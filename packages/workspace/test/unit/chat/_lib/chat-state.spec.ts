import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "@best/contracts";
import type { UIMessage } from "ai";
import { HttpError } from "@best/api-client";
import {
  chatError,
  historyMessages,
  presentTurn,
  retryableAssistant,
  type Turn,
} from "../../../../src/chat/_lib/chat-state";

const conversationId = crypto.randomUUID();
const clientMessageId = crypto.randomUUID();
const createdAt = new Date().toISOString();
const question: ChatMessage = {
  id: crypto.randomUUID(),
  conversationId,
  clientMessageId,
  createdAt,
  updatedAt: createdAt,
  role: "user",
  parentId: null,
  content: " 原文\n",
  status: "completed",
};
const answer: ChatMessage = {
  ...question,
  id: crypto.randomUUID(),
  role: "assistant",
  content: "前半",
  parentId: question.id,
  status: "stopped",
};
const live: UIMessage = {
  id: answer.id,
  role: "assistant",
  parts: [{ type: "text", text: "前半后半" }],
};
const turn: Turn = {
  input: { clientMessageId, content: question.content },
  conversationId,
  createdAt,
  status: "generating",
};

test("cursor pages keep their internal order, prefer latest records and exclude another conversation", () => {
  const older = { ...question, id: crypto.randomUUID() };
  const other = {
    ...answer,
    conversationId: crypto.randomUUID(),
    id: crypto.randomUUID(),
  };
  assert.deepEqual(
    historyMessages(conversationId, [
      { list: [question, answer], nextCursor: "older" },
      {
        list: [older, other, { ...question, content: "stale" }],
        nextCursor: null,
      },
    ]),
    [older, question, answer],
  );
});

test("history and a live turn share one question and one real assistant ID", () => {
  const optimistic = presentTurn([], turn, live);
  assert.equal(optimistic[0].content, question.content);
  assert.equal(optimistic[1].id, answer.id);
  assert.deepEqual(presentTurn([question, answer], turn, live), [
    question,
    { ...answer, content: "前半后半" },
  ]);
  const completed = { ...answer, status: "completed" as const };
  assert.deepEqual(presentTurn([question, completed], turn, live), [
    question,
    completed,
  ]);
  assert.deepEqual(
    presentTurn([question, answer], turn, { ...live, id: crypto.randomUUID() }),
    [question, answer],
  );
});

test("only a stored assistant or duplicate supplies the historical skill, never a manual request", () => {
  const skill = { id: crypto.randomUUID(), name: "已删除的旧名称", version: 1 };
  const selected = {
    ...turn,
    input: {
      clientMessageId,
      content: question.content,
      skillId: skill.id,
      skillVersion: 1,
    },
  };
  const stored = { ...answer, skill };
  assert.ok(presentTurn([], selected, live).every((row) => !row.skill));
  assert.equal(presentTurn([question, stored], selected, live)[1].skill, skill);
  assert.equal(presentTurn([], { ...turn, existing: stored })[1].skill, skill);
  assert.deepEqual(
    presentTurn([question, answer], { ...turn, existing: stored }),
    [question, stored],
  );
  assert.equal(presentTurn([question, stored], turn)[1].skill, skill);
  assert.equal(
    presentTurn([question, { ...answer, skill: null }], turn)[1].skill,
    null,
  );
});

test("only the latest failed or stopped assistant with a parent can be retried", () => {
  assert.equal(retryableAssistant(answer), answer.id);
  assert.equal(retryableAssistant({ ...answer, status: "failed" }), answer.id);
  assert.equal(retryableAssistant({ ...answer, status: "completed" }), null);
  assert.equal(retryableAssistant({ ...answer, status: "generating" }), null);
  assert.equal(retryableAssistant({ ...answer, parentId: null }), null);
  assert.equal(retryableAssistant({ ...question, status: "failed" }), null);
  assert.equal(retryableAssistant([answer, question].at(-1)), null);
});

test("retry appends a separate assistant and duplicate JSON never duplicates persisted records", () => {
  const retry = {
    ...turn,
    input: { retryOf: answer.id, clientMessageId: crypto.randomUUID() },
  };
  const messages = presentTurn([question, answer], retry, {
    ...live,
    id: crypto.randomUUID(),
  });
  assert.deepEqual(messages.slice(0, 2), [question, answer]);
  assert.equal(messages.length, 3);
  assert.equal(messages[2].role, "assistant");
  assert.equal(messages[2].parentId, question.id);
  assert.equal(messages[2].clientMessageId, retry.input.clientMessageId);
  assert.deepEqual(
    presentTurn([question, answer], { ...turn, existing: answer }),
    [question, answer],
  );
  assert.deepEqual(presentTurn([question], { ...turn, existing: answer }), [
    question,
    answer,
  ]);
});

test("status-specific feedback is local and never displays arbitrary server or exception text", () => {
  const statuses = [400, 401, 403, 404, 409, 429, 503];
  const feedback = statuses.map((status) =>
    chatError(
      new HttpError(new Response(null, { status }), {
        message: "sensitive detail",
      }),
      "fallback",
    ),
  );
  assert.equal(new Set(feedback).size, statuses.length);
  assert.ok(
    feedback.every(
      (text) => !text.includes("sensitive") && text !== "fallback",
    ),
  );
  assert.equal(
    chatError(new Error("sensitive detail"), "fallback"),
    "fallback",
  );
  assert.match(
    chatError(new TypeError("sensitive detail"), "fallback"),
    /网络/,
  );
});

test("retry eligibility never reveals a redacted turn or survives a stale page or duplicate", () => {
  const hidden = { ...answer, redacted: true as const, content: "" };
  const eligible = { ...hidden, retryable: true as const };
  assert.equal(retryableAssistant(hidden), null);
  assert.equal(retryableAssistant(eligible), answer.id);
  assert.equal(retryableAssistant({ ...eligible, status: "failed" }), answer.id);
  assert.equal(retryableAssistant({ ...eligible, parentId: null }), null);
  assert.equal(retryableAssistant({ ...eligible, status: "generating" }), null);
  assert.equal(retryableAssistant({ ...eligible, status: "completed" }), null);
  assert.deepEqual(presentTurn([eligible], turn, live), [eligible]);
  assert.deepEqual(
    presentTurn([hidden], { ...turn, existing: eligible }),
    [hidden],
  );
  const stale = { list: [eligible], nextCursor: null };
  const latest = { list: [hidden], nextCursor: "older" };
  assert.deepEqual(historyMessages(conversationId, [latest, stale]), [hidden]);
  assert.deepEqual(historyMessages(conversationId, [stale, latest]), [eligible]);
  assert.deepEqual(
    historyMessages(conversationId, [{ ...latest, list: [eligible, question] }]),
    [hidden, question],
  );
});

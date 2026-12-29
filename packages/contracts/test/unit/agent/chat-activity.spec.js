import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canUpdateChatActivity,
  chatActivityPartSchema,
  chatActivitySchema,
  chatMessageSchema,
  readChatMessageSchema,
  sendMessageSchema,
} from '@best/contracts';

const id = crypto.randomUUID();
const data = {
  kind: 'mcp',
  name: '查询',
  service: '时间服务',
  connection: 'remote',
  inputCount: 1,
  status: 'running',
};
const part = { type: 'data-activity', id, data };
const entry = { offset: 1, part };
const date = new Date().toISOString();
const message = {
  id: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
  role: 'assistant',
  clientMessageId: crypto.randomUUID(),
  parentId: crypto.randomUUID(),
  content: 'a😀b',
  createdAt: date,
  updatedAt: date,
  status: 'generating',
};
const valid = (schema, value) => assert.deepEqual(schema.parse(value), value);
const invalid = (schema, value) =>
  assert.equal(schema.safeParse(value).success, false);

test('public parts reject additional payloads, invalid labels and metadata', () => {
  valid(chatActivityPartSchema, part);
  for (const key of [
    'args',
    'result',
    'command',
    'reasoning',
    'callId',
    'approvalId',
    'credentials',
    'url',
  ]) {
    invalid(chatActivityPartSchema, {
      ...part,
      data: { ...data, [key]: 'private' },
    });
  }
  for (const extra of [
    { id: 'call' },
    { transient: true },
    { type: 'reasoning' },
    { providerMetadata: {} },
  ]) {
    invalid(chatActivityPartSchema, { ...part, ...extra });
  }
  for (const extra of [
    { name: 'a'.repeat(65) },
    { service: 'https://example.test' },
    { name: 'Bearer example' },
    { connection: 'stdio' },
    { resultBytes: 1 },
    { durationMs: 0 },
    { inputCount: -1 },
    { status: 'failed', error: 'raw failure' },
    { status: 'denied', resultBytes: 1024 },
    { status: 'completed', resultBytes: 16777217 },
    { status: 'cancelled', durationMs: 86400001 },
  ])
    invalid(chatActivitySchema, { ...data, ...extra });
});

test('terminal output and public summaries are bounded, pure display data', () => {
  const terminal = { kind: 'terminal', status: 'running', operation: 'test' };
  valid(chatActivitySchema, {
    ...terminal,
    output: '通过\n',
    status: 'completed',
    exitCode: 0,
  });
  valid(chatActivitySchema, {
    ...terminal,
    status: 'failed',
    error: 'timeout',
  });
  for (const extra of [
    { output: 'x'.repeat(4097) },
    { operation: 'shell' },
    { exitCode: 0 },
    { truncated: true },
    { status: 'completed', exitCode: 1 },
    { status: 'denied' },
    { output: '\x1b[31m' },
  ])
    invalid(chatActivitySchema, { ...terminal, ...extra });
  for (const summary of [
    ' ',
    'x'.repeat(2049),
    '<think>hidden',
    '/private/file',
    'TOKEN=sample',
    'Authorization: value',
    'sk-fakeexample',
    'x\u202ey',
  ]) {
    invalid(chatActivitySchema, {
      kind: 'reasoning-summary',
      status: 'running',
      summary,
    });
  }
});

test('only active IDs progress, without changing identity, shortening output or reopening', () => {
  const pending = { ...data, status: 'pending' };
  const completed = { ...data, status: 'completed' };
  assert.equal(canUpdateChatActivity(undefined, pending), true);
  assert.equal(canUpdateChatActivity(undefined, completed), false);
  assert.equal(canUpdateChatActivity(pending, completed), false);
  assert.equal(canUpdateChatActivity(pending, data), true);
  for (const status of ['cancelled', 'failed', 'denied', 'completed']) {
    const end = { ...data, status };
    assert.equal(canUpdateChatActivity(data, end), true);
    assert.equal(canUpdateChatActivity(end, data), false);
  }
  for (const change of [
    { kind: 'tool' },
    { connection: 'local' },
    { service: '另一服务' },
    { name: '改名' },
    { inputCount: 2 },
  ]) {
    assert.equal(
      canUpdateChatActivity(data, { ...completed, ...change }),
      false,
    );
  }
  const terminal = {
    kind: 'terminal',
    operation: 'test',
    status: 'running',
    output: 'a',
  };
  assert.equal(
    canUpdateChatActivity(terminal, { ...terminal, output: 'ab' }),
    true,
  );
  assert.equal(
    canUpdateChatActivity(terminal, { ...terminal, output: 'b' }),
    false,
  );
  assert.equal(
    canUpdateChatActivity({ ...terminal, truncated: true }, terminal),
    false,
  );
});

test('history verifies role, status, ID uniqueness, bounds and UTF-16 boundaries', () => {
  valid(chatMessageSchema, message);
  valid(chatMessageSchema, { ...message, activities: [entry] });
  const other = {
    ...entry,
    offset: 0,
    part: { ...part, id: crypto.randomUUID() },
  };
  for (const change of [
    { role: 'user' },
    { id },
    { status: 'completed' },
    { redacted: true },
    { activities: [entry, entry] },
    { activities: [entry, other] },
    { activities: [{ ...entry, offset: 2 }] },
    { activities: [{ ...entry, offset: 5 }] },
    { activities: [] },
    {
      activities: Array.from({ length: 161 }, () => ({
        ...entry,
        part: { ...part, id: crypto.randomUUID() },
      })),
    },
  ])
    invalid(chatMessageSchema, { ...message, activities: [entry], ...change });
  invalid(chatMessageSchema, { ...message, redacted: true });
  valid(chatMessageSchema, {
    ...message,
    redacted: true,
    content: '当前无权查看此回答',
  });
  invalid(sendMessageSchema, {
    content: 'q',
    clientMessageId: id,
    activities: [entry],
  });
});

test('readers discard only future data variants and refuse malformed known parts', () => {
  const future = {
    ...entry,
    part: { ...part, data: { kind: 'future', private: true } },
  };
  invalid(chatMessageSchema, { ...message, activities: [future] });
  assert.deepEqual(
    readChatMessageSchema.parse({ ...message, activities: [future] }),
    message,
  );
  assert.deepEqual(
    readChatMessageSchema.parse({ ...message, activities: [future, entry] })
      .activities,
    [entry],
  );
  invalid(readChatMessageSchema, {
    ...message,
    activities: [
      { ...entry, part: { ...part, data: { ...data, token: 'raw' } } },
    ],
  });
});

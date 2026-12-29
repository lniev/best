import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canUpdateChatActivity,
  chatActivityPartSchema,
  chatActivitySchema,
  chatTodoListSchema,
  messagePartSchema,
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

test('framework TODO snapshots admit only bounded, public, completed lists', () => {
  const start = { kind: 'todo-list', name: '更新任务清单', status: 'running' };
  const todo = { content: '检查变更', status: 'in_progress' };
  const finish = { ...start, status: 'completed', todos: [todo] };
  valid(chatActivitySchema, start);
  valid(chatActivitySchema, finish);
  valid(chatActivitySchema, { ...finish, todos: [] });
  assert.equal(canUpdateChatActivity(start, finish), true);
  assert.equal(canUpdateChatActivity(finish, start), false);
  assert.equal(canUpdateChatActivity(undefined, finish), false);
  invalid(chatActivitySchema, { ...finish, kind: 'tool' });
  invalid(chatActivitySchema, { ...finish, status: 'running' });
  invalid(chatActivitySchema, { ...finish, name: 'other' });
  invalid(chatActivitySchema, { ...start, status: 'completed' });
  invalid(chatTodoListSchema, Array(25).fill(todo));
  invalid(chatTodoListSchema, [{ ...todo, status: 'complete' }]);
  invalid(chatTodoListSchema, [{ ...todo, args: 'private' }]);
  for (const content of [' ', 'x'.repeat(201), 'raw\ncommand', '<script>', 'token=secret',
    '密钥：secret', 'api_key=private', 'ghp_1234567890', 'a\u202eb', '/tmp/a'])
    invalid(chatTodoListSchema, [{ ...todo, content }]);
  const activity = { ...part, data: finish };
  valid(messagePartSchema, { id, type: 'todo-list', activity });
  invalid(messagePartSchema, { id: crypto.randomUUID(), type: 'todo-list', activity });
  invalid(messagePartSchema, { id, type: 'todo-list', activity: part });
  invalid(messagePartSchema, { id, type: 'tool', title: start.name, status: 'completed', activity });
});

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

test('subagent activity progresses safely and locks identity', () => {
  const pending = { kind: 'subagent', name: '子智能体', agent: 'analyst', status: 'pending', task: '分析问题' };
  const running = { ...pending, status: 'running' };
  const done = { ...running, status: 'completed', result: '第一行\n第二行', resultBytes: 7 };
  for (const activity of [pending, running, done]) valid(chatActivitySchema, activity);
  assert.equal(canUpdateChatActivity(pending, running), true);
  assert.equal(canUpdateChatActivity(running, done), true);
  for (const change of [{ task: '另一个问题' }, { agent: 'reviewer' }, { name: '改名' }])
    assert.equal(canUpdateChatActivity(running, { ...done, ...change }), false);
  assert.equal(canUpdateChatActivity(done, done), false);
  for (const status of ['failed', 'denied', 'cancelled']) {
    const end = { ...running, status };
    valid(chatActivitySchema, end);
    assert.equal(canUpdateChatActivity(running, end), true);
    invalid(chatActivitySchema, { ...end, result: '不应保存' });
    invalid(chatActivitySchema, { ...end, resultBytes: 1 });
  }
  valid(chatActivitySchema, { ...done, task: 'a'.repeat(500), result: 'x'.repeat(4000) });
  for (const change of [{ task: 'a'.repeat(501) }, { result: 'x'.repeat(4001) }])
    invalid(chatActivitySchema, { ...done, ...change });
  for (const result of ['token=sample', 'api_key=private', '密码：secret', 'Bearer abcdefgh',
    '<think>隐藏推理</think>', 'a\u202eb', '\x1b[31m'])
    invalid(chatActivitySchema, { ...done, result });
  for (const extra of [{ reasoning: '私有推理' }, { callId: 'call-1' }, { args: '{}' }, { unknown: true }])
    invalid(chatActivitySchema, { ...done, ...extra });
  invalid(chatActivitySchema, { ...pending, status: 'active' });
  for (const status of ['pending', 'running']) {
    invalid(chatActivitySchema, { ...pending, status, durationMs: 1 });
    invalid(chatActivitySchema, { ...pending, status, result: '不能提前公开' });
  }

  const activityPart = { ...part, data: done };
  const history = { offset: 3, part: activityPart };
  const toolPart = { id: part.id, type: 'tool', title: done.name, status: done.status, activity: activityPart };
  valid(chatActivityPartSchema, activityPart);
  valid(messagePartSchema, toolPart);
  for (const part of [
    { ...toolPart, id: crypto.randomUUID() },
    { ...toolPart, status: 'running' },
    { ...toolPart, title: '伪造标题' },
    { ...toolPart, action: 'run' },
    { ...toolPart, toolCallId: 'call-1' },
  ]) invalid(messagePartSchema, part);
  invalid(messagePartSchema, { id: part.id, type: 'reasoning', text: '思考', activity: activityPart });
  const recovered = readChatMessageSchema.parse({ ...message, activities: [history] });
  assert.equal(recovered.activities.length, 1);
  assert.deepEqual(recovered, { ...message, activities: [history] });
  const hidden = { ...message, redacted: true, content: '当前无权查看此回答' };
  invalid(readChatMessageSchema, { ...hidden, activities: [history] });
  invalid(readChatMessageSchema, { ...hidden, parts: [toolPart] });
});

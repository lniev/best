import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canUpdatePluginTask,
  chatActivityPartSchema,
  chatActivitySchema,
  classifyPluginTaskEvent,
  pluginServiceCallSchema,
  pluginTaskCancelResultSchema,
  pluginTaskLookupSchema,
  pluginTaskResultPageSchema,
  pluginTaskSnapshotSchema,
} from '../../../dist/index.js';

const taskId = 'compare-42';
const running = {
  taskId,
  seq: 8,
  state: 'running',
  progress: { completed: 6, total: 10 },
  label: '正在对比第 6 段',
};
const done = {
  taskId,
  seq: 9,
  state: 'succeeded',
  progress: { completed: 10, total: 10 },
  result: 'available',
};
const error = { code: 'NOT_READY', message: '服务不可用' };

function reject(schema, ...values) {
  for (const value of values)
    assert.equal(schema.safeParse(value).success, false);
}

test('matches only fixed service targets to their exact input, including the reserved file shape', () => {
  const target = 'math.squares';
  for (const count of [1, 10000])
    pluginServiceCallSchema.parse({ target, input: { count } });
  pluginServiceCallSchema.parse({
    target: 'reader.compare',
    input: { fileGroupRef: 'pair-1' },
  });
  for (const count of [-1, 0, 1.5, '2', Infinity, 10001, NaN])
    reject(pluginServiceCallSchema, { target, input: { count } });
  reject(
    pluginServiceCallSchema,
    { target, input: { fileGroupRef: 'pair-1' } },
    { target: 'reader.compare', input: { count: 1 } },
    { target: 'reader.compare', input: { fileGroupRef: '/private/a' } },
    { target: 'reader.compare', input: { fileGroupRef: 'x', path: 'a' } },
    { target: 'math.*', input: { count: 1 } },
    { target: 'exec.run', input: { count: 1 } },
    { target, input: { count: 1, approved: true } },
    { target, input: { count: 1 }, requestId: 'x' },
  );
});

test('restricts progress, errors and result visibility by task state', () => {
  const base = { taskId, seq: 1 };
  for (const state of [
    'queued',
    'running',
    'waiting_user',
    'cancelling',
    'cancelled',
    'interrupted',
  ]) {
    pluginTaskSnapshotSchema.parse({ ...base, state });
    reject(
      pluginTaskSnapshotSchema,
      { ...base, state, result: 'available' },
      { ...base, state, error },
    );
  }
  for (const value of [
    running,
    done,
    { ...done, result: 'expired' },
    { ...base, state: 'failed', error },
  ])
    assert.deepEqual(pluginTaskSnapshotSchema.parse(value), value);
  reject(
    pluginTaskSnapshotSchema,
    { ...base, state: 'paused' },
    { ...base, state: 'failed' },
    { ...base, state: 'succeeded' },
    { ...done, result: 'none' },
    { ...done, error },
    { ...done, progress: running.progress },
    { ...running, state: 'queued' },
    { ...running, label: ' /private/input' },
    { ...running, label: 'a'.repeat(65) },
    { ...running, label: 'api_key=hidden' },
    { ...running, label: '\u202eX' },
  );
  for (const seq of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1])
    reject(pluginTaskSnapshotSchema, { ...running, seq });
  for (const [completed, total] of [
    [-1, 1],
    [2, 1],
    [0, 0],
    [0, 10001],
    [0.5, 1],
    [1, 1.1],
  ])
    reject(pluginTaskSnapshotSchema, {
      ...running,
      progress: { completed, total },
    });
  pluginTaskSnapshotSchema.parse({
    ...running,
    seq: Number.MAX_SAFE_INTEGER,
    progress: { completed: 0, total: 10000 },
  });
});

test('rejects private task data and any attempt to encode a snapshot as a chat activity', () => {
  for (const field of [
    'installationId',
    'userId',
    'deviceId',
    'revisionId',
    'conversationId',
    'messageId',
    'input',
    'items',
    'localRef',
    'permission',
    'path',
    'target',
    'requestId',
  ])
    reject(pluginTaskSnapshotSchema, { ...running, [field]: 'private' });
  reject(chatActivitySchema, running, { kind: 'task', ...running });
  reject(chatActivityPartSchema, {
    type: 'data-activity',
    id: '06faa195-d2e9-4941-8742-5351fb03a1df',
    data: running,
  });
  reject(pluginTaskSnapshotSchema, { ...running, type: 'data-activity' });
});

test('keeps acceptance, absence and uncertainty distinct, with no snapshot on either negative branch', () => {
  pluginTaskLookupSchema.parse({ status: 'accepted', task: done });
  for (const status of ['not_accepted', 'unknown']) {
    pluginTaskLookupSchema.parse({ status });
    reject(pluginTaskLookupSchema, { status, task: running });
  }
  reject(
    pluginTaskLookupSchema,
    { status: 'accepted' },
    { status: 'timeout' },
    { status: 'accepted', taskId },
  );
});

test('acknowledges cancellation only while stopping or after reaching a terminal state', () => {
  for (const state of ['cancelling', 'cancelled', 'interrupted'])
    pluginTaskCancelResultSchema.parse({ ...running, state });
  pluginTaskCancelResultSchema.parse(done);
  pluginTaskCancelResultSchema.parse({ ...running, state: 'failed', error });
  reject(
    pluginTaskCancelResultSchema,
    running,
    { ...running, state: 'waiting_user' },
    { taskId, seq: 1, state: 'queued' },
  );
});

test('commits adjacent states, including wait and confirmed stop, without regressing or accepting late results', () => {
  const sequence = [
    'queued',
    'running',
    'waiting_user',
    'running',
    'cancelling',
    'cancelled',
  ].map((state, i) => ({ taskId, seq: i + 1, state }));
  for (const [i, s] of sequence.entries())
    if (i) assert.ok(canUpdatePluginTask(sequence[i - 1], s));
  assert.ok(canUpdatePluginTask(running, done));
  for (const state of ['failed', 'interrupted']) {
    const terminal = {
      taskId,
      state,
      seq: 6,
      ...(state === 'failed' ? { error } : {}),
    };
    assert.ok(canUpdatePluginTask(sequence[4], terminal));
    assert.equal(canUpdatePluginTask(terminal, { ...running, seq: 7 }), false);
  }
  for (const [from, to] of [
    [sequence[1], { ...sequence[5], seq: 3 }],
    [sequence[2], { ...done, seq: 4 }],
    [sequence[4], { ...done, seq: 6 }],
    [sequence[5], { ...running, seq: 7 }],
    [running, { ...done, seq: 10 }],
    [running, { ...done, taskId: 'another' }],
    [running, { ...running, seq: 9, progress: { completed: 5, total: 10 } }],
    [running, { ...running, seq: 9, progress: { completed: 7, total: 11 } }],
    [running, { taskId, state: 'running', seq: 9 }],
  ])
    assert.equal(canUpdatePluginTask(from, to), false);
});

test('ignores old, duplicate and unrelated frames, refreshes gaps and only expires a successful result once', () => {
  for (const stale of [
    running,
    { ...running, seq: 1 },
    { ...done, taskId: 'other' },
  ])
    assert.equal(classifyPluginTaskEvent(running, stale), 'ignore');
  assert.equal(
    classifyPluginTaskEvent(running, { ...done, seq: 11 }),
    'refresh',
  );
  assert.equal(
    classifyPluginTaskEvent(running, {
      ...running,
      seq: 9,
      state: 'cancelled',
    }),
    'refresh',
  );
  assert.equal(classifyPluginTaskEvent(running, done), 'apply');
  const expired = { ...done, seq: 10, result: 'expired' };
  assert.equal(classifyPluginTaskEvent(done, expired), 'apply');
  assert.equal(canUpdatePluginTask(expired, { ...done, seq: 11 }), false);
  assert.equal(canUpdatePluginTask(done, { ...running, seq: 10 }), false);
  assert.equal(canUpdatePluginTask(expired, { ...expired, seq: 11 }), false);
});

test('bounds result pages and requires continuous valid squares without paths or download links', () => {
  const items = Array.from({ length: 101 }, (_, n) => ({
    index: n + 1,
    square: (n + 1) ** 2,
  }));
  pluginTaskResultPageSchema.parse({
    items: items.slice(0, 100),
    nextCursor: 'next-1',
  });
  pluginTaskResultPageSchema.parse({
    items: [{ index: 10000, square: 100000000 }],
  });
  pluginTaskResultPageSchema.parse({ items: [] });
  reject(
    pluginTaskResultPageSchema,
    { items },
    { items: [], nextCursor: 'more' },
    { items: [items[0], items[2]] },
    { items: [items[1], items[1]] },
    { items: [{ index: 2, square: 5 }] },
    { items: [{ index: 0, square: 0 }] },
    { items: [{ index: 10000, square: 100000000 }], nextCursor: 'more' },
    { items: [{ ...items[0], localRef: 'private' }] },
    { items: [items[0]], nextCursor: 'https://example.org/' },
  );
});

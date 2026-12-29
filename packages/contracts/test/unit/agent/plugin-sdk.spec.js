import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PLUGIN_SDK_LIMITS,
  PLUGIN_SQUARES_TARGET as target,
  decodePluginSdkFrame,
  parsePluginSdkEvent,
  parsePluginSdkResponse,
  pluginSdkChallengeSchema,
  pluginSdkConnectOptionsSchema,
  pluginSdkContextSchema,
  pluginSdkErrorSchema,
  pluginSdkEventSchema,
  pluginSdkRequestSchema,
  pluginSdkResponseSchema,
} from '../../../dist/index.js';

const requestId = 'q-1';
const challenge = 'ab'.repeat(16);
const taskId = 'task-1';
const task = { taskId, seq: 1, state: 'queued' };
const context = {
  locale: 'zh-CN',
  theme: 'light',
  platform: 'desktop',
  viewId: 'main',
  capabilities: [
    { action: 'services.call', target },
    { action: 'tasks.observe', target },
  ],
  taskId,
};
const call = { target, input: { count: 4 } };
const event = { event: 'task.updated', subscriptionId: requestId, data: task };
const request = (method, params = {}) => ({ requestId, method, params });
const ok = (data) => ({ requestId, ok: true, data });
const denied = {
  requestId,
  ok: false,
  error: { code: 'DENIED', message: '无权执行此操作' },
};
const subscribe = request('tasks.subscribe', { taskId, after: 0 });
const cases = [
  [request('connect', { sdkMajor: 1, challenge }), null],
  [request('context.get'), context],
  [request('views.open', { target: 'local' }), false],
  [request('services.call', call), task],
  [
    request('tasks.lookup', { target, requestId: 'original' }),
    { status: 'accepted', task },
  ],
  [request('tasks.get', { taskId }), task],
  [subscribe, null],
  [
    request('tasks.cancel', { taskId }),
    { taskId, state: 'cancelling', seq: 2 },
  ],
  [
    request('tasks.readResult', { taskId }),
    { items: [{ index: 1, square: 1 }] },
  ],
  [request('tasks.unsubscribe', { subscriptionId: 's-1' }), null],
  [request('disconnect'), null],
];

function reject(schema, ...values) {
  for (const value of values)
    assert.equal(schema.safeParse(value).success, false);
}

test('accepts distinct wire directions and correlates every successful method to its request', () => {
  for (const [req, data] of cases) {
    const response = ok(data);
    assert.deepEqual(pluginSdkRequestSchema.parse(req), req);
    assert.deepEqual(parsePluginSdkResponse(req, response), response);
    assert.deepEqual(parsePluginSdkResponse(req, denied), denied);
    assert.equal(
      parsePluginSdkResponse(req, { ...response, requestId: 'old' }),
      null,
    );
    assert.equal(
      parsePluginSdkResponse(req, { ...denied, requestId: 'old' }),
      null,
    );
    assert.equal(
      parsePluginSdkResponse(req, ok(data === null ? task : null)),
      null,
    );
    reject(pluginSdkRequestSchema, response, denied, event, {
      ...req,
      ok: true,
    });
    reject(pluginSdkEventSchema, req, response, denied);
    reject(pluginSdkResponseSchema, req, event);
  }
});

test('requires exactly SDK v1 and a private challenge, never a page-supplied identity or grant', () => {
  pluginSdkConnectOptionsSchema.parse({ sdkMajor: 1 });
  pluginSdkChallengeSchema.parse({ challenge });
  reject(
    pluginSdkConnectOptionsSchema,
    { sdkMajor: 1, challenge },
    { sdkMajor: 2 },
  );
  reject(
    pluginSdkChallengeSchema,
    { challenge: 'A'.repeat(32) },
    { challenge: 'ab' },
    { challenge, instanceId: 'x' },
  );
  for (const params of [
    { challenge },
    { sdkMajor: 1 },
    { sdkMajor: 2, challenge },
    { sdkMajor: 1, challenge: 'x' },
  ])
    reject(pluginSdkRequestSchema, request('connect', params));
  for (const key of [
    'deviceId',
    'userId',
    'token',
    'installationId',
    'revisionId',
    'version',
    'viewId',
    'instanceId',
    'origin',
    'permissions',
    'conversationId',
    'messageId',
    'approved',
    'sdk',
  ]) {
    for (const [req] of cases)
      reject(
        pluginSdkRequestSchema,
        { ...req, [key]: 'fake' },
        request(req.method, { ...req.params, [key]: 'fake' }),
      );
  }
});

test('exposes only display context, with unique view-scoped capabilities and no privileged actions', () => {
  pluginSdkContextSchema.parse({
    ...context,
    theme: 'dark',
    platform: 'web',
    capabilities: [{ action: 'views.open', target: 'detail' }],
  });
  for (const cap of [
    { action: 'views.open', target: 'main' },
    { action: 'tasks.get', target },
    { action: 'tasks.observe', target: '*' },
    { action: 'services.start', target: 'reader' },
    { action: 'pages.open', target: 'online' },
    { action: 'tasks.observe', target, view: 'main' },
    context.capabilities[0],
  ])
    reject(pluginSdkContextSchema, {
      ...context,
      capabilities: [...context.capabilities, cap],
    });
  reject(
    pluginSdkContextSchema,
    { ...context, locale: '../en' },
    { ...context, deviceId: 'x' },
    { ...context, token: 'private' },
    {
      ...context,
      capabilities: Array.from({ length: 257 }, (_, n) => ({
        action: 'views.open',
        target: 'view' + n,
      })),
    },
  );
});

test('rejects arbitrary host methods, destinations and malformed request identifiers', () => {
  for (const method of [
    'services.start',
    'pages.open',
    'tools.call',
    'execute',
    'fetch',
    'tasks.approve',
    'tasks.list',
    'chat.send',
    'task.updated',
    'constructor',
    '__proto__',
  ])
    reject(pluginSdkRequestSchema, request(method));
  for (const target of [
    'https://example.org',
    '*',
    '../x',
    '1st',
    'x'.repeat(65),
  ])
    reject(pluginSdkRequestSchema, request('views.open', { target }));
  const req = request('views.open', { target: 'x'.repeat(64) });
  pluginSdkRequestSchema.parse({ ...req, requestId: 'a'.repeat(128) });
  for (const requestId of ['', null, '_x', 'bad/id', 'x\n', 'x'.repeat(129)])
    reject(pluginSdkRequestSchema, { ...req, requestId });
});

test('keeps a stable promoted call key on reconnect and uses a fresh outer lookup id', () => {
  const first = pluginSdkRequestSchema.parse(request('services.call', call));
  const same = pluginSdkRequestSchema.parse({
    method: 'services.call',
    params: { input: { count: 4 }, target },
    requestId,
  });
  assert.equal(JSON.stringify(first), JSON.stringify(same));
  const changed = pluginSdkRequestSchema.parse(
    request('services.call', { target, input: { count: 5 } }),
  );
  assert.notDeepEqual(first.params, changed.params);
  reject(
    pluginSdkRequestSchema,
    request('services.call', { ...call, requestId }),
    request('tasks.lookup', { target, requestId }),
    request('tasks.lookup', { target }),
    request('tasks.unsubscribe', { subscriptionId: requestId }),
  );
  for (const status of ['unknown', 'not_accepted', 'accepted']) {
    const req = {
      ...request('tasks.lookup', { target, requestId }),
      requestId: 'reconnected',
    };
    const data = status === 'accepted' ? { status, task } : { status };
    pluginSdkRequestSchema.parse(req);
    const reply = { ...ok(data), requestId: req.requestId };
    assert.deepEqual(parsePluginSdkResponse(req, reply), reply);
    assert.equal(parsePluginSdkResponse(req, ok(data)), null);
    assert.equal(parsePluginSdkResponse(req, { ...reply, data: task }), null);
  }
});

test('supports structured refusals but never accepts file references or unavailable file-service successes', () => {
  const error = { code: 'UNSUPPORTED', message: '此平台暂不支持' };
  const refusal = { requestId, ok: false, error };
  const compare = 'reader.compare';
  for (const req of [
    request('files.selectRead', { target: 'pair' }),
    request('services.call', {
      target: compare,
      input: { fileGroupRef: 'pair-1' },
    }),
    request('tasks.lookup', { target: compare, requestId: 'compare-1' }),
  ]) {
    pluginSdkRequestSchema.parse(req);
    assert.deepEqual(parsePluginSdkResponse(req, refusal), refusal);
    for (const data of [
      null,
      task,
      { ref: 'pair-1', count: 2 },
      { status: 'accepted', task },
    ])
      assert.equal(parsePluginSdkResponse(req, ok(data)), null);
  }
  reject(
    pluginSdkRequestSchema,
    request('files.selectRead', { target: 'folder' }),
    request('files.selectRead', { target: 'pair', path: '/private' }),
  );
  reject(
    pluginSdkResponseSchema,
    { ...refusal, data: null },
    { ...ok(null), error },
    ok({ ref: 'pair-1', count: 2 }),
  );
});

test('keeps errors bounded and structured without raw stack traces, paths or credentials', () => {
  for (const code of [
    'CANCELLED',
    'DENIED',
    'UNSUPPORTED',
    'NOT_READY',
    'INVALID_REQUEST',
    'CONFLICT',
    'STALE_CONTEXT',
    'ACCESS_REVOKED',
    'TIMEOUT',
    'DISCONNECTED',
    'RESULT_EXPIRED',
  ])
    pluginSdkErrorSchema.parse({ code, message: '暂不可用' });
  const error = { code: 'CANCELLED', message: '已取消选择' };
  pluginSdkErrorSchema.parse(error);
  reject(
    pluginSdkErrorSchema,
    { ...error, stack: 'internal' },
    { ...error, code: 'OK' },
  );
  for (const message of [
    '',
    'x'.repeat(129),
    'a\nb',
    'C:\\Users',
    '/tmp/result',
    'Bearer fakevalue123',
    'password=secret',
    '\u202eab',
  ])
    reject(pluginSdkErrorSchema, { ...error, message });
});

test('requires a live subscription key, matching task and strictly newer full snapshot', () => {
  assert.deepEqual(parsePluginSdkEvent(subscribe, event), event);
  for (const value of [
    { ...event, subscriptionId: 'old' },
    { ...event, data: { ...task, taskId: 'other' } },
    { ...event, approved: true },
    { ...event, data: { seq: 2 } },
  ])
    assert.equal(parsePluginSdkEvent(subscribe, value), null);
  const again = {
    ...request('tasks.subscribe', { taskId, after: 1 }),
    requestId: 'new',
  };
  assert.equal(parsePluginSdkEvent(again, event), null);
  assert.equal(
    parsePluginSdkEvent(again, { ...event, subscriptionId: 'new' }),
    null,
  );
  const next = {
    ...event,
    subscriptionId: 'new',
    data: { taskId, seq: 2, state: 'running' },
  };
  assert.deepEqual(parsePluginSdkEvent(again, next), next);
  for (const after of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1])
    reject(
      pluginSdkRequestSchema,
      request('tasks.subscribe', { taskId, after }),
    );
  assert.equal(
    parsePluginSdkResponse(request('tasks.get', { taskId: 'other' }), ok(task)),
    null,
  );
  assert.equal(
    parsePluginSdkResponse(request('tasks.cancel', { taskId }), ok(task)),
    null,
  );
});

test('checks first page, limit, cursor and response length against the exact read', () => {
  const items = Array.from({ length: 100 }, (_, n) => ({
    index: n + 1,
    square: (n + 1) ** 2,
  }));
  const read = (params) => request('tasks.readResult', { taskId, ...params });
  for (const limit of [0, 1.5, 101, '1'])
    reject(pluginSdkRequestSchema, read({ limit }));
  for (const cursor of ['', null, '../results', 'x'.repeat(129)])
    reject(pluginSdkRequestSchema, read({ cursor }));
  pluginSdkRequestSchema.parse(read({ limit: 100 }));
  assert.ok(parsePluginSdkResponse(read({ limit: 100 }), ok({ items })));
  assert.equal(
    parsePluginSdkResponse(read(), ok({ items: items.slice(0, 21) })),
    null,
  );
  assert.equal(
    parsePluginSdkResponse(
      read({ limit: 1 }),
      ok({ items: items.slice(0, 2) }),
    ),
    null,
  );
  assert.equal(
    parsePluginSdkResponse(read(), ok({ items: items.slice(1, 2) })),
    null,
  );
  const nextPage = { items: items.slice(1, 3), nextCursor: 'c2' };
  assert.equal(
    parsePluginSdkResponse(
      read({ cursor: 'c1' }),
      ok({ items: items.slice(0, 1) }),
    ),
    null,
  );
  assert.ok(parsePluginSdkResponse(read({ cursor: 'c1' }), ok(nextPage)));
  assert.equal(
    parsePluginSdkResponse(read({ cursor: 'c2' }), ok(nextPage)),
    null,
  );
});

test('rejects non-data structured clones and noncanonical, duplicate or oversized renderer frames', () => {
  const raw = JSON.stringify(request('services.call', call));
  assert.deepEqual(
    pluginSdkRequestSchema.parse(decodePluginSdkFrame(raw)),
    request('services.call', call),
  );
  for (const text of [
    null,
    {},
    '[]',
    'null',
    '{',
    raw + ' ',
    raw.replace('"count":4', '"count":1,"count":4'),
    raw.replace('"count":4', '"count":4.00000000000000001'),
    ' '.repeat(PLUGIN_SDK_LIMITS.frameLength + 1),
  ])
    assert.equal(decodePluginSdkFrame(text), null);
  const cycle = {};
  cycle.self = cycle;
  for (const params of [
    new Map(),
    new Date(),
    new Uint8Array(),
    cycle,
    Object.create({ approved: true }),
    {
      get id() {
        throw new Error('should not run');
      },
    },
  ])
    reject(pluginSdkRequestSchema, request('disconnect', params));
  reject(
    pluginSdkRequestSchema,
    raw,
    request('tasks.readResult', { taskId, cursor: undefined }),
    request('tasks.subscribe', { taskId, after: -0 }),
  );
  reject(pluginSdkResponseSchema, ok({ ...context, capabilities: Array(2) }));
});

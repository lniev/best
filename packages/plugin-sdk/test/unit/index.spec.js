import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import {
  parsePluginSdkEvent,
  parsePluginSdkResponse,
  pluginSdkRequestSchema,
} from '@best/contracts';
import * as sdk from '@best/plugin-sdk';

const options = { sdkMajor: 1 };
const taskId = 'task-1';
const target = 'math.squares';
const action = { target, input: { count: 4 }, requestId: 'create-1' };
const running = (seq) => ({ taskId, state: 'running', seq });
const context = {
  locale: 'zh-CN',
  theme: 'dark',
  platform: 'web',
  viewId: 'main',
  capabilities: [],
};
const code = (code) => (error) => error.code === code;

// Only the fixed renderer and transport are simulated. Exercise the public
// package and use the host contracts on both sides of the simulated link.
function renderer(t) {
  let receive;
  const requests = [];
  const self = globalThis.self;
  t.after(() => {
    if (self === undefined) delete globalThis.self;
    else globalThis.self = self;
  });
  const view = {
    listen(fn) {
      if (receive) throw Error('already listening');
      receive = fn;
    },
    send(text) {
      const frame = JSON.parse(text);
      assert.equal(JSON.stringify(frame), text);
      if (frame.method === 'connect') {
        assert.deepEqual(frame.params, options);
        frame.params.challenge = 'a'.repeat(32);
      }
      requests.push(pluginSdkRequestSchema.parse(frame));
    },
  };
  globalThis.self = { __bestViewV1: view };
  function send(value) {
    receive(JSON.stringify(value));
  }
  function respond(request, payload) {
    const response = parsePluginSdkResponse(request, {
      requestId: request.requestId,
      ...payload,
    });
    assert.ok(response);
    send(response);
  }
  const success = (request, data = null) =>
    respond(request, { ok: true, data });
  const reject = (request, code) =>
    respond(request, { ok: false, error: { code, message: '操作不可用' } });
  function update(request, data) {
    const event = parsePluginSdkEvent(request, {
      event: 'task.updated',
      subscriptionId: request.requestId,
      data,
    });
    assert.ok(event);
    send(event);
  }
  return {
    requests,
    send,
    success,
    reject,
    update,
    receive: (text) => receive(text),
    view,
    last: () => requests.at(-1),
  };
}

async function open(t) {
  const host = renderer(t);
  const pending = sdk.connect(options);
  assert.equal(host.last().method, 'connect');
  assert.match(host.last().requestId, /^[a-f0-9]{32}$/);
  host.success(host.last());
  const client = await pending;
  t.after(() => client.disconnect());
  return { ...host, client };
}

test('only exports connect and requires the injected endpoint and exact major', async (t) => {
  assert.deepEqual(Object.keys(sdk), ['connect']);
  await assert.rejects(sdk.connect(options), code('UNSUPPORTED'));
  const h = renderer(t);
  await assert.rejects(sdk.connect({ sdkMajor: 2 }), code('UNSUPPORTED'));
  await assert.rejects(
    sdk.connect({ ...options, challenge: 'a'.repeat(32) }),
    code('INVALID_REQUEST'),
  );
  assert.equal(h.requests.length, 0);
  const p = sdk.connect(options);
  h.reject(h.last(), 'DENIED');
  await assert.rejects(p, code('DENIED'));
  await assert.rejects(sdk.connect(options), code('CONFLICT'));
});

test('a missing handshake reply fails closed and never reconnects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = renderer(t);
  const pending = sdk.connect(options);
  t.mock.timers.tick(10000);
  await assert.rejects(pending, code('TIMEOUT'));
  h.success(h.last());
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ['connect'],
  );
});

test('a second connect never registers another listener or breaks the current client', async (t) => {
  const h = await open(t);
  h.view.listen = () => assert.fail('duplicate listener');
  await assert.rejects(sdk.connect(options), code('CONFLICT'));
  const p = h.client.context.get();
  h.success(h.last(), context);
  assert.deepEqual(await p, context);
});

test('correlates concurrent responses by method, id and task and ignores duplicates', async (t) => {
  const h = await open(t);
  const a = h.client.tasks.get({ taskId });
  const first = h.last();
  const b = h.client.context.get();
  const second = h.last();
  const c = h.client.views.open({ target: 'details' });
  const reply = { requestId: first.requestId, ok: true, data: running(1) };
  h.receive('not JSON');
  h.receive(' '.repeat(32769));
  h.receive(' ' + JSON.stringify(reply));
  h.send({ ...reply, requestId: 'unrelated' });
  h.send({ ...reply, data: false });
  h.send({ ...reply, data: { ...running(1), taskId: 'other' } });
  h.send({ ...reply, method: 'tasks.get' });
  h.success(h.last(), false);
  h.success(second, context);
  h.success(first, running(2));
  h.success(first, running(3));
  assert.deepEqual(await Promise.all([a, b, c]), [running(2), context, false]);
  assert.equal(
    new Set(h.requests.map((r) => r.requestId)).size,
    h.requests.length,
  );
});

test('coalesces identical calls, rejects changes and checks a fresh receipt after settlement', async (t) => {
  const h = await open(t);
  const params = structuredClone(action);
  const first = h.client.services.call(params);
  const second = h.client.services.call({ ...action });
  params.input.count++;
  await assert.rejects(h.client.services.call(params), code('CONFLICT'));
  assert.deepEqual(h.last(), {
    method: 'services.call',
    requestId: action.requestId,
    params: { target, input: action.input },
  });
  h.success(h.last(), running(1));
  assert.deepEqual(await Promise.all([first, second]), [
    running(1),
    running(1),
  ]);
  await assert.rejects(h.client.services.call(params), code('CONFLICT'));
  const again = h.client.services.call(action);
  assert.equal(h.last().method, 'tasks.lookup');
  assert.notEqual(h.last().requestId, action.requestId);
  assert.deepEqual(h.last().params, { target, requestId: action.requestId });
  h.success(h.last(), { status: 'accepted', task: running(4) });
  assert.deepEqual(await again, running(4));
  assert.equal(
    h.requests.filter((r) => r.method === 'services.call').length,
    1,
  );
});

test('times out without replay and ignores late receipts while querying the original number', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await open(t);
  const call = h.client.services.call(action);
  const sent = h.last();
  t.mock.timers.tick(60000);
  await assert.rejects(call, code('TIMEOUT'));
  assert.equal(h.requests.length, 2);
  const lookup = h.client.tasks.lookup({ target, requestId: action.requestId });
  h.success(sent, running(4));
  h.success(h.last(), { status: 'unknown' });
  assert.deepEqual(await lookup, { status: 'unknown' });
  const retry = h.client.services.call(action);
  h.success(h.last(), { status: 'not_accepted' });
  await assert.rejects(retry, code('NOT_READY'));
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ['connect', 'services.call', 'tasks.lookup', 'tasks.lookup'],
  );
});

test('rejects unsupported files, reserved services and unexpected parameters locally', async (t) => {
  const { client, requests } = await open(t);
  await assert.rejects(
    client.files.selectRead({ target: 'pair' }),
    code('UNSUPPORTED'),
  );
  await assert.rejects(
    client.services.call({
      target: 'reader.compare',
      input: { fileGroupRef: 'pair' },
      requestId: 'r',
    }),
    code('UNSUPPORTED'),
  );
  await assert.rejects(
    client.tasks.lookup({ target: 'reader.compare', requestId: 'r' }),
    code('UNSUPPORTED'),
  );
  for (const data of [
    { ...action, userId: 2 },
    { ...action, target: 'wrong' },
    { ...action, input: { count: 10001 } },
    { ...action, input: { count: 1, auth: true } },
  ])
    await assert.rejects(client.services.call(data), code('INVALID_REQUEST'));
  await assert.rejects(
    client.tasks.readResult({ taskId, limit: 101 }),
    code('INVALID_REQUEST'),
  );
  await assert.rejects(
    client.views.open({ target: 'https://invalid' }),
    code('INVALID_REQUEST'),
  );
  assert.throws(
    () => client.tasks.subscribe({ taskId, after: -1 }, () => {}),
    code('INVALID_REQUEST'),
  );
  assert.equal(requests.length, 1);
});

test('binds cancel and page responses and exposes only SDK error messages', async (t) => {
  const h = await open(t);
  const stop = h.client.tasks.cancel({ taskId });
  h.send({ requestId: h.last().requestId, ok: true, data: running(1) });
  const cancelling = { ...running(2), state: 'cancelling' };
  h.success(h.last(), cancelling);
  assert.deepEqual(await stop, cancelling);
  const params = { taskId, cursor: 'next', limit: 1 };
  const result = h.client.tasks.readResult(params);
  params.limit = 2;
  const page = { items: [{ index: 2, square: 4 }] };
  h.send({
    requestId: h.last().requestId,
    ok: true,
    data: { ...page, nextCursor: 'next' },
  });
  h.send({
    requestId: h.last().requestId,
    ok: true,
    data: { items: [...page.items, { index: 3, square: 9 }] },
  });
  h.success(h.last(), page);
  assert.deepEqual(await result, page);
  const expired = h.client.tasks.readResult({ taskId });
  h.reject(h.last(), 'RESULT_EXPIRED');
  await assert.rejects(
    expired,
    (error) =>
      h.client.errors.is(error, 'RESULT_EXPIRED') &&
      h.client.errors.message(error) === '操作不可用',
  );
  assert.equal(h.client.errors.is({ code: 'DENIED' }, 'DENIED'), false);
  assert.notEqual(h.client.errors.message(Error('internal')), 'internal');
});

test('waits for subscribe acknowledgement, filters events and repairs gaps with one get at a time', async (t) => {
  const h = await open(t);
  const seen = [];
  const detach = h.client.tasks.subscribe({ taskId, after: 1 }, (s) =>
    seen.push(s.seq),
  );
  const sub = h.last();
  h.update(sub, running(2));
  assert.deepEqual(seen, []);
  h.success(sub);
  const event = {
    event: 'task.updated',
    subscriptionId: sub.requestId,
    data: running(2),
  };
  h.send({ ...event, data: { ...running(2), taskId: 'other' } });
  h.send({ ...event, subscriptionId: 'other' });
  h.send({ ...event, data: running(1) });
  assert.deepEqual(seen, []);
  h.update(sub, running(2));
  h.update(sub, running(2));
  h.update(sub, running(5));
  h.update(sub, running(6));
  h.update(sub, running(4));
  assert.deepEqual(seen, [2]);
  assert.equal(h.last().method, 'tasks.get');
  assert.equal(h.requests.length, 3);
  h.success(h.last(), running(5));
  await flush();
  assert.deepEqual(seen, [2, 5, 6]);
  h.update(sub, running(7));
  detach();
  detach();
  assert.deepEqual(h.last().params, { subscriptionId: sub.requestId });
  assert.equal(h.last().method, 'tasks.unsubscribe');
  h.success(h.last());
  h.update(sub, running(8));
  assert.deepEqual(seen, [2, 5, 6, 7]);
  assert.equal(h.requests.length, 4);
});

test('detach before ACK, denial and detach during refresh all discard late delivery', async (t) => {
  const h = await open(t);
  const seen = [];
  const subscribe = () =>
    h.client.tasks.subscribe({ taskId, after: 0 }, (s) => seen.push(s));
  const first = subscribe();
  const sub = h.last();
  first();
  h.success(h.last());
  h.success(sub);
  h.update(sub, running(1));
  subscribe();
  const denied = h.last();
  h.reject(denied, 'DENIED');
  await flush();
  h.update(denied, running(1));
  const third = subscribe();
  const active = h.last();
  h.success(active);
  h.update(active, running(4));
  const refresh = h.last();
  third();
  h.success(h.last());
  h.success(refresh, running(5));
  await flush();
  assert.deepEqual(seen, []);
});

test('a stale repair snapshot cannot mask a newer result or undo its expiry', async (t) => {
  const h = await open(t);
  const seen = [];
  h.client.tasks.subscribe({ taskId, after: 1 }, (snapshot) =>
    seen.push(snapshot),
  );
  const sub = h.last();
  h.success(sub);
  const done = { taskId, seq: 5, state: 'succeeded', result: 'available' };
  h.update(sub, done);
  h.success(h.last(), running(3));
  await flush();
  assert.deepEqual(seen, []);
  h.update(sub, done);
  h.success(h.last(), done);
  await flush();
  const expired = { ...done, seq: 6, result: 'expired' };
  h.update(sub, expired);
  h.update(sub, { ...done, seq: 7 });
  assert.deepEqual(seen, [done, expired]);
});

test('subscription timeout detaches once and cannot be reactivated by a late ACK', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await open(t);
  const received = [];
  const detach = h.client.tasks.subscribe({ taskId, after: 0 }, (s) =>
    received.push(s),
  );
  const sub = h.last();
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(h.last().method, 'tasks.unsubscribe');
  h.success(h.last());
  h.success(sub);
  h.update(sub, running(1));
  detach();
  assert.deepEqual(received, []);
  assert.equal(h.requests.length, 3);
});

test('a bad subscriber cannot interfere with others or resurrect a cancelled task', async (t) => {
  const h = await open(t);
  const received = [];
  const observe = (fn) => h.client.tasks.subscribe({ taskId, after: 0 }, fn);
  observe(() => {
    throw Error('callback');
  });
  const bad = h.last();
  h.success(bad);
  observe((snapshot) => {
    received.push(snapshot.state);
    snapshot.state = 'running';
  });
  const good = h.last();
  h.success(good);
  h.update(bad, running(1));
  assert.deepEqual(h.last().params, { subscriptionId: bad.requestId });
  h.success(h.last());
  h.update(good, { ...running(1), state: 'cancelling' });
  h.update(good, { ...running(2), state: 'cancelled' });
  h.update(good, { ...running(3), state: 'succeeded', result: 'available' });
  assert.deepEqual(received, ['cancelling', 'cancelled']);
});

test('disconnect closes all pending work once without cancelling accepted tasks', async (t) => {
  const h = await open(t);
  const seen = [];
  const detach = h.client.tasks.subscribe({ taskId, after: 1 }, (s) =>
    seen.push(s),
  );
  const sub = h.last();
  h.success(sub);
  const read = h.client.tasks.get({ taskId });
  const pending = h.last();
  h.client.disconnect();
  h.client.disconnect();
  detach();
  h.success(pending, running(2));
  h.update(sub, running(2));
  await assert.rejects(read, code('DISCONNECTED'));
  await assert.rejects(h.client.services.call(action), code('DISCONNECTED'));
  assert.throws(
    () => h.client.tasks.subscribe({ taskId, after: 1 }, () => {}),
    code('DISCONNECTED'),
  );
  assert.deepEqual(seen, []);
  assert.deepEqual(
    h.requests.map((r) => r.method),
    ['connect', 'tasks.subscribe', 'tasks.get', 'disconnect'],
  );
});

test('revocation seals the connection and drops further deliveries', async (t) => {
  const h = await open(t);
  const context = h.client.context.get();
  const request = h.client.tasks.get({ taskId });
  h.reject(h.last(), 'ACCESS_REVOKED');
  await assert.rejects(request, code('ACCESS_REVOKED'));
  await assert.rejects(context, code('DISCONNECTED'));
  await assert.rejects(h.client.tasks.get({ taskId }), code('DISCONNECTED'));
});

test('never surfaces transport exceptions or resends on a broken link', async (t) => {
  const h = await open(t);
  h.view.send = () => {
    throw Error('internal');
  };
  await assert.rejects(
    h.client.services.call(action),
    (error) =>
      h.client.errors.is(error, 'DISCONNECTED') &&
      !error.message.includes('internal'),
  );
  await assert.rejects(h.client.context.get(), code('DISCONNECTED'));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthClient, SessionError } from '@best/auth-client';
import { ErrorCode } from '@best/contracts';

const origin = 'https://workspace.test';
const login = '/api/auth/login';
const refresh = '/api/auth/refresh';
const list = '/api/agent/mcp/v2/approvals';
const chat = '/api/agent/conversations/' + crypto.randomUUID() + '/plugin-messages';
const read = '/api/agent/plugins/v2/' + crypto.randomUUID() + '/read/';
const post = { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } };
const aborted = { name: 'AbortError' };
const input = { username: 'alice', password: 'synthetic' };

function reply(data, code = 0, status = 200) {
  return Response.json({ data, code, message: 'test', requestId: 'test' }, { status });
}

async function setup(t, app = 'web') {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const sid = crypto.randomUUID();
  const identity = (id = 1, ttl = 900) => {
    const payload = { sid, sub: String(id), exp: now / 1000 + ttl };
    return {
      user: { id, username: 'alice' },
      tokenType: 'Bearer',
      expiresIn: 900,
      accessToken: 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.test',
    };
  };
  const first = identity();
  let marker = null;
  globalThis.window = Object.assign(new EventTarget(), {
    location: new URL(origin + '/private?q=secret'),
    isSecureContext: true,
    localStorage: {
      getItem: () => marker,
      setItem: (_, value) => {
        marker = value;
      },
    },
    navigator: { locks: { request: (_, run) => run() } },
  });
  window.top = window;
  const calls = [];
  const handlers = new Map([[login, () => reply(first)]]);
  t.mock.method(globalThis, 'fetch', (source, init) => {
    const request = new Request(source, init);
    const path = new URL(request.url).pathname;
    calls.push({ path, request, init });
    return handlers.get(path)?.() ?? reply(null);
  });
  const auth = createAuthClient({ app, onSessionChange() {} });
  t.after(() => {
    auth.dispose();
    delete globalThis.window;
  });
  await auth.login(input);
  now += 850000;
  return {
    auth,
    first,
    handlers,
    calls,
    identity,
    paths: () => calls.map((c) => c.path),
    advance: (ms) => {
      now += ms;
    },
  };
}

test('all six plugin operations own the first untouched 401 in the final minute', async (t) => {
  const { auth, first, handlers, calls, paths } = await setup(t);
  const routes = [list, list + '/decision', chat, read + 'options', read + 'bind', read + 'unbind'];
  for (const path of routes) {
    const response = reply(null, ErrorCode.TOKEN_EXPIRED, 401);
    handlers.set(path, () => response);
    const source = new Request(origin + path, path === list ? undefined : post);
    const result = await auth.fetch(source);
    assert.equal(result, response);
    assert.equal(result.bodyUsed, false);
    const { request, init } = calls.at(-1);
    assert.equal(request.headers.get('authorization'), 'Bearer ' + first.accessToken);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrer, '');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(await request.text(), path === list ? '' : post.body);
  }
  assert.deepEqual(paths(), [login, ...routes]);
});

test('invalid shapes and internal host routes never enter the ordinary refresh branch', async (t) => {
  const { auth, paths } = await setup(t);
  for (const path of [
    list + '?',
    list + '#',
    list + '?page=2',
    list + '/',
    list.toUpperCase(),
    list.replace('/mcp/', '/%6dcp/'),
    chat.replace(/conversations\/[^/]+/, 'conversations/bad'),
    read.replace(/v2\/[^/]+/, 'v2/bad') + 'bind',
    'https://other.test' + list,
    '/api/auth/plugin-app/channel',
    '/api/auth/plugin-app/control',
    read + 'app/input',
    read + 'app/prepare',
    read + 'app/decide',
  ]) {
    await assert.rejects(auth.fetch(path, path.includes('approvals') ? {} : post), SessionError);
  }
  for (const key of ['x-best-app-request', 'X-Best-App-Step']) {
    await assert.rejects(
      auth.fetch('/api/agent/plugins/id/resources', {
        ...post,
        headers: { [key]: crypto.randomUUID() },
        auth: false,
      }),
      SessionError,
    );
  }
  await assert.rejects(auth.fetch(list, post), SessionError);
  await assert.rejects(auth.fetch(chat), SessionError);
  await assert.rejects(auth.fetch(chat, { ...post, auth: false }), SessionError);
  await assert.rejects(auth.fetch(chat, { ...post, headers: {} }), SessionError);
  window.top = {};
  await assert.rejects(auth.fetch(list), aborted);
  assert.deepEqual(paths(), [login]);
});

test('ordinary rotation succeeds while old plugin work ends even with the same sid and snapshot', async (t) => {
  const { auth, first, handlers, paths, calls, identity } = await setup(t);
  const rotation = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const snapshot = auth.getSnapshot();
  const second = identity();
  handlers.set(refresh, () => rotation.promise);
  handlers.set(chat, () => pending.promise);
  const ordinary = auth.fetch('/api/models', { replay: false });
  const old = auth.fetch(chat, { ...post, replay: false });
  const submitted = calls.at(-1);
  assert.equal(submitted.request.headers.get('authorization'), 'Bearer ' + first.accessToken);
  await auth.fetch(list);
  assert.deepEqual(paths(), [login, refresh, chat, list]);
  rotation.resolve(reply(second));
  await ordinary;
  assert.equal(snapshot, auth.getSnapshot());
  assert.ok(submitted.init.signal.aborted);
  const late = reply(null);
  pending.resolve(late);
  await assert.rejects(old, aborted);
  assert.ok(late.bodyUsed);
  await auth.fetch(list);
  assert.equal(calls.at(-1).request.headers.get('authorization'), 'Bearer ' + second.accessToken);
  assert.deepEqual(paths(), [login, refresh, chat, list, '/api/models', list]);
});

test('caller cancellation, successful stream completion and another live request are isolated', async (t) => {
  const { auth, handlers, calls, paths } = await setup(t);
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  handlers.set(list, () => pending.promise);
  const old = auth.fetch(list, { signal: controller.signal });
  const submitted = calls.at(-1);
  await (await auth.fetch(chat, post)).text();
  assert.equal(submitted.init.signal.aborted, false);
  controller.abort();
  assert.equal(submitted.init.signal.aborted, true);
  pending.resolve(reply(null));
  await assert.rejects(old, aborted);
  await assert.rejects(auth.fetch(chat, { ...post, signal: controller.signal }), aborted);
  assert.deepEqual(paths(), [login, list, chat]);
});

test('no delayed tab marker can trigger login recovery through plugin requests', async (t) => {
  const { auth, handlers, paths } = await setup(t);
  const pending = Promise.withResolvers();
  handlers.set(list, () => pending.promise);
  const old = auth.fetch(list);
  window.localStorage.setItem('best:session:web', 'login:other');
  pending.resolve(reply(null));
  await assert.rejects(old, aborted);
  await assert.rejects(auth.fetch(list), aborted);
  assert.equal(auth.getSnapshot().status, 'loading');
  assert.deepEqual(paths(), [login, list]);
});

test('expiry, account changes and logout cannot deliver late responses or refresh', async (t) => {
  const { auth, handlers, calls, paths, advance, identity } = await setup(t);
  const pending = Promise.withResolvers();
  handlers.set(list, () => pending.promise);
  const old = auth.fetch(list);
  advance(50000);
  pending.resolve(reply(null));
  await assert.rejects(old, aborted);
  await assert.rejects(auth.fetch(list), aborted);
  handlers.set(login, () => reply(identity(2, 10)));
  await auth.login(input);
  await auth.fetch(chat, post);
  const submitted = calls.at(-1);
  advance(10000);
  await assert.rejects(auth.fetch(list), aborted);
  await auth.logout();
  assert.ok(submitted.init.signal.aborted);
  await assert.rejects(auth.fetch(list), aborted);
  assert.deepEqual(paths(), [login, list, login, chat, '/api/auth/logout']);
});

test('admin identities never send a plugin operation', async (t) => {
  const { auth, paths } = await setup(t, 'admin');
  await assert.rejects(auth.fetch(list), aborted);
  assert.deepEqual(paths(), [login]);
});

test('an init signal cannot revive a cancelled Request or substitute a new login', async (t) => {
  const { auth, paths, handlers, identity } = await setup(t);
  const original = new Request(origin + list, { signal: AbortSignal.abort() });
  await assert.rejects(auth.fetch(original, { signal: new AbortController().signal }), aborted);
  handlers.set(login, () => reply({ ...identity(), accessToken: 'invalid' }));
  await auth.login(input);
  await assert.rejects(auth.fetch(list), aborted);
  handlers.set(login, () => reply({ ...identity(), user: { id: 2, username: 'different' } }));
  await auth.login(input);
  await assert.rejects(auth.fetch(list), aborted);
  assert.deepEqual(paths(), [login, login, login]);
});

test('SSR cannot proxy private paths or either internal header', async (t) => {
  const auth = createAuthClient({ app: 'web', onSessionChange() {} });
  const spy = t.mock.method(globalThis, 'fetch', () => reply(null));
  await assert.rejects(auth.fetch(origin + '/api/auth/plugin-app/channel', post), SessionError);
  await assert.rejects(auth.fetch(origin + list), SessionError);
  await assert.rejects(
    auth.fetch(origin + '/api/example', { headers: { 'X-Best-App-Step': crypto.randomUUID() } }),
    SessionError,
  );
  assert.equal(spy.mock.callCount(), 0);
  auth.dispose();
});

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ErrorCode } from '@best/contracts';
import { createAuthClient, SessionError } from '@best/auth-client';

const { TOKEN_INVALID, TOKEN_EXPIRED, UNAUTHORIZED, INVALID_CREDENTIALS } = ErrorCode;
const input = { username: '  ALICE ', password: '  example  ' };
const origin = 'https://web.localhost';
const originalFetch = globalThis.fetch;
const clients = [];
let storage;
let queues;
let paths;

function reply(data, code = 0, status = 200) {
  return Response.json({ code, data, message: 'mock', requestId: 'test' }, { status });
}

function session(id = 1, accessToken = 'first') {
  return reply({
    accessToken,
    tokenType: 'Bearer',
    expiresIn: 900,
    user: { id, username: id === 1 ? 'alice' : 'bob' },
  });
}

function unauthorized(code = TOKEN_EXPIRED) {
  return reply(null, code, 401);
}

function respond(handler) {
  globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    paths.push(path);
    return handler(path, request);
  };
}

function client(app = 'web', onSessionChange = () => {}) {
  const instance = createAuthClient({ app, onSessionChange });
  clients.push(instance);
  return instance;
}

beforeEach(() => {
  storage = new Map();
  queues = new Map();
  paths = [];
  globalThis.window = Object.assign(new EventTarget(), {
    location: new URL(origin),
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    navigator: {
      locks: {
        request(key, run) {
          const pending = (queues.get(key) ?? Promise.resolve()).then(run);
          queues.set(
            key,
            pending.catch(() => {}),
          );
          return pending;
        },
      },
    },
  });
  respond(() => session());
});

afterEach(() => {
  clients.splice(0).forEach((instance) => instance.dispose());
  globalThis.fetch = originalFetch;
  delete globalThis.window;
});

test('a host without a saved session starts locally and can sign in explicitly', async () => {
  const auth = createAuthClient({ app: 'web', startAnonymous: true, onSessionChange() {} });
  clients.push(auth);
  assert.deepEqual(auth.getSnapshot(), { status: 'anonymous', user: null });
  assert.deepEqual(paths, []);
  assert.equal(client().getSnapshot().status, 'loading');
  await auth.login(input);
  assert.deepEqual(paths, ['/api/auth/login']);
  assert.equal(auth.getSnapshot().status, 'authenticated');
});

test('SSR construction and restore have no browser side effects', async () => {
  delete globalThis.window;
  const auth = client();
  const initial = auth.getSnapshot();
  await auth.restore();
  assert.equal(initial, auth.getSnapshot());
  assert.equal(initial.status, 'loading');
  assert.deepEqual(paths, []);
});

test('login and rotations set new deadlines, with no polling or refresh outside the final 60s', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  let changes = 0;
  const auth = client('web', () => changes++);
  await auth.login(input);
  const snapshot = auth.getSnapshot();
  let rotations = 0;
  const requests = [];
  respond((path, request) => {
    if (path.endsWith('/refresh')) return session(1, 'renewed-' + ++rotations);
    requests.push([request.headers.get('authorization'), request.cache]);
    return reply({ ok: true });
  });

  t.mock.timers.tick(839_000);
  await auth.fetch('/api/orders');
  assert.equal(rotations, 0);
  t.mock.timers.tick(1_000);
  assert.equal(rotations, 0);
  await Promise.all([auth.fetch('/api/orders'), auth.fetch('/api/orders')]);
  assert.equal(rotations, 1);
  t.mock.timers.tick(839_000);
  await auth.fetch('/api/orders');
  assert.equal(rotations, 1);
  t.mock.timers.tick(3_600_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rotations, 1);
  await auth.fetch('/api/orders');
  assert.equal(rotations, 2);
  assert.deepEqual(requests, [
    ['Bearer first', 'no-store'],
    ['Bearer renewed-1', 'no-store'],
    ['Bearer renewed-1', 'no-store'],
    ['Bearer renewed-1', 'no-store'],
    ['Bearer renewed-2', 'no-store'],
  ]);
  assert.equal(changes, 0);
  assert.equal(snapshot, auth.getSnapshot());
});

test('expired credentials stay idle for public, external, static and auth requests', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(901_000);
  const headers = [];
  respond((_, request) => {
    headers.push(request.headers.get('authorization'));
    return unauthorized();
  });
  await auth.fetch(origin + '/api/public', { auth: false });
  await auth.fetch('https://other.test/api');
  await auth.fetch('/logo.svg');
  for (const endpoint of ['login', 'logout', 'refresh']) {
    await auth.fetch('/api/auth/' + endpoint, { method: 'POST' });
  }
  assert.deepEqual(headers, Array(6).fill(null));
  assert.equal(auth.getSnapshot().status, 'authenticated');
});

test('replay:false hands off the original 401 without cloning, parsing or retrying GET or POST', async (t) => {
  const auth = client();
  await auth.restore();
  const clone = t.mock.method(Request.prototype, 'clone');
  for (const init of [{}, { method: 'POST', body: 'prompt' }]) {
    const original = unauthorized();
    const responseClone = t.mock.method(original, 'clone');
    respond(() => original);
    const response = await auth.fetch('/api/generate', { ...init, replay: false });
    assert.equal(response, original);
    assert.equal(responseClone.mock.callCount(), 0);
    assert.equal(response.bodyUsed, false);
    assert.equal((await response.json()).code, TOKEN_EXPIRED);
  }
  assert.equal(clone.mock.callCount(), 0);
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/generate', '/api/generate']);
});

test('replay:false renews before sending a stream and leaves an open response to its caller', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(840_000);
  const stream = new TransformStream();
  const original = new Response(stream.readable, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
  const clone = t.mock.method(Request.prototype, 'clone');
  const responseClone = t.mock.method(original, 'clone');
  respond(async (path, request) => {
    if (path.endsWith('/refresh')) return session(1, 'renewed');
    assert.equal(request.headers.get('authorization'), 'Bearer renewed');
    assert.equal(await request.text(), 'prompt');
    return original;
  });
  const response = await auth.fetch('/api/generate', {
    method: 'POST',
    body: new Blob(['prompt']).stream(),
    duplex: 'half',
    replay: false,
  });
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/auth/refresh', '/api/generate']);
  assert.equal(clone.mock.callCount(), 0);
  assert.equal(responseClone.mock.callCount(), 0);
  assert.equal(response, original);
  assert.equal(response.bodyUsed, false);
  assert.equal(response.body.locked, false);
  await response.body.cancel();
});

test('replay:false keeps cancellation and identity checks and never forwards private options', async () => {
  const auth = client();
  await auth.restore();
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const sent = [];
  globalThis.fetch = async (url, init) => {
    assert.ok(!('replay' in (init ?? {})) && !('auth' in (init ?? {})));
    const request = new Request(url, init);
    sent.push(request.headers.has('authorization'));
    return request.url.endsWith('/private') ? pending.promise : reply(null);
  };
  await auth.fetch('https://other.test/api/external', { replay: false });
  await auth.fetch(origin + '/api/public', { auth: false, replay: false });
  const cancelled = auth.fetch('/api/cancelled', { signal: controller.signal, replay: false });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  const stale = auth.fetch('/api/private', { replay: false });
  await auth.logout();
  pending.resolve(unauthorized());
  await assert.rejects(stale, { name: 'AbortError' });
  assert.deepEqual(sent, [false, false, true, true, false]);
});

test('one aborted waiter leaves the shared proactive rotation and other callers running', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(840_000);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  respond((path) => {
    if (!path.endsWith('/refresh')) return reply('done');
    started.resolve();
    return pending.promise;
  });
  const controller = new AbortController();
  const aborted = auth.fetch('/api/cancelled', { signal: controller.signal });
  const kept = auth.fetch('/api/kept');
  await started.promise;
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  pending.resolve(session());
  assert.equal((await (await kept).json()).data, 'done');
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/auth/refresh', '/api/kept']);
});

test('proactive renewal failure never sends an old token or logs out on a transient failure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(840_000);
  for (const handler of [
    () => {
      throw new TypeError('offline');
    },
    () => {
      throw new DOMException('timeout', 'TimeoutError');
    },
    () => reply(null, TOKEN_INVALID, 503),
  ]) {
    respond(handler);
    await assert.rejects(auth.fetch('/api/orders'), SessionError);
    assert.equal(auth.getSnapshot().status, 'authenticated');
  }
  respond(() => unauthorized(TOKEN_INVALID));
  await assert.rejects(auth.fetch('/api/orders'), { name: 'AbortError' });
  assert.equal(auth.getSnapshot().status, 'anonymous');
  assert.deepEqual(paths, Array(5).fill('/api/auth/refresh'));
});

test('proactive renewal under another account cancels the original write before sending', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(840_000);
  respond(() => session(2));
  await assert.rejects(auth.fetch('/api/orders', { method: 'POST', body: 'old' }), {
    name: 'AbortError',
  });
  assert.equal(auth.getSnapshot().user.id, 2);
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/auth/refresh']);
});

test('dispose discards a delayed restore and removes tab listeners', async () => {
  const auth = client();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let notifications = 0;
  auth.subscribe(() => notifications++);
  respond(() => {
    started.resolve();
    return pending.promise;
  });
  const restoring = auth.restore();
  await started.promise;
  auth.dispose();
  pending.resolve(session());
  await restoring;
  storage.set('best:session:web', 'login:later');
  window.dispatchEvent(new Event('storage'));
  await auth.restore();
  await assert.rejects(auth.fetch('/api/orders'), { name: 'AbortError' });
  assert.equal(auth.getSnapshot().user, null);
  assert.equal(notifications, 0);
  assert.deepEqual(paths, ['/api/auth/refresh']);
});

test('a delayed cross-tab logout notification prevents a queued rotation and replay', async () => {
  const auth = client();
  await auth.restore();
  const queue = Promise.withResolvers();
  queues.set('best:session:web', queue.promise);
  respond(() => unauthorized());
  const request = auth.fetch('/api/orders');
  await new Promise((resolve) => setImmediate(resolve));
  storage.set('best:session:web', 'logout:later');
  queue.resolve();
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(auth.getSnapshot().status, 'anonymous');
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/orders']);
});

test('responses remain readable after inspecting a 401 or replaying an expired request', async () => {
  const auth = client();
  await auth.restore();
  let attempts = 0;
  respond((path) => {
    if (path.endsWith('/refresh')) return session();
    return ++attempts === 1 ? unauthorized() : reply({ ok: true });
  });
  const replay = await auth.fetch('/api/orders');
  assert.equal(replay.bodyUsed, false);
  assert.deepEqual((await replay.json()).data, { ok: true });
  respond(() => unauthorized(TOKEN_INVALID));
  const failure = await auth.fetch('/api/orders');
  assert.equal(failure.bodyUsed, false);
  assert.equal((await failure.json()).code, TOKEN_INVALID);
});

test('after a successful rotation a rejected replay signs out without another renewal', async () => {
  const auth = client();
  await auth.restore();
  let attempts = 0;
  respond((path) => {
    if (path.endsWith('/refresh')) return session();
    return unauthorized(++attempts === 1 ? TOKEN_EXPIRED : TOKEN_INVALID);
  });
  const response = await auth.fetch('/api/orders');
  assert.equal((await response.json()).code, TOKEN_INVALID);
  assert.equal(auth.getSnapshot().status, 'anonymous');
  assert.equal(attempts, 2);
  assert.equal(paths.length, 4);
});

test('a caller already cancelled at the deadline starts neither renewal nor business request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const auth = client();
  await auth.restore();
  t.mock.timers.tick(840_000);
  await assert.rejects(auth.fetch('/api/orders', { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.deepEqual(paths, ['/api/auth/refresh']);
});

test('logout defeats a delayed restore, and a new page without a cookie stays anonymous', async () => {
  const auth = client();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const states = [];
  auth.subscribe(() => states.push(auth.getSnapshot().status));
  let loggedOut = false;
  respond((path) => {
    if (path === '/api/auth/logout') {
      loggedOut = true;
      return reply(null);
    }
    if (loggedOut) return unauthorized(UNAUTHORIZED);
    started.resolve();
    return late.promise;
  });
  const restore = auth.restore();
  await started.promise;
  const logout = auth.logout();
  late.resolve(session());
  await Promise.all([restore, logout]);
  assert.deepEqual(states, ['anonymous']);
  const reload = client();
  await reload.restore();
  assert.equal(reload.getSnapshot().status, 'anonymous');
  assert.deepEqual(paths, ['/api/auth/refresh', '/api/auth/logout', '/api/auth/refresh']);
});

test('a fresh login for the same account aborts pending work and clears session data', async () => {
  let changes = 0;
  const auth = client('web', () => changes++);
  await auth.login(input);
  const previous = auth.getSnapshot();
  let pending;
  respond((path, request) => {
    if (path.endsWith('/login')) return session(1, 'replacement');
    pending = request.signal;
    return reply(null);
  });
  await auth.fetch('/api/agent/mcp/approvals', { replay: false });
  assert.equal(pending.aborted, false);
  await auth.login(input);
  assert.equal(pending.aborted, true);
  assert.equal(changes, 1);
  assert.notEqual(previous, auth.getSnapshot());
  assert.deepEqual(auth.getSnapshot(), previous);
});

test('login applies contracts, preserves password whitespace and exposes only the user', async () => {
  const auth = client();
  let calls = 0;
  const unsubscribe = auth.subscribe(() => calls++);
  await assert.rejects(auth.login({ ...input, username: '  ' }));
  await assert.rejects(auth.login({ ...input, password: '' }));
  assert.deepEqual(paths, []);
  let sent;
  respond(async (_, request) => {
    sent = request;
    return session();
  });
  await auth.login(input);
  assert.equal(sent.url, origin + '/api/auth/login');
  assert.equal(sent.credentials, 'same-origin');
  assert.equal(sent.redirect, 'error');
  assert.equal(sent.headers.has('authorization'), false);
  assert.deepEqual(await sent.json(), { ...input, username: 'alice' });
  assert.deepEqual(auth.getSnapshot(), {
    status: 'authenticated',
    user: { id: 1, username: 'alice' },
  });
  assert.equal(calls, 1);
  unsubscribe();
  assert.equal(storage.size, 1);
  assert.match(storage.get('best:session:web'), /^login:[a-f0-9-]{36}$/);
  respond(() => unauthorized(INVALID_CREDENTIALS));
  await assert.rejects(auth.login(input), /账号或密码错误/);
  respond(() => reply({ accessToken: 'hidden' }));
  await assert.rejects(auth.login(input), /^Error: 登录失败/);
  respond(() => reply(null, 90001, 503));
  await assert.rejects(auth.logout(), /退出失败/);
  assert.equal(calls, 1);
  assert.equal(auth.getSnapshot().status, 'authenticated');
  assert.equal(paths.length, 4);
});

test('malformed, offline, timeout and 5xx restores are recoverable; only explicit failures sign out', async () => {
  const auth = client();
  for (const handler of [
    () => {
      throw new TypeError('offline');
    },
    () => {
      throw new DOMException('timeout', 'TimeoutError');
    },
    () => reply(null, TOKEN_INVALID, 503),
    () => reply(null, TOKEN_INVALID, 403),
    () => unauthorized(INVALID_CREDENTIALS),
    () => Response.json({ code: TOKEN_EXPIRED }, { status: 401 }),
    () => new Response('bad gateway'),
    () => reply({ tokenType: 'Bearer', expiresIn: 10 }),
  ]) {
    respond(handler);
    await auth.restore();
    assert.equal(auth.getSnapshot().status, 'error');
  }
  for (const code of [UNAUTHORIZED, TOKEN_INVALID, TOKEN_EXPIRED]) {
    respond(() => unauthorized(code));
    await auth.restore();
    assert.equal(auth.getSnapshot().status, 'anonymous');
  }
  respond(() => session());
  await Promise.all([auth.restore(), auth.restore()]);
  await auth.restore();
  assert.equal(auth.getSnapshot().status, 'authenticated');
  assert.equal(paths.length, 12);
});

test('tabs serialize single-use rotations, synchronize account changes and isolate applications', async () => {
  let active = 0;
  let peak = 0;
  let changes = 0;
  let id = 1;
  const first = client();
  const second = client('web', () => changes++);
  const admin = client('admin');
  await admin.restore();
  respond(async (path) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return path.endsWith('/logout') ? reply(null) : session(id);
  });
  await Promise.all([first.restore(), second.restore(), second.restore()]);
  assert.equal(peak, 1);
  assert.equal(paths.length, 3);
  id = 2;
  await first.login(input);
  await second.restore();
  assert.equal(second.getSnapshot().user.id, 2);
  assert.equal(changes, 1);
  assert.equal(admin.getSnapshot().user.id, 1);
  await first.logout();
  assert.equal(second.getSnapshot().status, 'anonymous');
  assert.equal(admin.getSnapshot().status, 'authenticated');
  assert.equal(changes, 2);
  assert.equal(peak, 1);
});

test('a rejected rotation never logs out the tab with a valid session', async () => {
  const winner = client();
  await winner.restore();
  respond(() => unauthorized(TOKEN_INVALID));
  const loser = client();
  await loser.restore();
  assert.equal(loser.getSnapshot().status, 'anonymous');
  assert.equal(winner.getSnapshot().status, 'authenticated');
  assert.equal(storage.size, 0);
});

test('local logout still clears credentials and cache when writing the marker fails', async () => {
  let changes = 0;
  const auth = client('web', () => changes++);
  await auth.restore();
  window.localStorage.setItem = () => {
    throw new DOMException('storage full', 'QuotaExceededError');
  };
  respond(() => reply(null));
  await assert.rejects(auth.logout(), /未能同步/);
  assert.equal(auth.getSnapshot().status, 'anonymous');
  assert.equal(changes, 1);
});

test('concurrent and late 401s share one renewal and replay once with the original body', async () => {
  let changes = 0;
  const auth = client('web', () => changes++);
  await auth.restore();
  const late = Promise.withResolvers();
  const sent = [];
  respond(async (path, request) => {
    if (path === '/api/auth/refresh') return session(1, 'second');
    sent.push([request.headers.get('authorization'), await request.text()]);
    if (sent.length === 1) await late.promise;
    return unauthorized();
  });
  const send = () => auth.fetch('/api/orders', { method: 'POST', body: 'example' });
  const pending = send();
  const responses = await Promise.all([send(), send()]);
  late.resolve();
  responses.push(await pending);
  assert.ok(responses.every((response) => response.status === 401));
  assert.equal(sent.length, 6);
  assert.deepEqual(sent.slice(0, 3), Array(3).fill(['Bearer first', 'example']));
  assert.deepEqual(sent.slice(3), Array(3).fill(['Bearer second', 'example']));
  assert.equal(changes, 0);
  assert.equal(paths.filter((path) => path.endsWith('/refresh')).length, 2);
});

test('credentials stay on same-origin API requests, excluding auth endpoints and redirects', async () => {
  const auth = client();
  await auth.restore();
  const headers = [];
  respond((_, request) => {
    headers.push([request.headers.get('authorization'), request.redirect]);
    return unauthorized();
  });
  for (const path of [
    '//other.test/api',
    'https://web.localhost:444/api',
    'http://web.localhost/api',
    '/apiary',
    '/assets/logo',
    '/api/../public',
    '/api/auth/login?x=1',
    '/api/auth/logout/',
    '/api/Auth/refresh',
    '/api/%61uth/login',
    '/api/%2fsecret',
  ]) {
    await auth.fetch(path);
  }
  assert.deepEqual(headers, Array(11).fill([null, 'follow']));
  respond((_, request) => {
    headers.push([request.headers.get('authorization'), request.redirect]);
    return new Response('ok');
  });
  await auth.fetch(new Request(origin + '/api?query'));
  assert.deepEqual(headers.at(-1), ['Bearer first', 'error']);
});

test('only a matching HTTP 401 and contract error code trigger renewal', async () => {
  const auth = client();
  await auth.restore();
  for (const handler of [
    () => reply(null, TOKEN_EXPIRED, 403),
    () => reply(null, TOKEN_EXPIRED, 500),
    () => unauthorized(INVALID_CREDENTIALS),
    () => Response.json({ code: TOKEN_EXPIRED }, { status: 401 }),
  ]) {
    respond(handler);
    await auth.fetch('/api/example');
  }
  respond(() => unauthorized(TOKEN_INVALID));
  assert.equal((await auth.fetch('/api/example')).status, 401);
  assert.equal(paths.length, 6);
  assert.equal(auth.getSnapshot().status, 'anonymous');
});

test('network failure on renewal keeps the user, and a stream is never replayed', async () => {
  const auth = client();
  await auth.restore();
  respond((path) =>
    path.endsWith('/refresh') ? new Response(null, { status: 503 }) : unauthorized(),
  );
  await assert.rejects(auth.fetch('/api/example'), /续期/);
  assert.equal(auth.getSnapshot().status, 'authenticated');
  respond((path) => (path.endsWith('/refresh') ? session() : unauthorized()));
  const response = await auth.fetch('/api/upload', {
    method: 'POST',
    body: new Blob(['test']).stream(),
    duplex: 'half',
  });
  assert.equal(response.status, 401);
  assert.equal(paths.filter((path) => path === '/api/upload').length, 1);
});

test('a refresh returning a different user never replays the original request', async () => {
  let changes = 0;
  const auth = client('web', () => changes++);
  await auth.restore();
  respond((path) => (path.endsWith('/refresh') ? session(2) : unauthorized()));
  await assert.rejects(auth.fetch('/api/orders', { method: 'POST', body: 'old' }), {
    name: 'AbortError',
  });
  assert.equal(auth.getSnapshot().user.id, 2);
  assert.equal(changes, 1);
  assert.equal(paths.length, 3);
});

for (const action of ['logout', 'login']) {
  test(action + ' invalidates outstanding results and beats a delayed refresh', async () => {
    const auth = client();
    await auth.restore();
    const started = Promise.withResolvers();
    const late = Promise.withResolvers();
    const result = Promise.withResolvers();
    respond((path) => {
      if (path === '/api/old') return result.promise;
      if (path === '/api/auth/refresh') {
        started.resolve();
        return late.promise;
      }
      if (path === '/api/auth/logout') return reply(null);
      if (path === '/api/auth/login') return session(2);
      return unauthorized();
    });
    const old = auth.fetch('/api/old');
    const expired = auth.fetch('/api/orders');
    await started.promise;
    const change = auth[action](input);
    late.resolve(session());
    await assert.rejects(expired, { name: 'AbortError' });
    await change;
    result.resolve(new Response('old result'));
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(auth.getSnapshot().user?.id, action === 'login' ? 2 : undefined);
    assert.equal(paths.length, 5);
  });
}

function token(sid, sub = '1', exp = Math.floor(Date.now() / 1000) + 900) {
  const payload = Buffer.from(JSON.stringify({ sid, sub, exp })).toString('base64url');
  return 'header.' + payload + '.synthetic';
}

test('local scope requires a live Web response with matching subject, session and expiry', async () => {
  const auth = client();
  assert.equal(await auth.getSessionScope(), null);
  for (const jwt of [
    'legacy',
    token('wrong'),
    token(crypto.randomUUID(), '2'),
    token(crypto.randomUUID(), '1', 1),
  ]) {
    respond(() => session(1, jwt));
    await auth.login(input);
    assert.equal(await auth.getSessionScope(), null);
  }
  const admin = client('admin');
  respond(() => session(1, token(crypto.randomUUID())));
  await admin.login(input);
  assert.equal(await admin.getSessionScope(), null);
});

test('verified renewal preserves local scope, replacement and logout invalidate it', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let sid = crypto.randomUUID();
  const auth = client();
  respond((path) =>
    path.endsWith('/logout')
      ? reply(null)
      : path.startsWith('/api/auth/')
        ? session(1, token(sid))
        : reply(null),
  );
  await auth.restore();
  const first = await auth.getSessionScope();
  assert.equal(first.key.extractable, false);
  assert.deepEqual(first.key.usages, ['deriveKey']);
  assert.deepEqual(Object.keys(auth.getSnapshot()).sort(), ['status', 'user']);
  assert.ok(!JSON.stringify(first).includes(sid));
  assert.match(first.loginScope, /^[a-f0-9]{64}$/);
  t.mock.timers.tick(845000);
  await auth.fetch('/api/orders');
  t.mock.timers.tick(60000);
  assert.equal(await auth.getSessionScope(), first);
  assert.ok(first.current());
  sid = crypto.randomUUID();
  await auth.login(input);
  const second = await auth.getSessionScope();
  assert.equal(first.current(), false);
  assert.ok(first.ended() && first.signal.aborted);
  assert.notEqual(second.loginScope, first.loginScope);
  await auth.logout();
  assert.ok(second.signal.aborted && second.ended());
  assert.equal(await auth.getSessionScope(), null);
});

test('local scope detects same-user session replacement on refresh, expiry and delayed tab markers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const auth = client();
  respond((path) =>
    path.startsWith('/api/auth/') ? session(1, token(crypto.randomUUID())) : reply(null),
  );
  await auth.restore();
  const first = await auth.getSessionScope();
  t.mock.timers.tick(850000);
  await assert.rejects(auth.fetch('/api/orders'), { name: 'AbortError' });
  const next = await auth.getSessionScope();
  assert.ok(first.ended());
  assert.notEqual(next.loginScope, first.loginScope);
  t.mock.timers.tick(900001);
  assert.equal(next.current(), false);
  assert.ok(next.signal.aborted && !next.ended());
  await auth.login(input);
  const last = await auth.getSessionScope();
  storage.set('best:session:web', 'logout:changed');
  assert.equal(last.current(), false);
  assert.ok(last.signal.aborted && last.ended());
  assert.equal(await auth.getSessionScope(), null);
});

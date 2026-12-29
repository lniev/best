import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createAuthClient, SessionError } from '@best/auth-client';
import { ErrorCode } from '@best/contracts';

const input = { username: 'alice', password: 'synthetic' };
const target = {
  userId: 1,
  installationId: crypto.randomUUID(),
  version: 3,
  revisionId: crypto.randomUUID(),
};
const path = '/api/agent/plugins/' + target.installationId + '/task-lease';
const refresh = '/api/auth/refresh';
const login = '/api/auth/login';
const aborted = { name: 'AbortError' };

function reply(res, data, status = 200, code = 0) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ code, data, message: 'test', requestId: 'loopback' }));
}

function identity(id = 1, sid = crypto.randomUUID(), ttl = 900) {
  const claims = { sub: String(id), sid, exp: Math.floor(Date.now() / 1000) + ttl };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return {
    accessToken: 'header.' + payload + '.synthetic',
    user: { id, username: id === 1 ? 'alice' : 'bob' },
    expiresIn: 900,
    tokenType: 'Bearer',
  };
}

// Real fetch and HTTP. Only the browser session facilities, clock and server are synthetic.
async function setup(t, ttl) {
  let now = Math.floor(Date.now() / 1000) * 1000;
  t.mock.method(Date, 'now', () => now);
  const sid = crypto.randomUUID();
  const initial = identity(1, sid, ttl);
  const requests = [];
  const handlers = new Map();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, method: req.method, headers: req.headers, body });
    const handle = handlers.get(req.url);
    if (handle) return handle(res);
    if (req.url === login) return reply(res, initial);
    if (req.url === path) return reply(res, { ...target, leaseMs: 15000 });
    return reply(res, null);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let marker = null;
  globalThis.window = Object.assign(new EventTarget(), {
    location: new URL(origin),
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
  const auth = createAuthClient({ app: 'web', onSessionChange() {} });
  t.after(async () => {
    auth.dispose();
    delete globalThis.window;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  await auth.login(input);
  const scope = await auth.getSessionScope();
  assert.ok(scope);
  return {
    auth,
    scope,
    initial,
    sid,
    requests,
    handlers,
    advance: (ms) => {
      now += ms;
    },
    paths: () => requests.map((r) => r.url),
    renew: (signal = new AbortController().signal) => scope.fetchPluginTaskLease(target, signal),
    pending: (url) => {
      const gate = Promise.withResolvers();
      handlers.set(url, gate.resolve);
      return gate.promise;
    },
  };
}

test('the host sends only the original bearer and projected JSON inside the final minute', async (t) => {
  const { auth, scope, requests, paths, initial, advance } = await setup(t);
  advance(850_000);
  const deadline = scope.taskLeaseExpiresAt();
  assert.equal(deadline, Date.now() + 50_000);
  const send = globalThis.fetch;
  const spy = t.mock.method(globalThis, 'fetch', (source, init) => send(source, init));
  const response = await scope.fetchPluginTaskLease(
    {
      ...target,
      viewId: 'private',
      packageDigest: 'private',
      taskId: 'private',
      toJSON: () => 'private',
    },
    new AbortController().signal,
  );
  assert.deepEqual((await response.json()).data, { ...target, leaseMs: 15000 });
  assert.equal(scope.taskLeaseExpiresAt(), deadline);
  assert.deepEqual(paths(), [login, path]);
  const { method, headers, body } = requests[1];
  assert.equal(method, 'POST');
  assert.equal(headers.authorization, 'Bearer ' + initial.accessToken);
  assert.equal(headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(body), { expectedVersion: 3, revisionId: target.revisionId });
  const [, init] = spy.mock.calls[0].arguments;
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'origin');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.mode, 'same-origin');
  assert.equal(init.redirect, 'error');
  assert.equal(auth.fetchPluginTaskLease, undefined);
  assert.deepEqual(Object.keys(auth.getSnapshot()).sort(), ['status', 'user']);
  assert.ok(!JSON.stringify(scope).includes(initial.accessToken));
});

test('only the lease overrides referrer and cookie policy on the final network call', async (t) => {
  const { auth, paths, renew } = await setup(t);
  window.location = new URL('/chat/synthetic?private=chat', window.location);
  const send = globalThis.fetch;
  const spy = t.mock.method(globalThis, 'fetch', (source, init) => send(source, init));
  await renew();
  await auth.fetch('/api/orders', { replay: false });
  assert.deepEqual(paths(), [login, path, '/api/orders']);
  const [lease, ordinary] = spy.mock.calls.map(({ arguments: args }) => args[1]);
  assert.equal(lease.referrerPolicy, 'origin');
  assert.equal(lease.credentials, 'omit');
  assert.equal(ordinary.referrerPolicy, undefined);
  assert.equal(ordinary.credentials, undefined);
});

test('invalid targets, frames, changed origins and generic lease calls cannot opt into authentication', async (t) => {
  const { auth, scope, renew, paths, advance } = await setup(t);
  advance(850_000);
  for (const patch of [
    { userId: 2 },
    { installationId: '../auth/refresh' },
    { installationId: target.installationId + '?x' },
    { revisionId: 'invalid' },
    { version: 0 },
    { version: '1' },
  ]) {
    await assert.rejects(
      scope.fetchPluginTaskLease({ ...target, ...patch }, new AbortController().signal),
    );
  }
  for (const replay of [undefined, false]) {
    await assert.rejects(auth.fetch(path, { method: 'POST', replay }), SessionError);
  }
  window.top = {};
  await assert.rejects(renew(), aborted);
  window.top = window;
  window.isSecureContext = false;
  await assert.rejects(renew(), aborted);
  window.isSecureContext = true;
  window.location = new URL('https://untrusted.invalid');
  await assert.rejects(renew(), aborted);
  assert.deepEqual(paths(), [login]);
});

for (const ttl of [20, 1200]) {
  test('expiry at the earlier of JWT and local login lifetime, JWT TTL ' + ttl, async (t) => {
    const { scope, paths, renew, advance } = await setup(t, ttl);
    const remaining = Math.min(ttl, 900) * 1000;
    assert.equal(scope.taskLeaseExpiresAt(), Date.now() + remaining);
    advance(remaining);
    assert.equal(scope.taskLeaseExpiresAt(), 0);
    await assert.rejects(renew(), aborted);
    assert.deepEqual(paths(), [login]);
  });
}

test('the original 401 or throttling response belongs to the host without refresh or replay', async (t) => {
  const { auth, renew, handlers, paths } = await setup(t, 45);
  const snapshot = auth.getSnapshot();
  for (const [status, code] of [
    [401, ErrorCode.TOKEN_EXPIRED],
    [401, ErrorCode.TOKEN_INVALID],
    [429, 10004],
  ]) {
    handlers.set(path, (res) => reply(res, null, status, code));
    const response = await renew();
    assert.equal(response.status, status);
    assert.equal(response.bodyUsed, false);
    assert.equal((await response.json()).code, code);
    assert.equal(auth.getSnapshot(), snapshot);
  }
  assert.deepEqual(paths(), [login, path, path, path]);
});

test(
  'a concurrent business refresh does not delay or replace the host bearer',
  { timeout: 5000 },
  async (t) => {
    const { auth, sid, initial, pending, renew, paths, requests, advance } = await setup(t);
    advance(850_000);
    const rotation = pending(refresh);
    const ordinary = auth.fetch('/api/orders', { replay: false });
    const res = await rotation;
    const lease = await renew();
    assert.equal(lease.status, 200);
    assert.equal(requests[2].headers.authorization, 'Bearer ' + initial.accessToken);
    const next = identity(1, sid);
    reply(res, next);
    assert.equal((await ordinary).status, 200);
    assert.equal(requests[3].headers.authorization, 'Bearer ' + next.accessToken);
    assert.deepEqual(paths(), [login, refresh, path, '/api/orders']);
  },
);

test('an old response cannot use a same-login token rotation to pass the completion check', async (t) => {
  const { auth, sid, pending, renew, paths, handlers, advance } = await setup(t);
  advance(850_000);
  const received = pending(path);
  const lease = renew();
  const res = await received;
  handlers.set(refresh, (r) => reply(r, identity(1, sid)));
  await auth.fetch('/api/orders');
  reply(res, { ...target, leaseMs: 15000 });
  await assert.rejects(lease, aborted);
  assert.deepEqual(paths(), [login, path, refresh, '/api/orders']);
});

for (const id of [1, 2]) {
  test(
    'explicit login fences the old request before and after replacement by user ' + id,
    async (t) => {
      const { auth, pending, paths, renew, scope } = await setup(t);
      const received = pending(path);
      const lease = assert.rejects(renew(), aborted);
      const old = await received;
      const signingIn = pending(login);
      const changing = auth.login(input);
      await assert.rejects(renew(), aborted);
      reply(await signingIn, identity(id));
      await changing;
      reply(old, { ...target, leaseMs: 15000 });
      await lease;
      assert.ok(scope.signal.aborted);
      await assert.rejects(renew(), aborted);
      assert.deepEqual(paths(), [login, path, login]);
    },
  );
}

test('a delayed login marker before send or at response never starts a silent restore', async (t) => {
  const { pending, renew, paths, scope } = await setup(t);
  const received = pending(path);
  const lease = renew();
  const res = await received;
  window.localStorage.setItem('best:session:web', 'login:replacement');
  reply(res, { ...target, leaseMs: 15000 });
  await assert.rejects(lease, aborted);
  assert.equal(scope.taskLeaseExpiresAt(), 0);
  await assert.rejects(renew(), aborted);
  assert.ok(scope.signal.aborted && scope.ended());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(paths(), [login, path]);
});

test('writer checks fence a delayed switch but only a normal storage event restores the new login', async (t) => {
  const { auth, handlers, paths, scope, renew } = await setup(t);
  handlers.set(refresh, (res) => reply(res, identity(2)));
  window.localStorage.setItem('best:session:web', 'login:replacement');
  assert.equal(scope.current(), false);
  assert.equal(await auth.getSessionScope(), null);
  await assert.rejects(renew(), aborted);
  assert.deepEqual(paths(), [login]);
  assert.equal(auth.getSnapshot().status, 'loading');
  const restored = new Promise((resolve) => {
    auth.subscribe(() => {
      if (auth.getSnapshot().status === 'authenticated') resolve();
    });
  });
  window.dispatchEvent(new Event('storage'));
  await restored;
  assert.equal(auth.getSnapshot().user.id, 2);
  await assert.rejects(renew(), aborted);
  assert.deepEqual(paths(), [login, refresh]);
});

test('abort before dispatch, after dispatch and while reading the first response', async (t) => {
  const { pending, renew, paths } = await setup(t);
  await assert.rejects(renew(AbortSignal.abort()), aborted);
  for (const afterHeaders of [false, true]) {
    const received = pending(path);
    const controller = new AbortController();
    const lease = renew(controller.signal);
    const res = await received;
    if (afterHeaders) res.write('{"code":');
    const failure = assert.rejects(afterHeaders ? (await lease).json() : lease, aborted);
    controller.abort();
    await failure;
    res.end();
  }
  assert.deepEqual(paths(), [login, path, path]);
});

test('a late response cannot cross the captured expiry, even with a delayed timer', async (t) => {
  const { pending, renew, paths, advance } = await setup(t, 15);
  const received = pending(path);
  const lease = renew();
  const res = await received;
  advance(15_000);
  reply(res, { ...target, leaseMs: 15000 });
  await assert.rejects(lease, aborted);
  assert.deepEqual(paths(), [login, path]);
});

test('logout cancels pending work and prevents further authenticated sends', async (t) => {
  const { auth, pending, paths, renew } = await setup(t);
  const received = pending(path);
  const lease = assert.rejects(renew(), aborted);
  const res = await received;
  await auth.logout();
  await lease;
  res.end();
  await assert.rejects(renew(), aborted);
  assert.deepEqual(paths(), [login, path, '/api/auth/logout']);
});

test('a redirect cannot forward the session or replay a lease', async (t) => {
  const { renew, handlers, paths } = await setup(t);
  handlers.set(path, (res) => res.writeHead(307, { Location: '/api/trap' }).end());
  await assert.rejects(renew(), TypeError);
  assert.deepEqual(paths(), [login, path]);
});

test('loss of the connection after dispatch never retries or renews the session', async (t) => {
  const { renew, handlers, paths, scope } = await setup(t, 30);
  handlers.set(path, (res) => res.destroy());
  await assert.rejects(renew(), TypeError);
  assert.ok(scope.current());
  assert.deepEqual(paths(), [login, path]);
});

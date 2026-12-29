import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthClient } from '@best/auth-client';

const id = () => crypto.randomUUID();
const target = {
  userId: 1,
  installationId: id(),
  revisionId: id(),
  version: 2,
  viewId: 'month',
  packageDigest: 'a'.repeat(64),
};
const { installationId, revisionId, viewId, version: expectedVersion } = target;
const resource = { expectedVersion, revisionId, viewId };
const open = { installationId, ...resource };
const channel = '/api/auth/plugin-app/channel';
const control = '/api/auth/plugin-app/control';
const resources = '/api/agent/plugins/' + installationId + '/resources';
const app = '/api/agent/plugins/v2/' + installationId + '/read/app/';
const step = 'X-Best-App-Step';
const request = 'X-Best-App-Request';
const aborted = { name: 'AbortError' };
const reply = (data) => Response.json({ code: 0, message: 'test', requestId: 'test', data });
const input = {
  expectedVersion,
  expectedRevisionId: revisionId,
  viewId,
  link: {
    ref: 'days',
    revision: 3,
    linkId: id(),
    toolId: 'mcp.t' + id().replaceAll('-', '') + '@1',
  },
};

async function setup(t) {
  const origin = 'https://workspace.test';
  const sid = id();
  const claims = { sub: '1', sid, exp: Math.floor(Date.now() / 1000) + 40 };
  const accessToken =
    'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test';
  const session = {
    tokenType: 'Bearer',
    accessToken,
    user: { id: 1, username: 'alice' },
    expiresIn: 900,
  };
  const calls = [];
  const handlers = new Map();
  globalThis.window = Object.assign(new EventTarget(), {
    location: new URL(origin),
    isSecureContext: true,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { locks: { request: (_, run) => run() } },
  });
  window.top = window;
  const auth = createAuthClient({ app: 'web', onSessionChange() {} });
  t.after(() => {
    auth.dispose();
    delete globalThis.window;
  });
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (url.pathname === '/api/auth/refresh') return reply(session);
    assert.equal(url.origin, origin);
    calls.push({ url, init });
    return handlers.get(url.pathname)?.() ?? reply(null);
  });
  await auth.restore();
  const lifetime = new AbortController();
  const init = (body = open, headers = {}, credentials = 'include') => ({
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: lifetime.signal,
    keepalive: false,
    credentials,
  });
  const access = () => auth.createPluginAppAccess(target);
  const activate = async (host) => {
    await host.post(channel, init());
    await host.post(resources, init(resource, { [step]: id() }, 'omit'));
    await host.post(control, init({ kind: 'activate', challenge: id(), target }));
  };
  return { auth, handlers, calls, lifetime, init, access, activate, accessToken, sid };
}

test('one host pins only the original login, target, headers and requests through independent close', async (t) => {
  const { access, calls, handlers, activate, lifetime, init, accessToken, sid } = await setup(t);
  const host = access();
  assert.equal(host.login(), host.login());
  assert.notEqual(host.login().sessionId, sid);
  assert.deepEqual(Object.keys(host.login()).sort(), ['expiresAt', 'sessionId', 'userId']);
  await activate(host);
  const requestId = id();
  const prepare = { requestId, args: { days: 1 } };
  const decide = { requestId, callId: id(), approvalId: id(), phase: 'invoke', decision: 'deny' };
  for (const [kind, body] of Object.entries({ input, prepare, decide })) {
    const ticket = id();
    const pending = Promise.withResolvers();
    handlers.set(app + kind, () => pending.promise);
    const business = host.post(app + kind, init(body, { [step]: id(), [request]: ticket }, 'omit'));
    const ack = host.post(
      control,
      init({
        kind: 'action',
        request: ticket,
        challenge: id(),
        intent: { kind, installationId, body },
      }),
    );
    const result = reply(null);
    pending.resolve(result);
    await ack;
    assert.equal(await business, result);
    assert.equal(result.bodyUsed, false);
  }
  lifetime.abort();
  const close = {
    ...init({ kind: 'close', closeKey: id() }),
    signal: AbortSignal.timeout(3000),
    keepalive: true,
  };
  await host.post(control, close);
  await assert.rejects(host.post(control, close), aborted);
  assert.deepEqual(
    calls.map((c) => c.url.pathname),
    [
      channel,
      resources,
      control,
      app + 'input',
      control,
      app + 'prepare',
      control,
      app + 'decide',
      control,
      control,
    ],
  );
  for (const { url, init: sent } of calls) {
    assert.equal(sent.credentials, url.pathname.startsWith('/api/auth/') ? 'include' : 'omit');
    assert.equal(sent.mode, 'same-origin');
    assert.equal(sent.redirect, 'error');
    assert.equal(sent.cache, 'no-store');
    assert.equal(sent.referrer, '');
    assert.equal(sent.referrerPolicy, 'no-referrer');
    assert.equal(sent.headers.get('authorization'), 'Bearer ' + accessToken);
    assert.equal(sent.headers.has('cookie'), false);
    assert.equal(sent.headers.has(step), sent.credentials === 'omit');
    assert.equal(sent.headers.has(request), url.pathname.startsWith(app));
    assert.equal(sent.signal.aborted, !sent.keepalive);
  }
});

test('rejects foreign targets, extra fields, alias paths, forged headers and altered fetch settings before dispatch', async (t) => {
  const { auth, access, init, calls } = await setup(t);
  assert.equal(auth.createPluginAppAccess({ ...target, userId: 2 }), null);
  assert.equal(auth.createPluginAppAccess({ ...target, extra: true }), null);
  window.top = {};
  assert.equal(access(), null);
  window.top = window;
  for (const path of [
    channel + '?',
    channel + '#',
    channel + '/',
    channel.toUpperCase(),
    'https://workspace.test' + channel,
    'https://other.test' + channel,
    resources,
    app + 'input',
    control,
  ]) {
    await assert.rejects(access().post(path, init()), aborted);
  }
  for (const altered of [
    { credentials: 'omit' },
    { redirect: 'manual' },
    { keepalive: true },
    { referrerPolicy: 'origin' },
    { method: 'GET' },
    { signal: AbortSignal.abort() },
    { cache: 'default' },
    { mode: 'cors' },
    init({ ...open, installationId: id() }),
    init({ ...open, revisionId: id() }),
    init({ ...open, expectedVersion: 3 }),
    init({ ...open, viewId: 'other' }),
    init({ ...open, extra: true }),
    { body: '{"viewId":"other",' + JSON.stringify(open).slice(1) },
    ...[
      'Authorization',
      'Cookie',
      'Referer',
      'Origin',
      'X-Forwarded-Host',
      step,
      request,
      'content-type',
    ].map((name) => init(open, { [name]: id() })),
  ])
    await assert.rejects(access().post(channel, { ...init(), ...altered }), aborted);
  assert.deepEqual(calls, []);
});

test('one channel and one original resource step cannot be redirected or reused', async (t) => {
  const { access, calls, init } = await setup(t);
  const host = access();
  await host.post(channel, init());
  await assert.rejects(host.post(channel, init()), aborted);
  for (const invalid of [
    init(resource, {}, 'omit'),
    init(resource, { [step]: id() }),
    init(resource, { [step]: id(), [request]: id() }, 'omit'),
    init(resource, { [step]: 'not a step' }, 'omit'),
    init({ ...resource, viewId: 'wrong' }, { [step]: id() }, 'omit'),
  ]) {
    const other = access();
    await other.post(channel, init());
    await assert.rejects(other.post(resources, invalid), aborted);
  }
  assert.deepEqual(
    calls.map((c) => c.url.pathname),
    Array(6).fill(channel),
  );
});

test('control must match the exact outstanding request and original local intent', async (t) => {
  const { access, activate, handlers, calls, init } = await setup(t);
  const host = access();
  await activate(host);
  const ticket = id();
  const pending = Promise.withResolvers();
  handlers.set(app + 'input', () => pending.promise);
  const business = host.post(
    app + 'input',
    init(input, { [step]: id(), [request]: ticket }, 'omit'),
  );
  const intent = { kind: 'input', installationId, body: { ...input, viewId: 'other' } };
  await assert.rejects(
    host.post(control, init({ kind: 'action', request: ticket, challenge: id(), intent })),
    aborted,
  );
  pending.resolve(reply(null));
  await assert.rejects(business, aborted);
  assert.equal(calls.length, 4);
});

test('original 401 is untouched and old access never follows the next login', async (t) => {
  const { access, handlers, calls, init, auth } = await setup(t);
  const host = access();
  const denied = new Response('denied', { status: 401 });
  handlers.set(channel, () => denied);
  assert.equal(await host.post(channel, init()), denied);
  assert.equal(denied.bodyUsed, false);
  await assert.rejects(host.post(channel, init()), aborted);
  const stale = access();
  handlers.set('/api/auth/logout', () => reply(null));
  await auth.logout();
  await auth.restore();
  assert.equal(stale.login(), null);
  assert.ok(stale.signal.aborted);
  await assert.rejects(stale.post(channel, init()), aborted);
  assert.deepEqual(
    calls.map((c) => c.url.pathname),
    [channel, '/api/auth/logout'],
  );
});

test('an inaccessible cross-tab marker cancels the old host without reactivation', async (t) => {
  const { access, init, calls } = await setup(t);
  const host = access();
  window.localStorage.getItem = () => {
    throw new Error('unavailable');
  };
  assert.equal(host.login(), null);
  assert.ok(host.signal.aborted);
  window.localStorage.getItem = () => null;
  await assert.rejects(host.post(channel, init()), aborted);
  assert.equal(host.login(), null);
  assert.equal(calls.length, 0);
});

test('an early response without the matching control is discarded, but close has its own signal', async (t) => {
  const { access, activate, handlers, calls, init, lifetime } = await setup(t);
  const host = access();
  await activate(host);
  const early = reply(null);
  handlers.set(app + 'input', () => early);
  await assert.rejects(
    host.post(app + 'input', init(input, { [step]: id(), [request]: id() }, 'omit')),
    aborted,
  );
  assert.equal(early.bodyUsed, true);
  lifetime.abort();
  await host.post(control, {
    ...init({ kind: 'close', closeKey: id() }),
    keepalive: true,
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(calls.length, 5);
});

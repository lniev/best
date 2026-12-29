import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ErrorCode } from '@best/contracts';
import type { Request } from 'express';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import type {
  AuthSessionLifecycle,
  AuthLogin,
} from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import {
  PluginAppChannel,
  type AppDisplayTarget,
  type AppPeer,
} from '../../../../../src/modules/agent/plugin/plugin-app-channel.js';
import type { AppIntent } from '../../../../../src/modules/agent/plugin/plugin-app-read.service.js';
import { PluginReadRegistry } from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import type { PluginReadBindingService } from '../../../../../src/modules/agent/plugin/plugin-read-binding.service.js';
import type { PluginService } from '../../../../../src/modules/agent/plugin/plugin.service.js';

function fixture() {
  const login = { userId: 7, sessionId: randomUUID() };
  const connection = {},
    lifetime = new AbortController(),
    requestStop = new AbortController(),
    logout = new AbortController();
  const session = {
    ...login,
    domains: [],
    signal: requestStop.signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
  };
  const installationId = randomUUID(),
    revisionId = randomUUID();
  const body = { expectedVersion: 3, revisionId, viewId: 'month' };
  const target = {
    ...body,
    installationId,
    userId: login.userId,
    version: 3,
    packageDigest: 'a'.repeat(64),
  };
  const { expectedVersion: _version, ...display } = target;
  const resources = { ...display, files: [] };
  const read = vi.fn().mockResolvedValue(resources);
  const prepare = vi.fn().mockResolvedValue({ sidebarView: 'month' });
  const shown = vi.fn((actual: AppDisplayTarget) =>
    isDeepStrictEqual(actual, display),
  );
  const peer: AppPeer = {
    kind: 'web',
    login: { ...login },
    signal: lifetime.signal,
    isDisplayed: shown,
  };
  const claims = new WeakMap<Request, { connection: object; action: object }>();
  const registry = new PluginReadRegistry();
  const channel = new PluginAppChannel(
    { readPluginResources: read } as unknown as PluginService,
    { prepare } as unknown as PluginReadBindingService,
    {
      watch: (_login: AuthLogin, signal: AbortSignal) =>
        AbortSignal.any([signal, logout.signal]),
    } as unknown as AuthSessionLifecycle,
    {
      accept: (key) => (key === connection ? peer : null),
      claim: (req) => {
        const claim = claims.get(req);
        claims.delete(req);
        return claim ?? null;
      },
    },
    registry,
  );
  const link = {
    ref: 'events',
    linkId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    revision: 4,
  };
  const intent = {
    kind: 'input' as const,
    installationId,
    body: {
      expectedVersion: 3,
      expectedRevisionId: revisionId,
      viewId: 'month',
      link,
    },
  };
  const pin = {
    ...link,
    at: {
      userId: 7,
      installationId,
      source: 'directory' as const,
      pluginId: 'calendar',
      version: 3,
      revisionId,
      packageDigest: display.packageDigest,
    },
    bindingRef: 'work',
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    definitionHash: 'b'.repeat(64),
    bindingKey: 'c'.repeat(64),
  };
  const open = () => channel.open(connection, session, installationId, body);
  const request = (
    action: object,
    kind: string = 'input',
    owner = connection,
  ) => {
    const r = {
      method: 'POST',
      originalUrl: `/api/agent/plugins/v2/${installationId}/read/app/${kind}`,
      headersDistinct: { 'content-type': ['application/json'] },
      headers: { 'content-type': 'application/json' },
    } as unknown as Request;
    claims.set(r, { connection: owner, action });
    return r;
  };
  async function active() {
    const opened = await open();
    const nonce = opened.activate(opened.challenge);
    return { opened, nonce };
  }
  return {
    login,
    connection,
    session,
    lifetime,
    requestStop,
    logout,
    installationId,
    body,
    resources,
    display,
    read,
    prepare,
    shown,
    peer,
    registry,
    channel,
    link,
    intent,
    pin,
    open,
    request,
    active,
  };
}
beforeEach(() =>
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'],
  }),
);
afterEach(() => vi.useRealTimers());

describe('trusted app host channel', () => {
  it('requires an independently accepted peer and the same signed-in owner before reading', async () => {
    const f = fixture();
    await expect(
      f.channel.open({}, f.session, f.installationId, f.body),
    ).rejects.toThrow(BusinessException);
    await expect(
      f.channel.open(
        f.connection,
        { ...f.session, sessionId: randomUUID() },
        f.installationId,
        f.body,
      ),
    ).rejects.toThrow();
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each([
    'owner',
    'version',
    'view',
    'revision',
    'unsupported',
    'disconnect',
  ])('will not issue a grant after a resource %s mismatch', async (key) => {
    const f = fixture();
    if (key === 'owner') f.resources.userId++;
    if (key === 'version') f.resources.version++;
    if (key === 'view') f.resources.viewId = 'other';
    if (key === 'revision') f.resources.revisionId = randomUUID();
    if (key === 'unsupported')
      f.prepare.mockResolvedValueOnce({ sidebarView: null });
    if (key === 'disconnect')
      f.read.mockImplementationOnce(() => {
        f.lifetime.abort();
        return f.resources;
      });
    await expect(f.open()).rejects.toThrow();
    expect(f.shown).not.toHaveBeenCalled();
  });
  it('requires displayed resources, consumes initial and action challenges once and cannot reopen a closed channel', async () => {
    const f = fixture();
    const opened = await f.open();
    expect(() => opened.authorize(opened.challenge, f.intent)).toThrow();
    f.requestStop.abort();
    const nonce = opened.activate(opened.challenge);
    expect(f.shown).toHaveBeenCalledWith(f.display);
    expect(() => opened.activate(opened.challenge)).toThrow();
    const issued = opened.authorize(nonce, f.intent);
    expect(() => opened.authorize(nonce, f.intent)).toThrow();
    expect(() => opened.authorize(issued.next, f.intent)).toThrow(
      new BusinessException(ErrorCode.CONFLICT),
    );
    opened.close();
    expect(opened.signal.aborted).toBe(true);
    await expect(f.open()).rejects.toThrow();
    expect(f.read).toHaveBeenCalledOnce();
  });
  it.each(['ready', 'armed'])(
    'expires an unused %s challenge even without a subsequent request',
    async (phase) => {
      const f = fixture();
      const opened = await f.open();
      if (phase === 'armed')
        opened.authorize(opened.activate(opened.challenge), f.intent);
      vi.advanceTimersByTime(phase === 'ready' ? 30000 : 5000);
      expect(opened.signal.aborted).toBe(true);
    },
  );
  it('cannot authorize from copied objects or another connection, and consumes each proof once', async () => {
    const f = fixture();
    const { opened, nonce } = await f.active();
    const { action, next } = opened.authorize(nonce, f.intent);
    for (const r of [f.request({ ...action }), f.request(action, 'input', {})])
      expect(() => f.channel.begin(r, f.session, f.intent)).toThrow();
    const req = f.request(action);
    const op = f.channel.begin(req, f.session, f.intent);
    expect(() => op.assertLive()).toThrow();
    expect(f.channel.take({ ...op.input.proof }, f.login, f.intent)).toBeNull();
    expect(f.channel.take(op.input.proof, f.login, f.intent)).toBe(op.view);
    expect(f.channel.take(op.input.proof, f.login, f.intent)).toBeNull();
    expect(() => f.channel.begin(req, f.session, f.intent)).toThrow();
    expect(() =>
      f.channel.begin(f.request(action), f.session, f.intent),
    ).toThrow();
    op.assertLive();
    op.finish();
    expect(() => op.assertLive()).toThrow();
    expect(opened.signal.aborted).toBe(false);
    expect(opened.authorize(next, f.intent).action).not.toBe(action);
  });
  it.each(['route', 'args', 'decision', 'login'])(
    'does not let a different %s consume the independent host intent',
    async (key) => {
      const f = fixture();
      const { opened, nonce } = await f.active();
      const expected: AppIntent =
        key === 'decision'
          ? {
              installationId: f.installationId,
              kind: 'decide',
              body: {
                requestId: randomUUID(),
                phase: 'invoke',
                approvalId: randomUUID(),
                callId: randomUUID(),
                decision: 'deny',
              },
            }
          : {
              installationId: f.installationId,
              kind: 'prepare',
              body: { requestId: randomUUID(), args: { day: 2 } },
            };
      const { action } = opened.authorize(nonce, expected);
      const actual = structuredClone(expected);
      if (key === 'route') actual.installationId = randomUUID();
      if (key === 'args' && actual.kind === 'prepare') actual.body.args.day = 3;
      if (key === 'decision' && actual.kind === 'decide')
        actual.body.decision = 'allow';
      if (key === 'login') f.session.sessionId = randomUUID();
      expect(() =>
        f.channel.begin(f.request(action, actual.kind), f.session, actual),
      ).toThrow();
    },
  );
  it.each(['hidden', 'expired', 'logout', 'destroy', 'socket', 'replaced'])(
    'drops pending proof on %s and cannot restore it',
    async (key) => {
      const f = fixture();
      const { opened, nonce } = await f.active();
      const { action } = opened.authorize(nonce, f.intent);
      const op = f.channel.begin(f.request(action), f.session, f.intent);
      if (key === 'hidden') f.shown.mockReturnValueOnce(false);
      if (key === 'logout') f.logout.abort();
      if (key === 'expired') vi.advanceTimersByTime(5001);
      if (key === 'destroy') f.channel.onModuleDestroy();
      if (key === 'socket') f.lifetime.abort();
      if (key === 'replaced') f.display.packageDigest = 'f'.repeat(64);
      expect(f.channel.take(op.input.proof, f.login, f.intent)).toBeNull();
      expect(opened.signal.aborted).toBe(true);
      expect(() => opened.authorize(nonce, f.intent)).toThrow();
    },
  );
  it('keeps only the original displayed link registered after an HTTP request finishes', async () => {
    const f = fixture();
    const { opened, nonce } = await f.active();
    const { action } = opened.authorize(nonce, f.intent);
    const op = f.channel.begin(f.request(action), f.session, f.intent);
    expect(f.channel.take(op.input.proof, f.login, f.intent)).toBe(op.view);
    expect(() => op.watchDisplay({ ...f.pin, linkId: randomUUID() })).toThrow();
    op.watchDisplay(f.pin);
    op.finish();
    f.requestStop.abort();
    f.registry.invalidate([{ kind: 'link', userId: 7, linkId: randomUUID() }]);
    expect(opened.signal.aborted).toBe(false);
    f.registry.invalidate([{ kind: 'link', userId: 7, linkId: f.link.linkId }]);
    expect(opened.signal.aborted).toBe(true);
  });
  it('drops a proof when its own request ends before App9 can consume it', async () => {
    const f = fixture();
    const { opened, nonce } = await f.active();
    const { action } = opened.authorize(nonce, f.intent);
    const op = f.channel.begin(f.request(action), f.session, f.intent);
    f.requestStop.abort();
    expect(f.channel.take(op.input.proof, f.login, f.intent)).toBeNull();
    op.finish();
  });
});

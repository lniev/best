import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ErrorCode } from '@best/contracts';
import type { Request, Response } from 'express';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type {
  AuthSessionLifecycle,
  AuthLogin,
} from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import { PluginAppGateway } from '../../../../../src/modules/agent/plugin/plugin-app-gateway.js';
import { PluginAppChannel } from '../../../../../src/modules/agent/plugin/plugin-app-channel.js';
import { PluginReadRegistry } from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import type { PluginService } from '../../../../../src/modules/agent/plugin/plugin.service.js';
import type { PluginReadBindingService } from '../../../../../src/modules/agent/plugin/plugin-read-binding.service.js';

const origin = 'https://best.example.org';
const base = '/api/auth/plugin-app/';
const token = randomBytes(32).toString('base64url');
const step = 'x-best-app-step',
  requestId = 'x-best-app-request';

function request(path: string, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    origin,
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
    authorization: 'Bearer access',
    ...(path.startsWith(base) ? { cookie: 'best_refresh=' + token } : {}),
    ...extra,
  };
  return {
    method: 'POST',
    originalUrl: path,
    headers,
    headersDistinct: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, [v]]),
    ),
  } as unknown as Request;
}
function response() {
  const frames: Record<string, string>[] = [];
  const end = vi.fn();
  const res = Object.assign(new EventEmitter(), {
    end,
    statusCode: 200,
    status: vi.fn(),
    setHeader: vi.fn(),
    writableFinished: false,
    write: (line: string) => {
      if (line.trim()) frames.push(JSON.parse(line) as Record<string, string>);
      return true;
    },
  });
  const finish = () => {
    res.writableFinished = true;
    res.emit('finish');
    res.emit('close');
  };
  return { frames, end, res: res as unknown as Response, finish };
}
function fixture() {
  const findFirst = vi.fn().mockResolvedValue({ id: randomUUID() });
  const db = { authSession: { findFirst } } as unknown as PrismaService;
  const userId = 3,
    sessionId = randomUUID();
  const lifetime = new AbortController();
  const session = {
    userId,
    sessionId,
    signal: lifetime.signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
    domains: [],
  };
  const sessions = {
    watch: (_owner: AuthLogin, parent: AbortSignal) => parent,
  } as unknown as AuthSessionLifecycle;
  const id = randomUUID();
  const revisionId = randomUUID();
  const body = { expectedVersion: 2, revisionId, viewId: 'month' };
  const opening = { installationId: id, ...body };
  const target = {
    installationId: id,
    version: 2,
    revisionId,
    viewId: 'month',
    userId,
    packageDigest: 'b'.repeat(64),
  };
  const resource = { ...target, files: [] };
  const read = vi.fn().mockResolvedValue(resource);
  const gateway = new PluginAppGateway(db, sessions);
  const channel = new PluginAppChannel(
    { readPluginResources: read } as unknown as PluginService,
    {
      prepare: vi.fn().mockResolvedValue({ sidebarView: 'month' }),
    } as unknown as PluginReadBindingService,
    sessions,
    gateway,
    new PluginReadRegistry(),
  );
  const stream = response();
  const connect = (extra: Record<string, string> = {}) =>
    gateway.connect(
      request(base + 'channel', extra),
      stream.res,
      session,
      opening,
    );
  const route = '/api/agent/plugins/' + id + '/resources';
  const resources = (
    res: Response,
    ticket: string,
    extra: Record<string, string> = {},
  ) =>
    gateway.resources(
      channel,
      request(route, { [step]: ticket, ...extra }),
      res,
      session,
      id,
      body,
    );
  const control = (frame: Parameters<PluginAppGateway['control']>[2]) =>
    gateway.control(request(base + 'control'), session, frame);
  const intent = {
    kind: 'prepare' as const,
    installationId: id,
    body: { requestId: randomUUID(), args: { day: 12 } },
  };
  async function activate() {
    await connect();
    const reply = response();
    await resources(reply.res, stream.frames[0].step);
    expect(stream.frames).toHaveLength(1);
    reply.finish();
    const display = stream.frames[1];
    await control({ kind: 'activate', target, challenge: display.challenge });
    return stream.frames[2].step;
  }
  async function begin() {
    const ticket = await activate();
    const req = request('/api/agent/plugins/v2/' + id + '/read/app/prepare', {
      [step]: ticket,
      [requestId]: randomUUID(),
    });
    const reply = response();
    const pending = gateway.confirm(req, reply.res, session, intent);
    const { challenge, request: correlation } = stream.frames[3];
    return {
      reply,
      pending,
      req,
      action: {
        kind: 'action' as const,
        challenge,
        request: correlation,
        intent,
      },
    };
  }
  return {
    session,
    gateway,
    channel,
    connect,
    resources,
    stream,
    control,
    activate,
    begin,
    findFirst,
    read,
    lifetime,
    opening,
  };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'Date',
      'performance',
    ],
  });
  vi.stubEnv('PLUGIN_APP_WEB_ORIGIN', origin);
  vi.stubEnv('PLUGIN_APP_ELECTRON_ORIGIN', 'https://api.example.org');
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('first-party app control stream', () => {
  it('matches the existing cookie digest and signed session without rotating it', async () => {
    const f = fixture();
    await f.connect();
    expect(f.findFirst).toHaveBeenCalledWith({
      where: {
        id: f.session.sessionId,
        userId: f.session.userId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        expiresAt: { gt: expect.any(Date) },
        revokedAt: null,
        user: { isActive: true },
      },
      select: { id: true },
    });
    expect(Object.keys(f.stream.frames[0]).sort()).toEqual([
      'closeKey',
      'kind',
      'step',
    ]);
    f.gateway.onModuleDestroy();
    expect(f.stream.end).toHaveBeenCalledOnce();
  });
  it.each([
    'origin',
    'cookie',
    'duplicate',
    'site',
    'disabled',
    'ambiguous',
    'revoked',
  ])('rejects invalid %s before stream setup', async (kind) => {
    const f = fixture();
    const extra: Record<string, string> = {};
    if (kind === 'origin') extra.origin = 'null';
    if (kind === 'cookie') extra.cookie = 'unrelated=yes';
    if (kind === 'duplicate')
      extra.cookie = 'best_refresh=' + token + '; best_refresh=' + token;
    if (kind === 'site') extra['sec-fetch-site'] = 'same-site';
    if (kind === 'disabled') vi.stubEnv('PLUGIN_APP_WEB_ORIGIN', '');
    if (kind === 'ambiguous') vi.stubEnv('PLUGIN_APP_ELECTRON_ORIGIN', origin);
    if (kind === 'revoked') f.findFirst.mockResolvedValueOnce(null);
    await expect(f.connect(extra)).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });
    expect(f.stream.frames).toHaveLength(0);
  });
  it('never places a client nonce, a copied request or a completed action in the ingress table', async () => {
    const f = fixture();
    const { pending, action, req, reply } = await f.begin();
    expect(f.gateway.accept({})).toBeNull();
    expect(f.gateway.claim(req)).toBeNull();
    await f.control(action);
    await pending;
    expect(f.gateway.claim({ ...req } as Request)).toBeNull();
    const op = f.channel.begin(req, f.session, action.intent);
    expect(f.gateway.claim(req)).toBeNull();
    const login = { userId: f.session.userId, sessionId: f.session.sessionId };
    expect(f.channel.take(op.input.proof, login, action.intent)).toBe(op.view);
    op.finish();
    reply.finish();
    expect(f.stream.frames.at(-1)?.kind).toBe('ready');
    await expect(f.control(action)).rejects.toThrow();
    expect(f.stream.end).not.toHaveBeenCalled();
    f.gateway.onModuleDestroy();
  });
  it.each(['cookie', 'replay', 'alias', 'closed'])(
    'rejects resource %s without a second attachment',
    async (kind) => {
      const f = fixture();
      await f.connect();
      const ticket = f.stream.frames[0].step;
      if (kind === 'closed') f.stream.res.emit('close');
      if (kind === 'replay') await f.resources(response().res, ticket);
      const extra: Record<string, string> = {};
      if (kind === 'cookie') extra.cookie = 'best_refresh=' + token;
      if (kind === 'alias') extra['content-transfer-encoding'] = 'identity';
      await expect(
        f.resources(response().res, ticket, extra),
      ).rejects.toThrow();
      expect(f.read).toHaveBeenCalledTimes(kind === 'replay' ? 1 : 0);
      f.gateway.onModuleDestroy();
    },
  );
  it.each(['intent', 'request', 'credential', 'cancel', 'timeout'])(
    'does not authorize the held request after %s loss',
    async (kind) => {
      const f = fixture();
      const { pending, action, req, reply } = await f.begin();
      const rejected = expect(pending).rejects.toThrow();
      if (kind === 'intent') action.intent.body.args.day = 17;
      if (kind === 'request') action.request = randomUUID();
      if (kind === 'credential') f.findFirst.mockResolvedValueOnce(null);
      if (kind === 'cancel') reply.res.emit('close');
      if (kind === 'timeout') vi.advanceTimersByTime(5001);
      await expect(f.control(action)).rejects.toThrow();
      await rejected;
      expect(f.gateway.claim(req)).toBeNull();
      expect(f.stream.end).toHaveBeenCalledOnce();
    },
  );
  it('does not suspend the deadline while the confirmation database read is blocked', async () => {
    const f = fixture();
    const { pending, action, req } = await f.begin();
    const rejected = expect(pending).rejects.toThrow();
    let resume!: () => void;
    f.findFirst.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resume = () => resolve({ id: f.session.sessionId });
        }),
    );
    const slow = f.control(action);
    vi.advanceTimersByTime(5001);
    await rejected;
    resume();
    await expect(slow).rejects.toThrow();
    expect(f.gateway.claim(req)).toBeNull();
  });
  it('terminates on cookie rotation and never reuses the previous resource step', async () => {
    const f = fixture();
    await f.connect();
    f.findFirst.mockResolvedValueOnce(null);
    await vi.advanceTimersByTimeAsync(5001);
    expect(f.stream.end).toHaveBeenCalledOnce();
    await expect(
      f.resources(response().res, f.stream.frames[0].step),
    ).rejects.toThrow();
  });
  it('limits concurrent watches per login and frees a slot on disconnect', async () => {
    const f = fixture();
    const streams = Array.from({ length: 16 }, () => response());
    const create = (reply: Response) =>
      f.gateway.connect(request(base + 'channel'), reply, f.session, f.opening);
    for (const s of streams) await create(s.res);
    await expect(create(response().res)).rejects.toMatchObject({
      code: ErrorCode.TOO_MANY_REQUESTS,
    });
    streams[0].res.emit('close');
    await create(response().res);
    f.gateway.onModuleDestroy();
    expect(streams.at(-1)?.end).toHaveBeenCalledOnce();
  });
  it('rejects a changed six-field target and revokes the viewing lane', async () => {
    const f = fixture();
    await f.connect();
    const reply = response();
    const data = await f.resources(reply.res, f.stream.frames[0].step);
    reply.finish();
    const { files: _files, ...target } = data;
    await expect(
      f.control({
        kind: 'activate',
        target: { ...target, packageDigest: '0'.repeat(64) },
        challenge: f.stream.frames[1].challenge,
      }),
    ).rejects.toThrow();
    expect(f.stream.end).toHaveBeenCalledOnce();
  });
  it('accepts the independent close key once and rejects the held action after closure', async () => {
    const f = fixture();
    const { req, action, pending } = await f.begin();
    const rejection = expect(pending).rejects.toThrow();
    const close = {
      kind: 'close' as const,
      closeKey: f.stream.frames[0].closeKey,
    };
    await expect(
      f.control({ ...close, closeKey: action.challenge }),
    ).rejects.toThrow();
    expect(await f.control(close)).toBeNull();
    await rejection;
    await expect(f.control(action)).rejects.toThrow();
    await expect(f.control(close)).rejects.toThrow();
    expect(f.gateway.claim(req)).toBeNull();
    expect(f.stream.end).toHaveBeenCalledOnce();
  });
});

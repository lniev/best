import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  pluginParamsSchema,
  pluginResourcesSchema,
  readPluginResourcesSchema,
  type ReadPluginResources,
} from '@best/contracts';
import {
  Inject,
  Injectable,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { McpCatalogError } from '../mcp/catalog/catalog-policy.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import {
  appIntentSchema,
  type AppDisplayTarget,
  type AppHostIngress,
  type AppPeer,
  type AppResourceOpen,
  type PluginAppChannel,
} from './plugin-app-channel.js';
import type { AppIntent } from './plugin-app-read.service.js';
import type { PluginSession } from './plugin-http.js';

const nonce = pluginParamsSchema.shape.installationId;
const stepHeader = 'x-best-app-step';
const requestHeader = 'x-best-app-request';
const base = '/api/auth/plugin-app/';
export const appStreamSchema = readPluginResourcesSchema.extend(
  pluginParamsSchema.shape,
);
export const appControlSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('close'), closeKey: nonce }),
  z.strictObject({
    kind: z.literal('activate'),
    challenge: nonce,
    target: pluginResourcesSchema.omit({ files: true }),
  }),
  z.strictObject({
    kind: z.literal('action'),
    challenge: nonce,
    request: nonce,
    intent: appIntentSchema,
  }),
]);

type Opening = z.infer<typeof appStreamSchema>;
type Control = z.infer<typeof appControlSchema>;
type Waiting = {
  id: string;
  intent: AppIntent;
  request: Request;
  session: PluginSession;
  resolve: () => void;
  reject: (error: Error) => void;
};
type Lane = {
  connection: object;
  closeKey: string;
  peer: AppPeer;
  response: Response;
  session: PluginSession;
  bearer: string;
  cookie: string;
  resource: Opening;
  channel?: Omit<AppResourceOpen, 'resources' | 'challenge'>;
  target?: AppDisplayTarget;
  displayed: boolean;
  challenge?: string;
  key?: string;
  phase: 'resource' | 'reading' | 'display' | 'ready' | 'confirm' | 'running';
  waiting?: Waiting;
  timer?: NodeJS.Timeout;
  deadline: number;
  expires: number;
  origin: string;
  close: () => void;
};

function denied(): never {
  throw new BusinessException(ErrorCode.FORBIDDEN);
}
function requireAccess(condition: unknown): asserts condition {
  if (!condition) denied();
}
function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
function single(req: Request, name: string) {
  const values = req.headersDistinct[name];
  requireAccess(values?.length === 1);
  return values[0];
}
function originKind(req: Request): AppPeer['kind'] {
  const raw = single(req, 'origin');
  const url = URL.parse(raw);
  requireAccess(
    url &&
      raw === url.origin &&
      (url.protocol === 'https:' ||
        (process.env.NODE_ENV !== 'production' &&
          url.protocol === 'http:' &&
          (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
            url.hostname.endsWith('.localhost')))),
  );
  const web = raw === process.env.PLUGIN_APP_WEB_ORIGIN;
  const desktop = raw === process.env.PLUGIN_APP_ELECTRON_ORIGIN;
  requireAccess(web !== desktop);
  if (web) {
    requireAccess(single(req, 'sec-fetch-site') === 'same-origin');
    return 'web';
  }
  requireAccess(single(req, 'host').toLowerCase() === url.host);
  return 'electron';
}

function canonical(req: Request, path: string) {
  if (
    req.method !== 'POST' ||
    req.originalUrl !== path ||
    req.headersDistinct['content-type']?.length !== 1 ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
      req.headers['content-type'] ?? '',
    ) ||
    req.headers['content-encoding'] !== undefined ||
    req.headers['content-transfer-encoding'] !== undefined
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
}

// Use the original HttpOnly credential only on the narrow auth paths. No
// rotation, extension, new cookie or transfer to the business endpoints.
function sessionDigest(req: Request) {
  const parts = single(req, 'cookie')
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.startsWith('best_refresh='));
  requireAccess(parts.length === 1);
  const token = parts[0].slice('best_refresh='.length);
  requireAccess(/^[A-Za-z0-9_-]{43}$/.test(token));
  return digest(token);
}
function sameLogin(session: PluginSession, login: AuthLogin) {
  return (
    session.userId === login.userId && session.sessionId === login.sessionId
  );
}

@Injectable()
export class PluginAppGateway implements AppHostIngress, OnModuleDestroy {
  private readonly lanes = new Set<Lane>();
  private readonly routes = new Map<string, Lane>();
  private readonly opening = new WeakMap<object, Lane>();
  private readonly actions = new WeakMap<
    Request,
    { lane: Lane; action: object }
  >();
  private closed = false;
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  onModuleDestroy() {
    this.closed = true;
    for (const lane of this.lanes) lane.close();
  }

  accept(connection: object) {
    const lane = this.opening.get(connection);
    this.opening.delete(connection);
    return lane && lane.phase === 'reading' && this.live(lane)
      ? lane.peer
      : null;
  }

  claim(request: Request) {
    const grant = this.actions.get(request);
    this.actions.delete(request);
    if (!grant || grant.lane.phase !== 'running' || !this.live(grant.lane))
      return null;
    return { connection: grant.lane.connection, action: grant.action };
  }

  private live(lane: Lane) {
    if (
      this.closed ||
      lane.peer.signal.aborted ||
      lane.response.destroyed ||
      lane.response.writableEnded
    )
      return false;
    try {
      lane.session.assertLive();
      return true;
    } catch {
      return false;
    }
  }

  private async current(session: PluginSession, cookie: string) {
    session.assertLive();
    const row = await this.db.authSession.findFirst({
      where: {
        id: session.sessionId,
        userId: session.userId,
        tokenHash: cookie,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { isActive: true },
      },
      select: { id: true },
    });
    session.assertLive();
    requireAccess(row);
  }

  private send(lane: Lane, event: object) {
    if (
      !this.live(lane) ||
      !lane.response.write(JSON.stringify(event) + '\n')
    ) {
      lane.close();
      denied();
    }
  }

  private issue(
    lane: Lane,
    phase: 'resource' | 'display' | 'ready' | 'confirm',
    key: string,
    ms: number,
  ) {
    requireAccess(this.live(lane) && !lane.key);
    clearTimeout(lane.timer);
    lane.phase = phase;
    lane.key = key;
    this.routes.set(key, lane);
    lane.deadline = performance.now() + ms;
    lane.expires = Date.now() + ms;
    lane.timer = setTimeout(lane.close, ms);
    lane.timer.unref();
    if (phase === 'confirm') {
      this.send(lane, {
        kind: phase,
        request: lane.waiting?.id,
        challenge: key,
      });
    } else if (phase === 'display') {
      this.send(lane, { kind: phase, challenge: key });
    } else if (phase === 'resource') {
      this.send(lane, { kind: phase, step: key, closeKey: lane.closeKey });
    } else this.send(lane, { kind: phase, step: key });
  }

  private owns(lane: Lane, req: Request, session: PluginSession) {
    return (
      single(req, 'origin') === lane.origin &&
      originKind(req) === lane.peer.kind &&
      sameLogin(session, lane.peer.login) &&
      digest(single(req, 'authorization')) === lane.bearer
    );
  }

  private consume(
    req: Request,
    session: PluginSession,
    key: string,
    phase: Lane['phase'],
  ) {
    const lane = this.routes.get(key);
    requireAccess(
      lane &&
        lane.phase === phase &&
        lane.key === key &&
        this.owns(lane, req, session),
    );
    this.routes.delete(key);
    lane.key = undefined;
    // Keep the confirmation deadline armed while rechecking the cookie.
    if (phase !== 'confirm' && phase !== 'display') clearTimeout(lane.timer);
    if (
      !this.live(lane) ||
      performance.now() >= lane.deadline ||
      Date.now() >= lane.expires
    ) {
      lane.close();
      denied();
    }
    return lane;
  }

  async connect(
    req: Request,
    res: Response,
    session: PluginSession,
    resource: Opening,
  ) {
    canonical(req, base + 'channel');
    requireAccess(
      !this.closed &&
        req.headers[stepHeader] === undefined &&
        req.headers[requestHeader] === undefined,
    );
    const kind = originKind(req);
    const cookie = sessionDigest(req);
    const bearer = digest(single(req, 'authorization'));
    await this.current(session, cookie);
    const login = Object.freeze({
      userId: session.userId,
      sessionId: session.sessionId,
    });
    requireAccess(!this.closed);
    // Each stream owns a live session watch. Bound these before allocating it.
    if (
      this.lanes.size >= 1024 ||
      [...this.lanes].filter((lane) => sameLogin(session, lane.peer.login))
        .length >= 16
    )
      throw new BusinessException(ErrorCode.TOO_MANY_REQUESTS);
    const stop = new AbortController();
    const signal = this.sessions.watch(
      login,
      AbortSignal.any([session.signal, stop.signal]),
    );
    requireAccess(!this.closed && !signal.aborted);
    const peer: AppPeer = Object.freeze({
      kind,
      login,
      signal,
      isDisplayed: (target: AppDisplayTarget) =>
        lane.displayed &&
        this.live(lane) &&
        isDeepStrictEqual(lane.target, target),
    });
    const lane: Lane = {
      peer,
      connection: Object.freeze({}),
      closeKey: randomUUID(),
      session,
      bearer,
      cookie,
      resource: structuredClone(resource),
      response: res,
      phase: 'resource',
      displayed: false,
      origin: single(req, 'origin'),
      deadline: 0,
      expires: 0,
      close: () => stop.abort(),
    };
    this.lanes.add(lane);
    let checking = false;
    const heartbeat = setInterval(() => {
      if (checking || !this.live(lane)) {
        lane.close();
        return;
      }
      checking = true;
      void this.current(session, cookie)
        .then(() => {
          checking = false;
          if (!this.live(lane) || !res.write('\n')) lane.close();
        })
        .catch(lane.close);
    }, 5000);
    heartbeat.unref();
    signal.addEventListener(
      'abort',
      () => {
        lane.displayed = false;
        clearInterval(heartbeat);
        clearTimeout(lane.timer);
        this.lanes.delete(lane);
        if (lane.key) this.routes.delete(lane.key);
        this.opening.delete(lane.connection);
        lane.waiting?.reject(new BusinessException(ErrorCode.FORBIDDEN));
        lane.waiting = undefined;
        lane.channel?.close();
        if (!res.destroyed && !res.writableEnded) res.end();
      },
      { once: true },
    );
    res.once('error', lane.close);
    res.once('close', lane.close);
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      this.issue(lane, 'resource', randomUUID(), 15_000);
    } catch (error) {
      lane.close();
      throw error;
    }
  }

  private business(
    req: Request,
    session: PluginSession,
    phase: 'resource' | 'ready',
  ) {
    requireAccess(req.headers.cookie === undefined);
    return this.consume(req, session, single(req, stepHeader), phase);
  }

  // Only a successful, complete write advances the original stream. A normal
  // per-request close does not terminate an otherwise live view.
  private afterReply(lane: Lane, res: Response, advance: () => void) {
    res.once('close', () => {
      if (!res.writableFinished) lane.close();
    });
    res.once('finish', () => {
      if (res.statusCode !== 200 || !this.live(lane)) {
        lane.close();
        return;
      }
      try {
        advance();
      } catch {
        lane.close();
      }
    });
  }

  async resources(
    channel: PluginAppChannel,
    req: Request,
    res: Response,
    session: PluginSession,
    installationId: string,
    body: ReadPluginResources,
  ) {
    canonical(req, `/api/agent/plugins/${installationId}/resources`);
    requireAccess(req.headers[requestHeader] === undefined);
    const lane = this.business(req, session, 'resource');
    try {
      requireAccess(
        isDeepStrictEqual(lane.resource, { installationId, ...body }),
      );
      lane.phase = 'reading';
      await this.current(session, lane.cookie);
      requireAccess(this.live(lane));
      this.opening.set(lane.connection, lane);
      const { resources, challenge, ...opened } = await channel.open(
        lane.connection,
        session,
        installationId,
        body,
      );
      requireAccess(this.live(lane) && !opened.signal.aborted);
      opened.signal.addEventListener('abort', lane.close, { once: true });
      lane.channel = opened;
      const { files: _files, ...target } = resources;
      lane.target = target;
      this.afterReply(lane, res, () =>
        this.issue(lane, 'display', challenge, 30_000),
      );
      return resources;
    } catch (error) {
      lane.close();
      if (error instanceof McpCatalogError) {
        if (error.reason === 'unavailable')
          throw new ServiceUnavailableException();
        denied();
      }
      throw error;
    }
  }

  async confirm(
    req: Request,
    res: Response,
    session: PluginSession,
    intent: AppIntent,
  ) {
    canonical(
      req,
      `/api/agent/plugins/v2/${intent.installationId}/read/app/${intent.kind}`,
    );
    const request = single(req, requestHeader);
    requireAccess(nonce.safeParse(request).success);
    const lane = this.business(req, session, 'ready');
    try {
      requireAccess(
        lane.displayed &&
          lane.challenge &&
          lane.channel &&
          !lane.waiting &&
          lane.resource.installationId === intent.installationId,
      );
      const challenge = lane.challenge;
      lane.challenge = undefined;
      this.afterReply(lane, res, () =>
        this.issue(lane, 'ready', randomUUID(), 60_000),
      );
      await new Promise<void>((resolve, reject) => {
        lane.waiting = {
          request: req,
          id: request,
          intent: structuredClone(intent),
          session,
          resolve,
          reject,
        };
        this.issue(lane, 'confirm', challenge, 5000);
      });
      session.assertLive();
      requireAccess(this.live(lane) && this.actions.has(req));
    } catch (error) {
      lane.close();
      throw error;
    }
  }

  async control(req: Request, session: PluginSession, body: Control) {
    canonical(req, base + 'control');
    requireAccess(
      req.headers[stepHeader] === undefined &&
        req.headers[requestHeader] === undefined,
    );
    if (body.kind === 'close') {
      // Independent of any held request. Revocation must not wait for a
      // remote call or the network stack to signal the stream disconnect.
      const lane = [...this.lanes].find(
        (entry) => entry.closeKey === body.closeKey,
      );
      requireAccess(
        lane &&
          this.owns(lane, req, session) &&
          sessionDigest(req) === lane.cookie,
      );
      lane.close();
      return null;
    }
    const phase = body.kind === 'activate' ? 'display' : 'confirm';
    const lane = this.consume(req, session, body.challenge, phase);
    try {
      requireAccess(sessionDigest(req) === lane.cookie);
      await this.current(session, lane.cookie);
      const channel = lane.channel;
      requireAccess(
        channel &&
          this.live(lane) &&
          Date.now() < lane.expires &&
          performance.now() < lane.deadline,
      );
      if (body.kind === 'activate') {
        requireAccess(isDeepStrictEqual(body.target, lane.target));
        lane.displayed = true;
        lane.challenge = channel.activate(body.challenge);
        this.issue(lane, 'ready', randomUUID(), 60_000);
      } else {
        const waiting = lane.waiting;
        requireAccess(
          waiting &&
            waiting.id === body.request &&
            isDeepStrictEqual(waiting.intent, body.intent),
        );
        waiting.session.assertLive();
        const { next, action } = channel.authorize(body.challenge, body.intent);
        clearTimeout(lane.timer);
        lane.phase = 'running';
        lane.challenge = next;
        this.actions.set(waiting.request, { lane, action });
        lane.waiting = undefined;
        waiting.resolve();
      }
      return null;
    } catch (error) {
      lane.close();
      throw error;
    }
  }
}

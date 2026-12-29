import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  pluginParamsSchema,
  preparePluginAppReadSchema,
  readPluginResourcesSchema,
  type PluginResources,
  type ReadPluginResources,
} from '@best/contracts';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import {
  AuthSessionLifecycle,
  type AuthLogin,
} from '../../auth/auth-session-lifecycle.js';
import type {
  AppHostAuthority,
  AppIntent,
  AppReadRequest,
  AppReadView,
} from './plugin-app-read.service.js';
import type { PluginSession } from './plugin-http.js';
import { PluginReadBindingService } from './plugin-read-binding.service.js';
import {
  PluginReadRegistry,
  type PluginReadRegistration,
} from './plugin-read-registry.js';
import type { PinnedRead } from './plugin-read-source.js';
import { conflict } from './plugin-repository.js';
import { PluginService } from './plugin.service.js';

export const PLUGIN_APP_INGRESS = Symbol('PLUGIN_APP_INGRESS');

export type AppDisplayTarget = Readonly<Omit<PluginResources, 'files'>>;

export type AppPeer = Readonly<{
  kind: 'web' | 'electron';
  login: AuthLogin;
  signal: AbortSignal;
  isDisplayed(target: AppDisplayTarget): boolean;
}>;

// The gateway owns these object identities. Neither a header nor a socket
// shared between unrelated windows is a verified first-party connection.
export interface AppHostIngress {
  accept(connection: object): AppPeer | null;
  claim(request: Request): { connection: object; action: object } | null;
}

export type AppResourceOpen = Readonly<{
  resources: PluginResources;
  challenge: string;
  signal: AbortSignal;
  activate(challenge: string): string;
  authorize(
    challenge: string,
    intent: AppIntent,
  ): { next: string; action: object };
  close(): void;
}>;

export const appIntentSchema = z.discriminatedUnion('kind', [
  pluginParamsSchema.extend({
    kind: z.literal('input'),
    body: describePluginAppReadSchema,
  }),
  pluginParamsSchema.extend({
    kind: z.literal('prepare'),
    body: preparePluginAppReadSchema,
  }),
  pluginParamsSchema.extend({
    kind: z.literal('decide'),
    body: decidePluginAppReadSchema,
  }),
]);

export type AppHostOperation = Readonly<{
  input: AppReadRequest;
  view: AppReadView;
  assertLive(): void;
  watchDisplay(pin: PinnedRead): void;
  finish(): void;
}>;

type Ticket = {
  intent: AppIntent;
  action: object;
  expires: number;
  deadline: number;
  proof?: object;
  taken: boolean;
};

type Channel = {
  view: AppReadView;
  challenge: string;
  displayed: boolean;
  timer?: NodeJS.Timeout;
  pending?: Ticket;
  display?: PluginReadRegistration;
  close: () => void;
};

function requireHost(value: unknown): asserts value {
  if (!value) throw new BusinessException(ErrorCode.FORBIDDEN);
}

function loginOf({ userId, sessionId }: PluginSession): AuthLogin {
  return Object.freeze({ userId, sessionId });
}

function timely(ticket: Ticket) {
  return Date.now() < ticket.expires && performance.now() < ticket.deadline;
}

@Injectable()
export class PluginAppChannel implements AppHostAuthority, OnModuleDestroy {
  private readonly seen = new WeakSet<object>();
  private readonly active = new Map<object, Channel>();
  private readonly proofs = new WeakMap<
    object,
    { channel: Channel; session: PluginSession }
  >();
  private readonly shutdown = new AbortController();

  constructor(
    @Inject(PluginService) private readonly plugins: PluginService,
    @Inject(PluginReadBindingService)
    private readonly bindings: PluginReadBindingService,
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
    @Inject(PLUGIN_APP_INGRESS) private readonly ingress: AppHostIngress,
    @Inject(PluginReadRegistry) private readonly registry: PluginReadRegistry,
  ) {}

  onModuleDestroy() {
    this.shutdown.abort();
  }

  async open(
    connection: object,
    session: PluginSession,
    installationId: string,
    input: ReadPluginResources,
  ): Promise<AppResourceOpen> {
    const params = pluginParamsSchema.safeParse({ installationId });
    const parsed = readPluginResourcesSchema.safeParse(input);
    if (!params.success || !parsed.success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    session.assertLive();
    requireHost(
      connection &&
        typeof connection === 'object' &&
        !this.seen.has(connection) &&
        !this.shutdown.signal.aborted,
    );
    const peer = this.ingress.accept(connection);
    const login = loginOf(session);
    requireHost(
      peer &&
        (peer.kind === 'web' || peer.kind === 'electron') &&
        isDeepStrictEqual(peer.login, login) &&
        !peer.signal.aborted,
    );
    this.seen.add(connection);
    const stop = new AbortController();
    const disconnected = peer.signal;
    const kind = peer.kind;
    const signal = this.sessions.watch(
      login,
      AbortSignal.any([disconnected, stop.signal, this.shutdown.signal]),
    );
    const body = parsed.data;
    const at = Object.freeze({
      installationId,
      expectedVersion: body.expectedVersion,
      expectedRevisionId: body.revisionId,
    });
    try {
      // Only a fresh server-side, verified resource read can open an app.
      // Its request ends normally without terminating the view's own watch.
      const loading = AbortSignal.any([signal, session.signal]);
      loading.throwIfAborted();
      const resources = await this.plugins.readPluginResources(
        { ...session, signal: loading },
        installationId,
        body,
      );
      loading.throwIfAborted();
      const access = await this.bindings.prepare(session, at, loading);
      loading.throwIfAborted();
      requireHost(
        access.sidebarView === body.viewId &&
          resources.viewId === body.viewId &&
          resources.installationId === installationId &&
          resources.userId === login.userId &&
          resources.revisionId === at.expectedRevisionId &&
          resources.version === at.expectedVersion &&
          isDeepStrictEqual(login, loginOf(session)) &&
          isDeepStrictEqual(peer.login, login),
      );
      session.assertLive();
      loading.throwIfAborted();
      const target: AppDisplayTarget = Object.freeze({
        userId: login.userId,
        installationId,
        version: at.expectedVersion,
        revisionId: at.expectedRevisionId,
        viewId: body.viewId,
        packageDigest: resources.packageDigest,
      });
      const view: AppReadView = Object.freeze({
        login,
        at,
        viewId: body.viewId,
        signal,
        isCurrent: () => {
          const channel = this.active.get(connection);
          if (
            !channel ||
            channel.view !== view ||
            !channel.displayed ||
            signal.aborted
          )
            return false;
          try {
            if (
              peer.kind === kind &&
              peer.signal === disconnected &&
              isDeepStrictEqual(peer.login, login) &&
              peer.isDisplayed(target) === true &&
              !signal.aborted
            )
              return true;
          } catch {
            // A lost host cannot prove visibility again on this channel.
          }
          channel.close();
          return false;
        },
      });
      const channel: Channel = {
        view,
        challenge: randomUUID(),
        displayed: false,
        close: () => stop.abort(),
      };
      this.active.set(connection, channel);
      signal.addEventListener(
        'abort',
        () => {
          channel.display?.unregister();
          this.active.delete(connection);
          this.clear(channel);
        },
        { once: true },
      );
      const deadline = performance.now() + 30_000;
      channel.timer = setTimeout(channel.close, 30_000);
      channel.timer.unref();
      return Object.freeze({
        resources,
        challenge: channel.challenge,
        signal,
        close: channel.close,
        activate: (challenge: string) => {
          requireHost(
            !channel.displayed &&
              !signal.aborted &&
              performance.now() < deadline &&
              channel.challenge === challenge,
          );
          channel.displayed = true;
          clearTimeout(channel.timer);
          requireHost(view.isCurrent());
          channel.challenge = randomUUID();
          return channel.challenge;
        },
        authorize: (challenge: string, intent: AppIntent) =>
          this.authorize(channel, challenge, intent),
      });
    } catch (error) {
      stop.abort();
      throw error;
    }
  }

  private clear(channel: Channel) {
    clearTimeout(channel.timer);
    if (channel.pending?.proof) this.proofs.delete(channel.pending.proof);
    channel.pending = undefined;
  }

  private authorize(channel: Channel, challenge: string, input: AppIntent) {
    const { view } = channel;
    requireHost(view.isCurrent() && channel.challenge === challenge);
    if (channel.pending) conflict();
    const parsed = appIntentSchema.safeParse(input);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const intent = parsed.data;
    requireHost(intent.installationId === view.at.installationId);
    if (intent.kind === 'input') {
      const { viewId, expectedVersion, expectedRevisionId } = intent.body;
      requireHost(
        view.viewId === viewId &&
          view.at.expectedVersion === expectedVersion &&
          view.at.expectedRevisionId === expectedRevisionId,
      );
    }
    const action = Object.freeze({});
    channel.pending = {
      action,
      intent,
      expires: Date.now() + 5000,
      deadline: performance.now() + 5000,
      taken: false,
    };
    channel.challenge = randomUUID();
    channel.timer = setTimeout(channel.close, 5000);
    channel.timer.unref();
    return { next: channel.challenge, action };
  }

  begin(
    request: Request,
    session: PluginSession,
    intent: AppIntent,
  ): AppHostOperation {
    const route = `/api/agent/plugins/v2/${intent.installationId}/read/app/${intent.kind}`;
    if (
      request.method !== 'POST' ||
      request.originalUrl !== route ||
      request.headersDistinct['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(
        request.headers['content-type'] ?? '',
      ) ||
      request.headers['content-encoding'] !== undefined ||
      request.headers['content-transfer-encoding'] !== undefined
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const claim = this.ingress.claim(request);
    const channel = claim && this.active.get(claim.connection);
    const ticket = channel?.pending;
    requireHost(
      claim &&
        channel &&
        ticket &&
        ticket.action === claim.action &&
        !ticket.proof,
    );
    const { view } = channel;
    const proof = Object.freeze({});
    ticket.proof = proof;
    const assertLive = () => {
      session.assertLive();
      requireHost(
        !session.signal.aborted &&
          channel.pending === ticket &&
          view.isCurrent() &&
          isDeepStrictEqual(loginOf(session), view.login),
      );
    };
    try {
      assertLive();
      requireHost(timely(ticket) && isDeepStrictEqual(ticket.intent, intent));
      this.proofs.set(proof, { channel, session });
      return {
        input: {
          session,
          installationId: intent.installationId,
          proof,
        },
        view,
        assertLive: () => {
          assertLive();
          requireHost(ticket.taken);
        },
        // App9 unregisters after it sends the result. Keep only the original
        // pin while this host can still display it. Never retain the output.
        watchDisplay: (pin: PinnedRead) => {
          assertLive();
          requireHost(
            ticket.taken &&
              intent.kind === 'input' &&
              pin.at.userId === view.login.userId &&
              pin.at.installationId === view.at.installationId &&
              pin.at.revisionId === view.at.expectedRevisionId &&
              pin.at.version === view.at.expectedVersion &&
              pin.linkId === intent.body.link.linkId &&
              pin.ref === intent.body.link.ref &&
              pin.toolId === intent.body.link.toolId &&
              pin.revision === intent.body.link.revision,
          );
          const next = this.registry.register(view.login, pin, view.signal);
          next.signal.addEventListener('abort', channel.close, { once: true });
          channel.display?.unregister();
          channel.display = next;
          next.assertLive();
        },
        finish: () => {
          if (channel.pending === ticket) this.clear(channel);
        },
      };
    } catch (error) {
      channel.close();
      throw error;
    }
  }

  take(proof: object, login: AuthLogin, intent: AppIntent): AppReadView | null {
    const record = this.proofs.get(proof);
    this.proofs.delete(proof);
    if (!record) return null;
    const { channel, session } = record;
    const ticket = channel.pending;
    if (!ticket || ticket.proof !== proof || ticket.taken) return null;
    ticket.taken = true;
    clearTimeout(channel.timer);
    if (
      !timely(ticket) ||
      session.signal.aborted ||
      !isDeepStrictEqual(loginOf(session), login) ||
      !channel.view.isCurrent() ||
      !isDeepStrictEqual(channel.view.login, login) ||
      !isDeepStrictEqual(ticket.intent, intent)
    ) {
      channel.close();
      return null;
    }
    return channel.view;
  }
}

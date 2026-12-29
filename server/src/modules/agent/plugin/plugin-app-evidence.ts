import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  DecidePluginAppRead,
  McpResult,
  PluginAppInvocation,
  PluginReadAt,
  PluginReadLink,
} from '@best/contracts';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { allow, hash } from '../mcp/catalog/catalog-policy.js';
import type {
  PluginReadAccess,
  CurrentPluginTool,
} from './plugin-read-binding.service.js';
import type { PluginReadRegistration } from './plugin-read-registry.js';
import type {
  PinnedRead,
  ScopedRead,
  SourceEvidence,
} from './plugin-read-source.js';
import { conflict, type Tx } from './plugin-repository.js';

export type AppReadView = Readonly<{
  login: AuthLogin;
  at: PluginReadAt;
  viewId: string;
  signal: AbortSignal;
  isCurrent(): boolean;
}>;

// The view lifetime survives a successful form response. Each HTTP operation
// separately contributes its own (shorter) request signal.
const WORK_MS = 10_000;
const WAIT_MS = 30_000;
type Phase =
  | 'opening'
  | 'editing'
  | 'preparing'
  | 'waiting'
  | 'deciding'
  | 'running'
  | 'returned';

export class AppReadAttempt {
  readonly requestId = randomUUID();
  readonly login: AuthLogin;
  readonly at: PluginReadAt;
  readonly viewId: string;
  readonly stop = new AbortController();
  private readonly lifetime: AbortSignal;
  private timer?: NodeJS.Timeout;
  private phase: Phase = 'opening';
  private budget = WORK_MS;
  private deadline = 0;
  private expires = 0;
  private registration?: PluginReadRegistration;
  private pending?: { approvalId: string; invocation: PluginAppInvocation };
  private decision?: DecidePluginAppRead;
  private decisionExpiry = 0;
  private decisionDeadline = 0;
  private outputHash?: string;

  constructor(
    readonly view: AppReadView,
    readonly instanceId: string,
    readonly link: PluginReadLink,
  ) {
    this.login = Object.freeze({ ...view.login });
    this.at = Object.freeze({ ...view.at });
    this.lifetime = view.signal;
    this.viewId = view.viewId;
    this.lifetime.addEventListener('abort', () => this.close(), {
      once: true,
      signal: this.stop.signal,
    });
    this.arm(this.budget);
  }

  private arm(ms: number) {
    clearTimeout(this.timer);
    this.deadline = performance.now() + ms;
    this.expires = Date.now() + Math.floor(ms);
    this.timer = setTimeout(() => this.close(), ms);
    this.timer.unref();
  }

  close() {
    clearTimeout(this.timer);
    this.registration?.unregister();
    this.pending = undefined;
    this.decision = undefined;
    this.outputHash = undefined;
    this.stop.abort();
  }

  live() {
    this.stop.signal.throwIfAborted();
    const view = this.view;
    if (
      performance.now() >= this.deadline ||
      Date.now() >= this.expires ||
      view.signal !== this.lifetime ||
      this.lifetime.aborted ||
      !isDeepStrictEqual(this.login, view.login) ||
      !isDeepStrictEqual(this.at, view.at) ||
      view.viewId !== this.viewId ||
      view.isCurrent() !== true
    ) {
      this.close();
    }
    this.stop.signal.throwIfAborted();
    this.registration?.assertLive();
  }

  register(registration: PluginReadRegistration) {
    allow(!this.registration && this.phase === 'opening');
    this.registration = registration;
    registration.signal.addEventListener('abort', () => this.close(), {
      once: true,
      signal: this.stop.signal,
    });
    this.live();
  }

  get pin() {
    allow(this.registration);
    return this.registration.pin;
  }

  // Atomically leave a waiting phase before the first await. Duplicate
  // requests must not cancel the operation that won the race.
  resume(phase: 'editing' | 'waiting') {
    this.live();
    if (this.phase !== phase) conflict();
    this.phase = phase === 'editing' ? 'preparing' : 'deciding';
    this.arm(this.budget);
  }

  wait(phase: 'editing' | 'waiting') {
    this.live();
    allow(
      phase === 'editing'
        ? this.phase === 'opening'
        : this.phase === 'preparing' && this.pending,
    );
    this.budget = this.deadline - performance.now();
    allow(this.budget > 0);
    this.phase = phase;
    this.arm(WAIT_MS);
    return new Date(this.expires).toISOString();
  }

  preview(invocation: PluginAppInvocation) {
    allow(!this.pending && this.phase === 'preparing');
    const approvalId = randomUUID();
    this.pending = { approvalId, invocation: structuredClone(invocation) };
    return approvalId;
  }

  claim(decision: DecidePluginAppRead) {
    this.live();
    const entry = this.pending;
    if (
      !entry ||
      decision.requestId !== this.requestId ||
      entry.approvalId !== decision.approvalId ||
      entry.invocation.callId !== decision.callId
    )
      conflict();
    const { expires, deadline } = this;
    this.resume('waiting');
    // Only the winner may store the original approval deadlines.
    this.decisionExpiry = expires;
    this.decisionDeadline = deadline;
    this.decision = structuredClone(decision);
    return structuredClone(entry.invocation);
  }

  approve(decision: DecidePluginAppRead) {
    this.live();
    allow(
      this.phase === 'deciding' &&
        isDeepStrictEqual(this.decision, decision) &&
        this.decisionExpiry > Date.now() &&
        this.decisionDeadline > performance.now() &&
        decision.decision === 'allow' &&
        decision.phase === 'invoke' &&
        decision.requestId === this.requestId &&
        this.pending?.approvalId === decision.approvalId &&
        this.pending.invocation.callId === decision.callId,
    );
    this.phase = 'running';
  }

  received(result: McpResult) {
    this.live();
    allow(this.phase === 'running' && result.callId === this.decision?.callId);
    this.outputHash = hash([result.output]);
    this.phase = 'returned';
  }

  scope(pin: PinnedRead): ScopedRead {
    const { at, linkId, ref } = pin;
    const invocation = this.pending?.invocation;
    return {
      login: this.login,
      pin,
      use: {
        kind: 'app',
        instanceId: this.instanceId,
        viewId: this.viewId,
        requestId: this.requestId,
      },
      origin: {
        kind: 'plugin',
        installationId: at.installationId,
        revisionId: at.revisionId,
        linkId,
        ref,
      },
      ...(invocation && {
        call: {
          callId: invocation.callId,
          argumentsHash: hash([invocation.arguments]),
          ...(this.outputHash && { outputHash: this.outputHash }),
        },
      }),
    };
  }

  async current(tx: Tx, access: PluginReadAccess): Promise<CurrentPluginTool> {
    this.live();
    allow(access.sidebarView === this.viewId);
    const loaded = await access.current(tx, this.link);
    this.live();
    allow(
      loaded && (!this.registration || isDeepStrictEqual(loaded.pin, this.pin)),
    );
    return loaded;
  }

  // Reconstruct from the owned view, original decision and locked link.
  // Never copy any part of the scope being checked into the evidence.
  async evidence(tx: Tx, access: PluginReadAccess): Promise<SourceEvidence> {
    const { pin } = await this.current(tx, access);
    return {
      scope: this.scope(pin),
      stage: this.outputHash
        ? 'returned'
        : this.phase === 'running'
          ? 'invoked'
          : 'selected',
      validUntil: this.expires,
    };
  }
}

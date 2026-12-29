import { randomUUID } from 'node:crypto';
import {
  mcpFailureSchema,
  mcpResultSchema,
  type McpFailure,
  type McpInvocation,
  type McpResult,
} from '@best/contracts';
import { z } from 'zod';
import { CLOUD_TOOL_LIMITS } from '@best/contracts';
import { id, requireDevice } from './channel.js';

type Phase = 'invoke' | 'release';
export type DeviceApprovalHooks = {
  running(signal: AbortSignal): Promise<void>;
  waiting(phase: Phase, active: boolean): void;
};
const stage = z.tuple([
  id,
  id,
  z.enum(['invoke', 'release']),
  z.enum(['wait', 'resume', 'approved']),
  z.int(),
]);
const reply = z.tuple([id, mcpResultSchema.or(mcpFailureSchema)]);
type Outcome = McpResult | McpFailure;

// Each phase has its own challenge. Only the peer receiving the final
// confirmation can attach the last challenge to an approved result.
export class ApprovalCall {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly hard = Date.now() + CLOUD_TOOL_LIMITS.timeoutMs + 60_000;
  private remaining: number = CLOUD_TOOL_LIMITS.timeoutMs;
  private due = 0;
  private timer?: NodeJS.Timeout;
  private state:
    'start' | 'waiting' | 'reviewed' | 'checking' | 'released' | 'done' =
    'start';
  private phase: Phase = 'invoke';
  private challenge: string = randomUUID();
  private last = 0;
  private decisionExpiry = 0;
  private finish?: (result: Outcome) => void;
  private timedOut = false;

  constructor(
    readonly callId: string,
    parent: AbortSignal,
    private readonly hooks: DeviceApprovalHooks,
    private readonly allowed: (signal: AbortSignal) => Promise<boolean>,
    private readonly send: (...args: unknown[]) => void,
  ) {
    this.signal = AbortSignal.any([parent, this.controller.signal]);
    this.arm(this.remaining);
  }

  private arm(ms: number) {
    clearTimeout(this.timer);
    this.due = performance.now() + ms;
    this.timer = setTimeout(
      () => this.expire(),
      Math.max(0, Math.ceil(Math.min(ms, this.hard - Date.now()))),
    );
  }
  private expire() {
    this.timedOut = true;
    this.controller.abort();
  }
  private check() {
    if (performance.now() >= this.due || Date.now() >= this.hard) this.expire();
    this.signal.throwIfAborted();
  }
  private fail(reason: McpFailure['reason']): McpFailure {
    return { callId: this.callId, reason };
  }
  private leave() {
    if (this.state !== 'waiting') return;
    this.state = 'reviewed';
    this.arm(this.remaining);
    this.hooks.waiting(this.phase, false);
  }
  private cancel = () => {
    this.finish?.(this.fail(this.timedOut ? 'timeout' : 'cancelled'));
    this.send('cancel', { callId: this.callId });
  };
  private stop(reason: McpFailure['reason']) {
    this.finish?.(this.fail(reason));
    this.controller.abort();
  }
  private async confirm() {
    try {
      this.check();
      if (!(await this.allowed(this.signal))) return this.stop('denied');
      this.check();
      if (Date.now() >= this.decisionExpiry) return this.stop('timeout');
      if (this.phase === 'invoke') {
        const checkpoint = this.hooks.running(this.signal);
        requireDevice(checkpoint && typeof checkpoint.then === 'function');
        await checkpoint;
        this.check();
        if (!(await this.allowed(this.signal))) return this.stop('denied');
      }
      this.check();
      const expires = Math.min(
        this.decisionExpiry,
        this.hard,
        Date.now() + Math.floor(this.due - performance.now()),
      );
      if (expires <= Date.now()) return this.stop('timeout');
      const current = this.challenge;
      this.challenge = randomUUID();
      const phase = this.phase;
      this.state = phase === 'invoke' ? 'start' : 'released';
      this.phase = 'release';
      this.send('confirmed', [
        this.callId,
        current,
        phase,
        this.challenge,
        expires,
      ]);
    } catch {
      if (!this.signal.aborted) this.stop('unavailable');
    }
  }

  accept(kind: 'stage' | 'reply', raw: unknown) {
    if (this.signal.aborted) return;
    this.check();
    if (kind === 'reply') {
      const [challenge, outcome] = reply.parse(raw);
      requireDevice(
        outcome.callId === this.callId &&
          challenge === this.challenge &&
          this.state !== 'done' &&
          this.state !== 'waiting' &&
          ('reason' in outcome ||
            (this.state === 'released' && Date.now() < this.decisionExpiry)),
      );
      this.state = 'done';
      this.finish?.(outcome);
      return;
    }
    const [call, challenge, phase, step, stamp] = stage.parse(raw);
    const now = Date.now();
    requireDevice(
      call === this.callId &&
        challenge === this.challenge &&
        phase === this.phase &&
        stamp >= this.last &&
        Math.abs(now - stamp) <= 2000,
    );
    this.last = stamp;
    if (step === 'wait') {
      requireDevice(this.state === 'start');
      this.remaining = this.due - performance.now();
      this.state = 'waiting';
      this.decisionExpiry = Math.min(this.hard, stamp + 30_000, now + 30_000);
      this.arm(this.decisionExpiry - now);
      this.hooks.waiting(phase, true);
    } else if (step === 'resume') {
      requireDevice(this.state === 'waiting');
      this.leave();
    } else {
      requireDevice(this.state === 'reviewed');
      this.state = 'checking';
      void this.confirm();
    }
  }

  async run(request: McpInvocation): Promise<Outcome> {
    let result: Outcome;
    try {
      this.check();
      if (!(await this.allowed(this.signal))) {
        this.check();
        return this.fail('denied');
      }
      this.check();
      result = await new Promise<Outcome>((resolve) => {
        this.finish = resolve;
        this.signal.addEventListener('abort', this.cancel, { once: true });
        this.send('invoke', request, this.hard, this.challenge);
      });
      if ('reason' in result) return result;
      this.check();
      if (!(await this.allowed(this.signal))) {
        this.check();
        return this.fail('denied');
      }
      this.check();
      return result;
    } catch {
      return this.fail(
        this.timedOut
          ? 'timeout'
          : this.signal.aborted
            ? 'cancelled'
            : 'unavailable',
      );
    } finally {
      this.signal.removeEventListener('abort', this.cancel);
      this.finish = undefined;
      const aborted = this.signal.aborted;
      this.controller.abort();
      try {
        if (aborted) {
          // The outer deadline may already have rejected further changes.
          try {
            this.leave();
          } catch {
            /* already terminal */
          }
        } else this.leave();
      } finally {
        clearTimeout(this.timer);
      }
    }
  }
}

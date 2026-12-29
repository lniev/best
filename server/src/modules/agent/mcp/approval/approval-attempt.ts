import { randomUUID } from 'node:crypto';
import {
  CLOUD_TOOL_LIMITS,
  mcpApprovalPreviewSchema,
  type McpApprovalPreview,
  type McpApprovalPreviewV2,
  type McpDecision,
  type McpFailure,
  type McpInvocation,
  type McpResult,
} from '@best/contracts';
import { McpClientError } from '@best/mcp-client';
import { waitForOperation } from '../../runtime/wait-for-operation.js';

export type ApprovalLogin = Readonly<{ userId: number; sessionId: string }>;
type Details = McpInvocation &
  Pick<
    McpApprovalPreview,
    | 'service'
    | 'name'
    | 'origin'
    | 'hasCredential'
    | 'modelId'
    | 'modelName'
    | 'source'
  >;
type Check = (signal: AbortSignal) => Promise<void>;
type Pending<T> = {
  preview: T;
  check: Check;
  resolve: () => void;
};

const WORK_MS: number = CLOUD_TOOL_LIMITS.timeoutMs;
export const DECISION_MS = 30_000;

// One private continuation per attempt. Approval time never replenishes the
// remaining work budget. The parent signal stays attached during both waits.
export class ApprovalWait<T extends McpApprovalPreviewV2> {
  readonly signal: AbortSignal;
  connectionId?: string;
  private readonly stop = new AbortController();
  private timer: ReturnType<typeof setTimeout>;
  private deadline: number;
  private pending?: Pending<T>;
  private remaining = WORK_MS;
  private readonly total = performance.now() + WORK_MS + 2 * DECISION_MS;

  constructor(
    readonly login: ApprovalLogin,
    parent: AbortSignal,
    private readonly waiting?: (
      phase: 'invoke' | 'release',
      active: boolean,
    ) => void,
    private readonly autoForEnabledTool = false,
  ) {
    this.signal = AbortSignal.any([parent, this.stop.signal]);
    this.arm(WORK_MS);
  }

  belongsTo(login: ApprovalLogin) {
    return (
      this.login.userId === login.userId &&
      this.login.sessionId === login.sessionId
    );
  }

  cancel(reason: McpFailure['reason'] = 'cancelled') {
    clearTimeout(this.timer);
    this.pending = undefined;
    this.stop.abort(new McpClientError(reason));
  }

  private arm(ms: number) {
    clearTimeout(this.timer);
    const now = performance.now();
    this.deadline = Math.min(this.total, now + ms);
    this.timer = setTimeout(() => this.cancel('timeout'), this.deadline - now);
  }

  assertLive() {
    if (
      performance.now() >= this.deadline ||
      (this.pending && Date.parse(this.pending.preview.expiresAt) <= Date.now())
    )
      this.cancel('timeout');
    this.signal.throwIfAborted();
  }

  async wait(preview: T, check: Check) {
    this.assertLive();
    if (this.autoForEnabledTool) {
      // Internal chat calls of enabled MCP tools need no human decision, but
      // every liveness, expiry, grant and cancellation check still applies.
      this.waiting?.(preview.phase, true);
      try {
        await waitForOperation(this.signal, () => check(this.signal));
        this.assertLive();
        if (Date.parse(preview.expiresAt) <= Date.now())
          this.cancel('timeout');
        this.signal.throwIfAborted();
      } finally {
        this.waiting?.(preview.phase, false);
      }
      return;
    }
    this.remaining = this.deadline - performance.now();
    this.arm(DECISION_MS);
    const interval = setInterval(() => {
      void this.current();
    }, 2000);
    try {
      this.waiting?.(preview.phase, true);
      await waitForOperation(
        this.signal,
        () =>
          new Promise<void>((resolve) => {
            this.pending = { preview, check, resolve };
          }),
      );
    } finally {
      clearInterval(interval);
      this.pending = undefined;
      this.waiting?.(preview.phase, false);
    }
    this.assertLive();
  }

  private async current() {
    const entry = this.pending;
    if (!entry) return;
    try {
      this.assertLive();
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(2000)]);
      await waitForOperation(signal, () => entry.check(signal));
      this.assertLive();
      if (this.pending === entry) return entry;
    } catch {
      if (this.pending === entry) this.cancel('denied');
    }
  }

  async checkedPreview() {
    const entry = await this.current();
    // A sibling check may still be waiting when this one completes. Expose
    // the payload only if this exact phase is still pending at collection.
    return () => {
      if (!entry || this.pending !== entry || this.signal.aborted) return;
      if (
        performance.now() >= this.deadline ||
        Date.parse(entry.preview.expiresAt) <= Date.now()
      ) {
        this.cancel('timeout');
        return;
      }
      return structuredClone(entry.preview);
    };
  }

  async decide(input: McpDecision, assertIssuer?: () => void) {
    const preview = this.pending?.preview;
    if (
      !preview ||
      preview.approvalId !== input.approvalId ||
      preview.callId !== input.callId ||
      preview.phase !== input.phase
    )
      return false;
    const entry = await this.current();
    // Do not yield between checking the live object and consuming it.
    if (!entry || this.pending !== entry || this.signal.aborted) return false;
    assertIssuer?.();
    if (
      performance.now() >= this.deadline ||
      Date.parse(preview.expiresAt) <= Date.now()
    ) {
      this.cancel('timeout');
      return false;
    }
    this.pending = undefined;
    if (input.decision === 'allow') {
      this.arm(this.remaining);
      entry.resolve();
    } else this.cancel('denied');
    return true;
  }
}

export class ApprovalAttempt extends ApprovalWait<McpApprovalPreview> {
  async confirm(details: Details, check: Check, result?: McpResult) {
    this.assertLive();
    const preview = mcpApprovalPreviewSchema.parse({
      ...details,
      approvalId: randomUUID(),
      expiresAt: new Date(Date.now() + DECISION_MS).toISOString(),
      ...(result
        ? { phase: 'release', output: result.output }
        : { phase: 'invoke' }),
    });
    await this.wait(preview, check);
  }
}

import type { CloudJob, CloudJobStore } from './cloud-job-store.js';

const HEARTBEAT_MS = 3000;

// Serialize the handoff, execution boundaries, heartbeats and final release.
function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(step: () => T | Promise<T>): Promise<T> => {
    const run = tail.then(step, step);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export class CloudLease {
  private readonly chain = createQueue();
  private persisted = false;
  private paused = false;
  private stopping = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closeTask: Promise<void> | undefined;

  constructor(
    private readonly store: CloudJobStore,
    readonly job: CloudJob,
    private readonly upstream: AbortController,
    recovered = false,
  ) {
    if (recovered) {
      this.persisted = true;
      this.startHeartbeat();
    }
  }

  get persistent(): boolean {
    return this.persisted;
  }

  get suspended(): boolean {
    return this.paused;
  }

  async persist(detach: () => boolean): Promise<boolean> {
    return this.chain(async () => {
      if (
        this.paused ||
        this.closed ||
        this.stopping ||
        this.upstream.signal.aborted
      )
        return false;
      if (this.persisted) return true;
      let created: boolean;
      try {
        created = await this.store.create({ ...this.job });
      } catch {
        return false;
      }
      if (!created) return false;
      let detached = false;
      try {
        detached = detach() === true;
      } catch {
        detached = false;
      }
      if (!detached) {
        await this.store.remove(this.job).catch(() => undefined);
        return false;
      }
      this.persisted = true;
      if (!this.closed) this.startHeartbeat();
      return true;
    });
  }

  stop(): Promise<boolean> {
    return this.chain(async () => {
      if (this.closed || this.stopping) return false;
      if (this.persisted) {
        const { userId, sessionId, conversationId, assistantId } = this.job;
        const accepted = await this.store
          .stop({ userId, sessionId }, conversationId, assistantId)
          .catch(() => false);
        if (!accepted) return false;
      }
      this.cancelHeartbeat();
      this.stopping = true;
      this.upstream.abort();
      return true;
    });
  }

  pause(): void {
    this.cancelHeartbeat();
    if (!this.persisted || this.paused) return;
    this.paused = true;
    this.upstream.abort();
  }

  beforeModel = async (
    calls: number,
    budget: { tokens: number; bytes: number },
  ): Promise<void> => {
    await this.enter('model', calls, budget);
  };

  beforeTools = async (): Promise<void> => {
    await this.enter('tools', this.job.calls, {
      tokens: this.job.tokens,
      bytes: this.job.bytes,
    });
  };

  close(): Promise<void> {
    this.closed = true;
    this.cancelHeartbeat();
    if (!this.closeTask) this.closeTask = this.chain(() => this.finish());
    return this.closeTask;
  }

  private enter(
    phase: 'model' | 'tools',
    calls: number,
    budget: { tokens: number; bytes: number },
  ): Promise<void> {
    return this.chain(async () => {
      if (this.paused || this.stopping || this.closed)
        throw new Error('Cloud turn lease unavailable');
      this.upstream.signal.throwIfAborted();
      const progress = { phase, calls, ...budget };
      if (
        this.persisted &&
        !(await this.store
          .save({ ...this.job, ...progress })
          .catch(() => false))
      ) {
        this.pause();
        throw new Error('Cloud turn lease unavailable');
      }
      Object.assign(this.job, progress);
    });
  }

  private cancelHeartbeat(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private startHeartbeat(): void {
    if (this.closed || this.paused || this.stopping || !this.persisted) return;
    this.timer = setTimeout(() => {
      void this.chain(async () => {
        if (this.closed || this.paused || this.stopping) return;
        const state = await this.store.heartbeat(this.job).catch(() => 'lost');
        if (state === 'active') this.startHeartbeat();
        else if (state === 'stop') {
          this.stopping = true;
          this.upstream.abort();
        } else this.pause();
      });
    }, HEARTBEAT_MS);
    this.timer.unref?.();
  }

  private async finish(): Promise<void> {
    if (!this.persisted) return;
    try {
      if (this.paused && !this.stopping) {
        await this.store.release({ ...this.job });
        return;
      }
      await this.store.terminate({ ...this.job }, 'failed');
    } catch {
      // Writers are already finished; nothing else may surface from close().
    }
  }
}

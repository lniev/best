import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ChatService } from './chat.service.js';
import { CloudJobStore, type CloudJob } from './cloud-job-store.js';

const POLL_INTERVAL_MS = 3_000;
const MAX_CONCURRENCY = 4;
const MAX_ATTEMPTS = 5;

/**
 * Periodically claims expired cloud turn jobs and resumes them in this
 * process. One-way dependency on ChatService only.
 */
@Injectable()
export class CloudRecoveryService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CloudRecoveryService.name);
  private readonly active = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private closing = false;
  private tickRunning = false;
  private failing = false;

  constructor(
    private readonly store: CloudJobStore,
    private readonly chat: ChatService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.closing || this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.closing = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (this.closing || this.tickRunning) return;
    this.tickRunning = true;
    try {
      while (!this.closing && this.active.size < MAX_CONCURRENCY) {
        let job: CloudJob | undefined;
        try {
          job = await this.store.claim();
          this.failing = false;
        } catch {
          this.logStoreFailure();
          return;
        }
        if (!job) return;
        if (this.closing) {
          await this.safeRelease(job);
          return;
        }
        this.start(job);
      }
    } finally {
      this.tickRunning = false;
    }
  }

  private start(job: CloudJob): void {
    const task = this.process(job)
      .catch(() => undefined)
      .finally(() => {
        this.active.delete(task);
      });
    this.active.add(task);
  }

  private async process(job: CloudJob): Promise<void> {
    if (this.closing) {
      await this.safeRelease(job);
      return;
    }

    const terminal = this.terminalStatus(job);
    if (terminal) {
      // Never replay a job that was stopped, expired, exhausted, or already
      // in a non-deterministic tool phase.
      await this.safeTerminate(job, terminal);
      return;
    }

    try {
      await this.chat.recover(job);
    } catch {
      if (this.closing) {
        await this.safeRelease(job);
      } else {
        await this.safeTerminate(job, job.stopRequested ? 'stopped' : 'failed');
      }
    }
  }

  private terminalStatus(job: CloudJob): 'stopped' | 'failed' | undefined {
    if (job.stopRequested) return 'stopped';
    if (job.phase === 'tools') return 'failed';
    if (job.attempts > MAX_ATTEMPTS) return 'failed';
    const deadline =
      job.deadlineAt instanceof Date
        ? job.deadlineAt.getTime()
        : new Date(job.deadlineAt).getTime();
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return 'failed';
    return undefined;
  }

  private async safeTerminate(
    job: CloudJob,
    status: 'stopped' | 'failed',
  ): Promise<void> {
    try {
      await this.store.terminate(job, status);
    } catch {
      this.logStoreFailure();
    }
  }

  private async safeRelease(job: CloudJob): Promise<void> {
    try {
      await this.store.release(job);
    } catch {
      this.logStoreFailure();
    }
  }

  private logStoreFailure(): void {
    if (this.closing || this.failing) return;
    this.failing = true;
    // Redacted: never log the underlying error, which may carry job/user data.
    this.logger.warn('Cloud job store is temporarily unavailable');
  }
}

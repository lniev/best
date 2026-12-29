import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { AutomationQueue } from './queue.service.js';

@Injectable()
export class AutomationScheduler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(AutomationScheduler.name);
  private readonly active = new Set<Promise<void>>();
  private readonly stop = new AbortController();
  private polling = false;
  private offline = false;
  private timer?: NodeJS.Timeout;
  constructor(private readonly queue: AutomationQueue) {}
  onApplicationBootstrap() {
    this.wake();
    this.timer = setInterval(() => this.wake(), 10000);
    this.timer.unref?.();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
    this.stop.abort();
  }
  wake() {
    if (!this.polling && !this.stop.signal.aborted) void this.poll();
  }
  private async poll() {
    this.polling = true;
    try {
      await this.queue.recover();
      await this.queue.plan();
      this.offline = false;
      while (!this.stop.signal.aborted && this.active.size < 3) {
        const job = await this.queue.claim();
        if (!job) break;
        const work = this.queue
          .execute(job, this.stop.signal)
          .catch(() => this.logger.warn('订阅任务未完成提交，等待租约恢复'))
          .finally(() => this.active.delete(work));
        this.active.add(work);
      }
    } catch {
      if (!this.offline)
        this.logger.warn('订阅队列暂不可用，将在下次轮询时重试');
      this.offline = true;
    } finally {
      this.polling = false;
    }
  }
}

import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  automationSpecSchema,
  automationResultSchema,
  ErrorCode,
  type AutomationDeviceCommand,
  type AutomationLease,
  type AutomationResult,
} from '@best/contracts';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { AutomationEngine } from './engine.service.js';
import { queuedRun, resultOf } from './automation.service.js';
import { expired, leaseExpiry, nextRun } from './schedule.js';

type Claim = AutomationLease & { userId: number };
const terminal = { leaseToken: null, leaseUntil: null };
const stale = () => new BusinessException(ErrorCode.CONFLICT);

@Injectable()
export class AutomationQueue {
  constructor(
    private readonly db: PrismaService,
    private readonly engine: AutomationEngine,
  ) {}

  // 在同一个锁内推进计划与入队，避免多实例投递和重启时漏发。
  async plan(now = new Date()) {
    await this.db.$transaction(
      async (tx) => {
        const due = await tx.$queryRaw<{ id: string }[]>`
       SELECT s.id FROM subscriptions s JOIN users u ON u.id=s.user_id
       WHERE s.enabled AND s.deleted_at IS NULL AND u.is_active AND s.next_run_at <= ${now}
       ORDER BY s.next_run_at,s.id LIMIT 32 FOR UPDATE OF s SKIP LOCKED`;
        if (!due.length) return;
        const rows = await tx.subscription.findMany({
          where: { id: { in: due.map((r) => r.id) } },
        });
        for (const row of rows) {
          const spec = automationSpecSchema.parse(row.spec);
          const at = row.nextRunAt!;
          const late = at < expired(now) && !spec.catchUp;
          // 长期离线仅保留一期待补跑，避免上线后连续启动旧任务。
          const pending = await tx.subscriptionRun.findFirst({
            where: {
              subscriptionId: row.id,
              status: { in: ['queued', 'running'] },
            },
            select: { id: true },
          });
          await tx.subscriptionRun.createMany({
            data: [
              {
                ...queuedRun(row, at.toISOString(), at),
                ...((late || pending) && {
                  status: 'skipped',
                  finishedAt: now,
                  error: late
                    ? '已错过执行时间，按设置跳过'
                    : '上一期尚未结束，跳过本期',
                }),
              },
            ],
            skipDuplicates: true,
          });
          await tx.subscription.update({
            where: { id: row.id },
            data: { nextRunAt: nextRun(spec, now) },
          });
        }
      },
      { timeout: 15000 },
    );
  }

  async recover(now = new Date()) {
    // 本机进程和远程工具可能已发生调用。断租后只有纯云端生成允许重领一次。
    await this.db.$transaction([
      this.db
        .$executeRaw`UPDATE subscription_runs SET status='failed', finished_at=${now},
       lease_until=NULL, lease_token=NULL, error='执行中断或设备离线，请检查后再运行'
       WHERE status='running' AND lease_until<=${now} AND
       (executor='desktop' OR attempts>=2 OR spec ? 'mcp')`,
      this.db
        .$executeRaw`UPDATE subscription_runs SET status='queued',lease_until=NULL,lease_token=NULL
       WHERE status='running' AND lease_until<=${now} AND executor='cloud' AND attempts<2 AND NOT(spec ? 'mcp')`,
      this.db.subscriptionRun.updateMany({
        where: {
          status: 'queued',
          executor: 'desktop',
          scheduledAt: { lt: expired(now) },
          manual: false,
          spec: { path: ['catchUp'], equals: false },
        },
        data: {
          status: 'skipped',
          finishedAt: now,
          error: '设备未及时上线，按设置跳过',
        },
      }),
    ]);
  }

  async claim(device?: {
    userId: number;
    deviceId: string;
  }): Promise<Claim | null> {
    const now = new Date();
    const scope = device
      ? Prisma.sql`r.executor='desktop' AND s.user_id=${device.userId} AND r.device_id=${device.deviceId}::uuid
     AND (r.manual OR r.scheduled_at >= ${expired(now)} OR (r.spec->>'catchUp')::boolean)`
      : Prisma.sql`r.executor='cloud'`;
    const [job] = await this.db.$queryRaw<Claim[]>`
      WITH candidate AS (
        SELECT r.id,s.user_id FROM subscription_runs r
        JOIN subscriptions s ON s.id=r.subscription_id JOIN users u ON u.id=s.user_id
        WHERE r.status='queued' AND u.is_active AND s.deleted_at IS NULL AND (s.enabled OR r.manual)
          AND ${scope}
        ORDER BY r.scheduled_at,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE subscription_runs SET status='running',lease_token=${randomUUID()}::uuid,lease_until=${leaseExpiry(now)},attempts=attempts+1
      FROM candidate WHERE subscription_runs.id=candidate.id
      RETURNING subscription_runs.id, subscription_id AS "subscriptionId", candidate.user_id AS "userId", lease_token AS token,spec`;
    return job ? { ...job, spec: automationSpecSchema.parse(job.spec) } : null;
  }
  private async finish(
    job: Claim,
    result?: AutomationResult,
    error?: string,
    signal: AbortSignal = new AbortController().signal,
  ) {
    const now = new Date();
    await this.db.$transaction(
      async (tx) => {
        signal.throwIfAborted();
        const valid = await tx.subscriptionRun.updateMany({
          where: {
            id: job.id,
            subscriptionId: job.subscriptionId,
            leaseToken: job.token,
            status: 'running',
            leaseUntil: { gt: now },
            subscription: {
              userId: job.userId,
              deletedAt: null,
              user: { isActive: true },
            },
          },
          data: {
            ...terminal,
            status: result ? 'completed' : 'failed',
            finishedAt: now,
            error: error ?? null,
          },
        });
        if (!valid.count) throw stale();
        if (!result) return;
        let output = automationResultSchema.parse(result);
        if (job.spec.storage === 'cloud' && job.spec.executor === 'cloud') {
          output = await this.engine.archive(tx, job.userId, output, signal);
        }
        await tx.subscriptionOutput.create({
          data: { ...output, runId: job.id },
        });
        if (
          job.spec.action === 'always' ||
          (job.spec.action === 'alert' && output.alert)
        ) {
          // 生成时间只决定出现在哪一天，未指定截止时间的待办不标记为逾期。
          await tx.actionItem.create({
            data: {
              runId: job.id,
              userId: job.userId,
              title: output.title,
              detail: output.summary,
            },
          });
        }
        signal.throwIfAborted();
      },
      { timeout: 15000 },
    );
  }

  async device(
    userId: number,
    input: Exclude<AutomationDeviceCommand,{op:'study'}>,
  ): Promise<AutomationLease | null> {
    if (input.op === 'claim') {
      const job = await this.claim({ userId, deviceId: input.deviceId });
      if (!job) return null;
      return {
        id: job.id,
        subscriptionId: job.subscriptionId,
        spec: job.spec,
        token: job.token,
      };
    }
    const now = new Date();
    const where = {
      id: input.id,
      leaseToken: input.token,
      deviceId: input.deviceId,
      status: 'running',
      executor: 'desktop',
      leaseUntil: { gt: now },
      subscription: { userId, deletedAt: null, user: { isActive: true } },
    };
    if (input.op === 'heartbeat') {
      const [row] = await this.db.subscriptionRun.updateManyAndReturn({
        where,
        data: { leaseUntil: leaseExpiry(now) },
        select: { id: true, subscriptionId: true, spec: true },
      });
      if (!row) throw stale();
      return {
        ...row,
        spec: automationSpecSchema.parse(row.spec),
        token: input.token,
      };
    }
    const row = await this.db.subscriptionRun.findFirst({ where });
    if (!row) throw stale();
    const spec = automationSpecSchema.parse(row.spec);
    await this.finish(
      {
        id: row.id,
        subscriptionId: row.subscriptionId,
        spec,
        token: input.token,
        userId,
      },
      input.output,
      input.error,
    );
    return null;
  }

  async execute(job: Claim, shutdown: AbortSignal) {
    const lost = new AbortController();
    const deadline = AbortSignal.timeout(5 * 60_000);
    const signal = AbortSignal.any([lost.signal, deadline, shutdown]);
    const renew = setInterval(() => {
      const now = new Date();
      void this.db.subscriptionRun
        .updateMany({
          where: {
            id: job.id,
            leaseToken: job.token,
            status: 'running',
            leaseUntil: { gt: now },
            subscription: { deletedAt: null, user: { isActive: true } },
          },
          data: { leaseUntil: leaseExpiry(now) },
        })
        .then(
          (r) => {
            if (!r.count) lost.abort();
          },
          () => lost.abort(),
        );
    }, 30000);
    renew.unref?.();
    try {
      const history = await this.db.subscriptionOutput.findMany({
        where: {
          run: {
            subscriptionId: job.subscriptionId,
            executor: 'cloud',
            subscription: { userId: job.userId },
          },
        },
        orderBy: { run: { scheduledAt: 'desc' } },
        take: 5,
      });
      const result = await this.engine.run(
        job.userId,
        job.spec,
        history.map(resultOf),
        signal,
        true,
        { subscriptionId: job.subscriptionId, runId: job.id, token: job.token },
      );
      await this.finish(job, result, undefined, signal);
    } catch (err) {
      if (lost.signal.aborted || shutdown.aborted) return;
      const msg = deadline.aborted
        ? '生成超时，请检查模型状态'
        : err instanceof BusinessException
          ? '执行失败，请检查绑定的模型、技能、文件和归档空间'
          : '模型未生成有效内容，请检查模型连接和任务指令';
      await this.finish(job, undefined, msg);
    } finally {
      clearInterval(renew);
    }
  }
}

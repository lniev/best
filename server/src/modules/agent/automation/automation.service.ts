import { Injectable } from '@nestjs/common';
import {
  automationSpecSchema,
  automationSnapshotSchema,
  ErrorCode,
  type AutomationSnapshot,
  type AutomationCommand,
  type AutomationSpec,
  type AutomationSubscription,
} from '@best/contracts';
import type {
  Prisma,
  Subscription,
  SubscriptionOutput,
} from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ModelCatalogService } from '../../admin/model/model-catalog.service.js';
import { nextRun } from './schedule.js';
import { AutomationEngine } from './engine.service.js';
import { isDeepStrictEqual } from 'node:util';

type Tx = Prisma.TransactionClient;
const pageSize = 30;
const conflict = () => new BusinessException(ErrorCode.CONFLICT);
const missing = () => new BusinessException(ErrorCode.NOT_FOUND);
function subscription(row: Subscription): AutomationSubscription {
  const { id, version, enabled, createdAt, updatedAt, nextRunAt } = row;
  return {
    ...automationSpecSchema.parse(row.spec),
    id,
    version,
    enabled,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    nextRunAt: nextRunAt?.toISOString() ?? null,
  };
}
export function resultOf(row: SubscriptionOutput) {
  return {
    title: row.title,
    summary: row.summary,
    body: row.body,
    alert: row.alert,
    ...(row.fileId && { fileId: row.fileId }),
    ...(row.fileName && { fileName: row.fileName }),
    ...(row.localPath && { localPath: row.localPath }),
  };
}
export function queuedRun(
  sub: Subscription,
  slot: string,
  scheduledAt: Date,
  manual = false,
) {
  const spec = automationSpecSchema.parse(sub.spec);
  return {
    subscriptionId: sub.id,
    slot,
    manual,
    scheduledAt,
    spec,
    executor: spec.executor,
    deviceId: spec.deviceId ?? null,
  };
}
@Injectable()
export class AutomationService {
  constructor(
    private readonly db: PrismaService,
    private readonly catalog: ModelCatalogService,
    private readonly engine: AutomationEngine,
  ) {}
  async subscriptions(userId: number) {
    const rows = await this.db.subscription.findMany({
      where: { userId, deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map(subscription);
  }
  // A map is local to a desktop. Only the opted-in lesson's teaching
  // suggestion is cached for offline delivery. Never reset the schedule.
  async study(userId:number, plan?:string) {
    const rows = await this.db.subscription.findMany({
      where:{userId,enabled:true,deletedAt:null,spec:{path:['sources'],string_contains:'@知识地图'}},
      select:{id:true,version:true,spec:true},
    });
    let enabled=false;
    for(const row of rows) {
      const spec=automationSpecSchema.parse(row.spec);
      if(spec.executor!=='cloud'||spec.kind!=='learn'||spec.mcp)continue;
      const lines=spec.sources?.split(/\r?\n/)??[];
      if(lines[0]?.trim()!=='@知识地图')continue;
      enabled=true;
      if(!plan)continue;
      const updated='学习起点：'+plan;
      if(lines[1]?.startsWith('学习起点：')) lines[1]=updated;
      else lines.splice(1,0,updated);
      const sources=lines.join('\n');
      if(sources===spec.sources||sources.length>2000)continue;
      await this.db.subscription.updateMany({
        where:{id:row.id,userId,version:row.version,enabled:true,deletedAt:null},
        data:{spec:{...spec,sources},version:{increment:1}},
      });
    }
    return enabled;
  }
  async list(userId: number, cursor?: string): Promise<AutomationSnapshot> {
    const at = cursor
      ? await this.db.subscriptionRun.findFirst({
          where: { id: cursor, subscription: { userId } },
          select: { scheduledAt: true },
        })
      : null;
    if (cursor && !at) throw missing();
    const [subscriptions, templates, runs, items] = await Promise.all([
      this.subscriptions(userId),
      this.db.subscriptionTemplate.findMany({ orderBy: { position: 'asc' } }),
      this.db.subscriptionRun.findMany({
        where: {
          subscription: { userId },
          ...(at &&
            cursor && {
              OR: [
                { scheduledAt: { lt: at.scheduledAt } },
                { scheduledAt: at.scheduledAt, id: { lt: cursor } },
              ],
            }),
        },
        include: { output: true },
        orderBy: [{ scheduledAt: 'desc' }, { id: 'desc' }],
        take: pageSize + 1,
      }),
      this.db.actionItem.findMany({
        where: { userId, deletedAt: null },
        include: { run: { select: { subscriptionId: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);
    return automationSnapshotSchema.parse({
      subscriptions,
      templates: templates.map((t) => t.spec),
      nextCursor: runs.length > pageSize ? runs[pageSize - 1].id : null,
      runs: runs.slice(0, pageSize).map((r) => {
        const { name, kind } = automationSpecSchema.parse(r.spec);
        return {
          id: r.id,
          subscriptionId: r.subscriptionId,
          name,
          kind,
          executor: r.executor,
          status: r.status,
          scheduledAt: r.scheduledAt.toISOString(),
          finishedAt: r.finishedAt?.toISOString() ?? null,
          read: r.read,
          starred: r.starred,
          manual: r.manual,
          ...(r.error && { error: r.error }),
          ...(r.output && { output: resultOf(r.output) }),
        };
      }),
      items: items.map((i) => ({
        id: i.id,
        title: i.title,
        detail: i.detail,
        version: i.version,
        status: i.status,
        dueAt: i.dueAt?.toISOString() ?? null,
        createdAt: i.createdAt.toISOString(),
        updatedAt: i.updatedAt.toISOString(),
        ...(i.runId && {
          runId: i.runId,
          subscriptionId: i.run?.subscriptionId,
        }),
      })),
    });
  }
  private async validate(tx: Tx, userId: number, spec: AutomationSpec) {
    if (spec.executor === 'desktop') return;
    if (spec.modelId) await this.catalog.resolveModel(tx, userId, spec.modelId);
    if (
      spec.skillId &&
      !(await tx.personalSkill.findFirst({
        where: {
          userId,
          id: spec.skillId,
          deletedAt: null,
          current: { enabled: true },
        },
        select: { id: true },
      }))
    )
      throw missing();
    if (
      spec.fileIds?.length &&
      (await tx.cloudFile.count({
        where: { userId, id: { in: spec.fileIds } },
      })) !== spec.fileIds.length
    )
      throw missing();
  }
  async change(userId: number, c: AutomationCommand): Promise<{ id: string }> {
    if ((c.op === 'create' || c.op === 'update') && c.spec.mcp)
      await this.engine.validateSource(userId, c.spec);
    return this.db.$transaction(async (tx) => {
      // 同一用户的并行编辑串行进入，旧版本仍须显式拒绝，避免旧窗口覆盖。
      await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR UPDATE`;
      const now = new Date();
      const receipt = { id: true } as const;
      switch (c.op) {
        case 'create': {
          const previous = await tx.subscription.findUnique({
            where: { userId_requestId: { userId, requestId: c.requestId } },
          });
          if (previous) {
            if (previous.deletedAt || !isDeepStrictEqual(previous.spec, c.spec))
              throw conflict();
            return { id: previous.id };
          }
          await this.validate(tx, userId, c.spec);
          return tx.subscription.create({
            data: {
              userId,
              spec: c.spec,
              requestId: c.requestId,
              nextRunAt: nextRun(c.spec, now),
            },
            select: receipt,
          });
        }
        case 'addItem': {
          const existing = await tx.actionItem.findUnique({
            where: { userId_requestId: { userId, requestId: c.requestId } },
          });
          if (existing) {
            if (existing.deletedAt) throw conflict();
            return { id: existing.id };
          }
          return tx.actionItem.create({
            data: { userId, requestId: c.requestId, ...c.item },
            select: receipt,
          });
        }
        case 'editItem':
        case 'itemStatus':
        case 'deleteItem': {
          const patch =
            c.op === 'editItem'
              ? c.item
              : c.op === 'deleteItem'
                ? { deletedAt: now }
                : { status: c.status };
          const updated = await tx.actionItem.updateMany({
            where: { id: c.id, userId, version: c.version, deletedAt: null },
            data: { ...patch, version: { increment: 1 } },
          });
          if (!updated.count) throw conflict();
          return { id: c.id };
        }
        case 'mark': {
          const updated = await tx.subscriptionRun.updateMany({
            where: { id: c.id, subscription: { userId } },
            data: { read: c.read, starred: c.starred },
          });
          if (!updated.count) throw missing();
          return { id: c.id };
        }
      }
      await tx.$queryRaw`SELECT id FROM subscriptions WHERE id=${c.id}::uuid AND user_id=${userId} FOR UPDATE`;
      const sub = await tx.subscription.findFirst({
        where: { id: c.id, userId, deletedAt: null },
      });
      if (!sub) throw missing();
      if (c.op === 'run') {
        const slot = 'manual:' + c.requestId;
        const existing = await tx.subscriptionRun.findUnique({
          where: { subscriptionId_slot: { subscriptionId: c.id, slot } },
          select: receipt,
        });
        if (existing) return existing;
        if (
          await tx.subscriptionRun.count({
            where: {
              subscriptionId: c.id,
              status: { in: ['queued', 'running'] },
            },
          })
        )
          throw conflict();
        return tx.subscriptionRun.create({
          data: queuedRun(sub, slot, now, true),
          select: receipt,
        });
      }
      if (sub.version !== c.version) throw conflict();
      const spec =
        c.op === 'update' ? c.spec : automationSpecSchema.parse(sub.spec);
      const enabled =
        c.op === 'delete' ? false : c.op === 'enable' ? c.enabled : sub.enabled;
      if (c.op === 'update' || enabled) await this.validate(tx, userId, spec);
      if (c.op !== 'enable' || !enabled) {
        await tx.subscriptionRun.updateMany({
          where: {
            subscriptionId: c.id,
            status:
              c.op === 'delete' ? { in: ['queued', 'running'] } : 'queued',
          },
          data: {
            status: 'skipped',
            error: '订阅安排已变更',
            leaseUntil: null,
            leaseToken: null,
            finishedAt: now,
          },
        });
      }
      return tx.subscription.update({
        where: { id: c.id },
        data: {
          ...(c.op === 'update' && { spec }),
          enabled,
          nextRunAt: enabled ? nextRun(spec, now) : null,
          ...(c.op === 'delete' && { deletedAt: now }),
          version: { increment: 1 },
        },
        select: receipt,
      });
    });
  }
}

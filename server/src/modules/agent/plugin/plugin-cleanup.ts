import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { PluginPackageRevision } from '../../../generated/prisma/client.js';
import { scopeOf } from './plugin-package.js';
import { lockCatalog, nextVersion, type Tx } from './plugin-repository.js';
import type { PluginPackageStorage } from './storage/plugin-package.storage.js';

type Job = Pick<PluginPackageRevision, 'userId' | 'id'>;
const retryMs = 60_000;
const ready = new Date(0);
const recoverable = ['pending', 'staged', 'garbage', 'deleting'];

export async function databaseTime(tx: Tx) {
  const [row] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS now`;
  return row.now;
}

// The operation receipt means access was revoked. Keep the installation
// visible as "removing" until all its confirmed objects have been reclaimed.
export async function retire(tx: Tx, userId: number, revisionId: string) {
  await tx.pluginPackageRevision.update({
    where: { id: revisionId, userId, state: 'live' },
    data: { state: 'garbage', gcAfter: ready },
  });
}

export async function retryRemoval(
  tx: Tx,
  userId: number,
  installationId: string,
) {
  await tx.pluginPackageRevision.updateMany({
    where: { userId, installationId, state: 'garbage' },
    data: { gcAfter: ready },
  });
}

export class PluginCleanup {
  private readonly logger = new Logger(PluginCleanup.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private batch?: Promise<void>;
  constructor(
    private readonly db: PrismaService,
    private readonly storage: PluginPackageStorage,
  ) {}

  start() {
    this.timer = setInterval(() => {
      if (!this.batch)
        this.batch = this.sweep()
          .catch(() => this.logger.warn('Plugin cleanup deferred'))
          .finally(() => {
            this.batch = undefined;
          });
    }, 30_000);
    this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.batch;
  }

  async sweep() {
    const now = await databaseTime(this.db);
    const jobs = await this.db.pluginPackageRevision.findMany({
      where: { state: { in: recoverable }, gcAfter: { lte: now } },
      orderBy: [{ gcAfter: 'asc' }, { id: 'asc' }],
      take: 16,
      select: { userId: true, id: true },
    });
    for (const job of jobs) {
      if (this.shutdown.signal.aborted) break;
      await this.collect(job);
    }
  }

  // Acknowledged PUTs can be compensated. An expired pending row may
  // represent a lost PUT response, so it can never authorize a DELETE.
  private async claim({ userId, id }: Job) {
    return this.db.$transaction(async (tx) => {
      await lockCatalog(tx, userId);
      const now = await databaseTime(tx);
      const row = await tx.pluginPackageRevision.findUnique({
        where: { id, userId },
      });
      if (
        !row ||
        !row.gcAfter ||
        row.gcAfter > now ||
        !recoverable.includes(row.state)
      )
        return;
      if (row.state === 'pending') {
        await tx.pluginPackageRevision.update({
          where: { id },
          data: { state: 'uncertain' },
        });
        this.logger.warn('Expired plugin upload requires reconciliation');
        return;
      }
      const current = await tx.personalPlugin.findUnique({
        where: { userId_id: { userId, id: row.installationId } },
        select: { removing: true, revisionId: true, version: true },
      });
      const gcAfter = new Date(now.getTime() + retryMs);
      if (current?.revisionId === id) {
        if (!current.removing) return;
        const other = await tx.pluginPackageRevision.findFirst({
          where: {
            userId,
            installationId: row.installationId,
            id: { not: id },
          },
          select: { id: true },
        });
        if (other) {
          await tx.pluginPackageRevision.update({
            where: { id },
            data: { gcAfter },
          });
          return;
        }
      }
      const lease = await tx.pluginPackageRevision.update({
        where: { id },
        data: { state: 'deleting', gcAfter },
      });
      return {
        lease,
        version: current?.revisionId === id ? current.version : null,
      };
    });
  }

  async collect(job: Job) {
    if (this.shutdown.signal.aborted) return;
    try {
      const claim = await this.claim(job);
      if (!claim) return;
      const { lease, version } = claim;
      const { userId, id, installationId, objectVersion, gcAfter } = lease;
      const where = { id, userId, state: 'deleting', gcAfter };
      try {
        await this.storage.remove(
          scopeOf(lease),
          { objectVersion },
          this.shutdown.signal,
        );
      } catch {
        // A retry must target this exact object version even after a restart.
        await this.db.pluginPackageRevision.updateMany({
          where,
          data: { state: 'garbage' },
        });
        this.logger.warn('Plugin object removal deferred');
        return;
      }
      await this.db.$transaction(async (tx) => {
        const catalog = await lockCatalog(tx, userId);
        if (
          !(await tx.pluginPackageRevision.findUnique({
            where,
            select: { id: true },
          }))
        )
          return;
        if (version !== null) {
          await tx.personalPlugin.delete({
            where: {
              id: installationId,
              userId,
              revisionId: id,
              removing: true,
              version,
            },
          });
          await tx.pluginCatalog.update({
            where: { userId },
            data: { catalogVersion: nextVersion(catalog.catalogVersion) },
          });
        }
        await tx.pluginPackageRevision.delete({ where });
      });
    } catch {
      // Never roll an already committed install or revocation back because
      // cleanup failed. A durable lease allows another process to recover.
      this.logger.warn('Plugin cleanup deferred');
    }
  }
}

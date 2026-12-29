import { randomUUID } from 'node:crypto';
import {
  checkPluginPackageUpgrade,
  comparePluginVersions,
  ErrorCode,
  PluginPackageError,
  type PluginReceipt,
} from '@best/contracts';
import {
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type {
  PluginCatalog,
  PluginPackageRevision,
} from '../../../generated/prisma/client.js';
import { databaseTime, retire, type PluginCleanup } from './plugin-cleanup.js';
import type { PluginSession } from './plugin-http.js';
import {
  currentPackage,
  prepareUpload,
  readVerified,
  scopeOf,
  type Upload,
} from './plugin-package.js';
import { invalidate } from './plugin-read-link.js';
import {
  checkVersion,
  conflict,
  lockCatalog,
  nextVersion,
  operationDigest,
  replay,
  unpin,
  verifyCommit,
  write,
  type NotifyReadInvalidations,
  type Tx,
} from './plugin-repository.js';
import { assertPluginUpgradeAvailable } from './plugin-task-lease.js';
import {
  PluginStorageError,
  type PluginPackageStorage,
  type PluginObjectVersion,
} from './storage/plugin-package.storage.js';

const logger = new Logger('PluginPublish');
type Prepared = Awaited<ReturnType<typeof prepareUpload>>;

async function checkTarget(
  tx: Tx,
  catalog: PluginCatalog,
  installationId: string,
  { record, body }: Prepared,
) {
  const { userId } = catalog;
  const { source } = body;
  if ('expectedCatalogVersion' in body) {
    checkVersion(catalog.catalogVersion, body.expectedCatalogVersion);
    const other = await tx.personalPlugin.findUnique({
      where: {
        userId_source_pluginId: { userId, source, pluginId: record.pluginId },
      },
      select: { id: true },
    });
    if (other) conflict();
    return;
  }
  const { item } = await currentPackage(
    tx,
    userId,
    installationId,
    body.expectedVersion,
  );
  if (
    item.revisionId !== body.expectedRevisionId ||
    item.source !== source ||
    item.pluginId !== record.pluginId ||
    comparePluginVersions(record.packageVersion, item.packageVersion) <= 0
  )
    conflict();
  // Both staging and publication check the internal, lossless projection.
  try {
    checkPluginPackageUpgrade(item, body);
  } catch (error) {
    if (error instanceof PluginPackageError) conflict();
    throw error;
  }
  await assertPluginUpgradeAvailable(tx, userId, installationId);
  return item;
}

async function put(
  storage: PluginPackageStorage,
  session: PluginSession,
  row: PluginPackageRevision,
  bytes: Buffer,
) {
  try {
    return await storage.put(scopeOf(row), bytes, session.signal);
  } catch (error) {
    if (
      error instanceof PluginStorageError &&
      (error.code === 'not-written' || error.code === 'conflict')
    )
      return 'not-written';
    return 'uncertain';
  }
}

type Outcome = PluginObjectVersion | 'not-written' | 'uncertain';

// Recheck durable state under the same lock as publication. Even an ambiguous
// COMMIT or loss of the client connection must never discard a live object.
async function release(
  db: PrismaService,
  cleanup: PluginCleanup,
  row: PluginPackageRevision,
  outcome: Outcome,
) {
  const { id, userId } = row;
  try {
    const discard = await db.$transaction(async (tx) => {
      await lockCatalog(tx, userId);
      const where = { id, userId, state: { in: ['pending', 'staged'] } };
      if (outcome === 'not-written') {
        await tx.pluginPackageRevision.deleteMany({ where });
        return false;
      }
      const unknown = outcome === 'uncertain';
      const { count } = await tx.pluginPackageRevision.updateMany({
        where,
        data: unknown
          ? { state: 'uncertain' }
          : {
              state: 'garbage',
              gcAfter: new Date(0),
              objectVersion: outcome.objectVersion,
            },
      });
      if (unknown) logger.warn('Plugin upload requires storage reconciliation');
      return !unknown && count === 1;
    });
    if (discard) await cleanup.collect(row);
  } catch {
    logger.warn('Plugin upload recovery deferred');
  }
}

export async function publishPackage(
  db: PrismaService,
  storage: PluginPackageStorage,
  cleanup: PluginCleanup,
  session: PluginSession,
  id: string | null,
  input: Upload,
  notify?: NotifyReadInvalidations,
  protocol: 1 | 2 = 1,
): Promise<PluginReceipt> {
  const { userId } = session;
  const prepared = await prepareUpload(id, input);
  const { body, bytes, record } = prepared;
  const confirmedProtocol = 'readSupport' in body ? 2 : 1;
  if (protocol !== confirmedProtocol)
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  const operation =
    id === null ? 'installPluginPackage' : 'upgradePluginPackage';
  const digest = operationDigest(operation, id, body);
  const installationId = id ?? randomUUID();
  const revisionId = randomUUID();
  const key = { id: revisionId, userId };
  await session.assertCurrent();
  const pending = await db.$transaction(async (tx) => {
    const catalog = await lockCatalog(tx, userId);
    const prior = await replay(tx, userId, body.operationId, digest);
    if (prior) return prior;
    await checkTarget(tx, catalog, installationId, prepared);
    const now = await databaseTime(tx);
    const row = await tx.pluginPackageRevision.create({
      data: {
        ...key,
        installationId,
        source: body.source,
        ...record,
        state: 'pending',
        gcAfter: new Date(now.getTime() + 600_000),
      },
    });
    await verifyCommit(tx, session);
    return row;
  });
  if ('operationId' in pending) {
    await session.assertCurrent();
    return pending;
  }

  let outcome: Outcome = 'not-written';
  let published = false;
  let previous: string | undefined;
  try {
    await session.assertCurrent();
    outcome = await put(storage, session, pending, bytes);
    if (typeof outcome === 'string') throw new ServiceUnavailableException();
    const { objectVersion } = outcome;
    // Persist a definite acknowledgement before attempting any read-back.
    const staged = await db.$transaction(async (tx) => {
      await lockCatalog(tx, userId);
      return tx.pluginPackageRevision.update({
        where: { ...key, state: 'pending' },
        data: { state: 'staged', objectVersion },
      });
    });
    await readVerified(storage, session, staged, bytes);
    await session.assertCurrent();
    let applied = false;
    const receipt = await write(
      db,
      session,
      operation,
      id,
      body,
      async (tx, catalog) => {
        const current = await checkTarget(
          tx,
          catalog,
          installationId,
          prepared,
        );
        const now = await databaseTime(tx);
        const { count } = await tx.pluginPackageRevision.updateMany({
          where: {
            ...key,
            state: 'staged',
            installationId,
            objectVersion,
            gcAfter: { gt: now },
          },
          data: { state: 'live', gcAfter: null },
        });
        if (!count) conflict();
        const data = { name: record.summary.name, revisionId };
        const invalidations = current
          ? await invalidate(tx, userId, installationId, current.revisionId)
          : undefined;
        if (current) {
          await tx.personalPlugin.update({
            where: { userId_id: { userId, id: installationId } },
            data: {
              ...data,
              version: nextVersion(current.version),
              taskBusyUntil: null,
            },
          });
          previous = current.revisionId;
          await retire(tx, userId, previous);
        } else {
          await tx.personalPlugin.create({
            data: {
              ...data,
              id: installationId,
              userId,
              source: body.source,
              pluginId: record.pluginId,
            },
          });
        }
        const pinsChanged =
          !!current &&
          !record.summary.sidebarView &&
          (await unpin(tx, userId, installationId));
        applied = true;
        return { installationId, changed: true, pinsChanged, invalidations };
      },
      notify,
    );
    published = applied;
    if (previous) await cleanup.collect({ id: previous, userId });
    await session.assertCurrent();
    return receipt;
  } catch (error) {
    session.assertLive();
    if (error instanceof HttpException) throw error;
    throw new ServiceUnavailableException();
  } finally {
    if (!published) await release(db, cleanup, pending, outcome);
  }
}

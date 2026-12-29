import {
  ErrorCode,
  pluginListSchema,
  legacyPluginCatalogSnapshot,
  pluginCatalogSnapshotV2Schema,
  pluginResourcesSchema,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
  type PluginResources,
  type PluginTaskLease,
  type RenewPluginTaskLease,
  type InstallPluginPackage,
  type InstallPluginPackageV2,
  type UpgradePluginPackage,
  type UpgradePluginPackageV2,
  type ReadPluginResources,
  type CreatePlugin,
  type PluginList,
  type PluginReceipt,
  type PluginTarget,
  type RemovePlugin,
  type ReplacePlugin,
  type ReplacePluginPins,
  type ResolvePlugin,
  type SetPluginEnabled,
} from '@best/contracts';
import {
  Inject,
  Injectable,
  type OnModuleInit,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { PluginCleanup, retire, retryRemoval } from './plugin-cleanup.js';
import type { PluginSession } from './plugin-http.js';
import {
  authorizeRead,
  currentPackage,
  packageItem,
  readVerified,
  type Upload,
} from './plugin-package.js';
import { publishPackage } from './plugin-publish.js';
import { invalidate } from './plugin-read-link.js';
import {
  bindingOf,
  checkVersion,
  conflict,
  fields,
  findReceipt,
  installation,
  nextVersion,
  operationDigest,
  readPins,
  replay,
  unpin,
  write,
  writePins,
  type NotifyReadInvalidations,
} from './plugin-repository.js';
import { checkedBinding, checkPluginDns } from './plugin-target.js';
import { renewPluginTaskLease } from './plugin-task-lease.js';
import { PluginPackageStorage } from './storage/plugin-package.storage.js';

export const PLUGIN_READ_INVALIDATED = Symbol('PLUGIN_READ_INVALIDATED');

@Injectable()
export class PluginService implements OnModuleInit, OnModuleDestroy {
  private readonly cleanup: PluginCleanup;
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(PluginPackageStorage)
    private readonly storage: PluginPackageStorage,
    @Optional()
    @Inject(PLUGIN_READ_INVALIDATED)
    private readonly notifyReads?: NotifyReadInvalidations,
  ) {
    this.cleanup = new PluginCleanup(db, storage);
  }
  onModuleInit() {
    this.cleanup.start();
  }
  onModuleDestroy() {
    return this.cleanup.stop();
  }

  async list(session: PluginSession): Promise<PluginList> {
    return pluginListSchema.parse(await this.snapshot(session, false));
  }
  async listPluginCatalog(
    session: PluginSession,
  ): Promise<PluginCatalogSnapshot> {
    return legacyPluginCatalogSnapshot(await this.listPluginCatalogV2(session));
  }
  async listPluginCatalogV2(
    session: PluginSession,
  ): Promise<PluginCatalogSnapshotV2> {
    return pluginCatalogSnapshotV2Schema.parse({
      protocolVersion: 2,
      ...(await this.snapshot(session, true)),
    });
  }

  private async snapshot(session: PluginSession, mixed: boolean) {
    const { userId } = session;
    const snapshot = await this.db.$transaction(
      async (tx) => {
        const catalog = await tx.pluginCatalog.findUnique({
          where: { userId },
        });
        if (!catalog)
          return {
            userId,
            catalogVersion: 1,
            pinsVersion: 1,
            list: [],
            pinnedIds: [],
          };
        const items = await tx.personalPlugin.findMany({
          where: mixed ? { userId } : { userId, url: { not: null } },
          include: { revision: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        const visible = new Set(items.map((row) => row.id));
        const pins = await readPins(tx, userId);
        return {
          ...catalog,
          list: items.map((row) =>
            row.url === null
              ? packageItem(row)
              : {
                  installationId: row.id,
                  name: row.name,
                  icon: row.icon,
                  binding: bindingOf(row.url),
                  enabled: row.enabled,
                  version: row.version,
                },
          ),
          pinnedIds: mixed ? pins : pins.filter((id) => visible.has(id)),
        };
      },
      { isolationLevel: 'RepeatableRead' },
    );
    await session.assertCurrent();
    return snapshot;
  }

  installPluginPackage(session: PluginSession, body: InstallPluginPackage) {
    return this.publish(session, null, body, 1);
  }
  installPluginPackageV2(session: PluginSession, body: InstallPluginPackageV2) {
    return this.publish(session, null, body, 2);
  }
  upgradePluginPackage(
    session: PluginSession,
    id: string,
    body: UpgradePluginPackage,
  ) {
    return this.publish(session, id, body, 1);
  }
  upgradePluginPackageV2(
    session: PluginSession,
    id: string,
    body: UpgradePluginPackageV2,
  ) {
    return this.publish(session, id, body, 2);
  }

  private publish(
    session: PluginSession,
    id: string | null,
    body: Upload,
    protocol: 1 | 2,
  ) {
    return publishPackage(
      this.db,
      this.storage,
      this.cleanup,
      session,
      id,
      body,
      this.notifyReads,
      protocol,
    );
  }

  renewPluginTaskLease(
    session: PluginSession,
    installationId: string,
    body: RenewPluginTaskLease,
  ): Promise<PluginTaskLease> {
    return renewPluginTaskLease(this.db, session, installationId, body);
  }
  async readPluginResources(
    session: PluginSession,
    id: string,
    body: ReadPluginResources,
  ): Promise<PluginResources> {
    const { userId } = session;
    await session.assertCurrent();
    const row = await authorizeRead(this.db, session, id, body);
    const files = await readVerified(this.storage, session, row);
    const result = pluginResourcesSchema.parse({
      userId,
      installationId: id,
      version: body.expectedVersion,
      revisionId: row.id,
      viewId: body.viewId,
      packageDigest: row.packageDigest,
      files,
    });
    await session.assertCurrent();
    const current = await authorizeRead(this.db, session, id, body);
    if (
      current.packageDigest !== row.packageDigest ||
      current.sha256 !== row.sha256
    )
      conflict();
    session.assertLive();
    return result;
  }
  async receipt(
    session: PluginSession,
    operationId: string,
  ): Promise<PluginReceipt> {
    const { userId } = session;
    const row = await findReceipt(this.db, userId, operationId);
    if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
    await session.assertCurrent();
    return {
      userId,
      operationId,
      installationId: row.installationId,
      catalogVersion: row.catalogVersion,
    };
  }

  async resolve(
    session: PluginSession,
    id: string,
    { expectedVersion }: ResolvePlugin,
  ): Promise<PluginTarget> {
    const { userId, domains, signal } = session;
    const item = await installation(this.db, userId, id, expectedVersion);
    if (item.url === null) throw new BusinessException(ErrorCode.NOT_FOUND);
    if (!item.enabled) throw new BusinessException(ErrorCode.FORBIDDEN);
    const binding = checkedBinding(item.url, domains);
    await checkPluginDns(binding, domains, signal);
    // No DB locks or transaction during DNS. A revocation or rebind may have
    // completed in the meantime. Never substitute a newly configured URL.
    await session.assertCurrent();
    const current = await installation(this.db, userId, id, expectedVersion);
    if (!current.enabled || current.url !== binding.url) conflict();
    session.assertLive();
    return { userId, installationId: id, version: expectedVersion, binding };
  }

  create(session: PluginSession, body: CreatePlugin) {
    return write(this.db, session, 'createPlugin', null, body, async (tx) => {
      const data = fields(body);
      checkedBinding(data.url, session.domains);
      const { id } = await tx.personalPlugin.create({
        data: { userId: session.userId, ...data },
        select: { id: true },
      });
      return { installationId: id, changed: true };
    });
  }

  replace(session: PluginSession, id: string, body: ReplacePlugin) {
    const { userId } = session;
    return write(this.db, session, 'replacePlugin', id, body, async (tx) => {
      const item = await installation(tx, userId, id, body.expectedVersion);
      if (item.url === null) throw new BusinessException(ErrorCode.NOT_FOUND);
      const data = fields(body);
      checkedBinding(data.url, session.domains);
      const rebound = item.url !== data.url;
      const changed =
        rebound || item.name !== data.name || item.icon !== data.icon;
      if (changed)
        await tx.personalPlugin.update({
          where: { userId_id: { userId, id } },
          data: {
            ...data,
            enabled: rebound ? false : item.enabled,
            version: nextVersion(item.version),
          },
        });
      return {
        installationId: id,
        changed,
        pinsChanged: rebound && (await unpin(tx, userId, id)),
      };
    });
  }

  async setEnabled(session: PluginSession, id: string, body: SetPluginEnabled) {
    const { userId } = session;
    let verified: string | undefined;
    // A replay must remain readable after removal and never need S3.
    if (body.enabled) {
      const digest = operationDigest('setPluginEnabled', id, body);
      const prior = await replay(this.db, userId, body.operationId, digest);
      if (prior) {
        await session.assertCurrent();
        return prior;
      }
      const item = await installation(
        this.db,
        userId,
        id,
        body.expectedVersion,
      );
      if (item.url === null) {
        await session.assertCurrent();
        const { revision } = await currentPackage(
          this.db,
          userId,
          id,
          body.expectedVersion,
        );
        await readVerified(this.storage, session, revision);
        verified = revision.id;
      }
    }
    return write(
      this.db,
      session,
      'setPluginEnabled',
      id,
      body,
      async (tx) => {
        const item = await installation(tx, userId, id, body.expectedVersion);
        if (item.removing) throw new BusinessException(ErrorCode.FORBIDDEN);
        if (body.enabled) {
          if (item.url !== null) checkedBinding(item.url, session.domains);
          else if (!verified || verified !== item.revisionId) conflict();
        }
        const changed = item.enabled !== body.enabled;
        const invalidations =
          changed && !body.enabled && item.url === null
            ? await invalidate(tx, userId, id, item.revisionId!)
            : undefined;
        if (changed)
          await tx.personalPlugin.update({
            where: { userId_id: { userId, id } },
            data: {
              enabled: body.enabled,
              version: nextVersion(item.version),
              ...(!body.enabled && item.url === null
                ? { taskBusyUntil: null }
                : {}),
            },
          });
        return { installationId: id, changed, invalidations };
      },
      this.notifyReads,
    );
  }

  async remove(session: PluginSession, id: string, body: RemovePlugin) {
    const { userId } = session;
    let cleanupId: string | undefined;
    const receipt = await write(
      this.db,
      session,
      'removePlugin',
      id,
      body,
      async (tx) => {
        const item = await installation(tx, userId, id, body.expectedVersion);
        if (item.removing) {
          cleanupId = item.revisionId!;
          await retryRemoval(tx, userId, id);
          return { installationId: id, changed: false };
        }
        const pinsChanged = await unpin(tx, userId, id);
        if (item.url !== null) {
          await tx.personalPlugin.delete({
            where: { userId_id: { userId, id } },
          });
          return { installationId: id, changed: true, pinsChanged };
        }
        cleanupId = item.revisionId!;
        const invalidations = await invalidate(tx, userId, id, cleanupId);
        await tx.personalPlugin.update({
          where: { userId_id: { userId, id } },
          data: {
            removing: true,
            enabled: false,
            taskBusyUntil: null,
            version: nextVersion(item.version),
          },
        });
        await retire(tx, userId, cleanupId);
        return {
          installationId: id,
          changed: true,
          pinsChanged,
          invalidations,
        };
      },
      this.notifyReads,
    );
    if (cleanupId) {
      await this.cleanup.collect({ id: cleanupId, userId });
      await session.assertCurrent();
    }
    return receipt;
  }

  replacePins(session: PluginSession, body: ReplacePluginPins) {
    return this.savePins(session, body, false);
  }
  replacePluginCatalogPins(session: PluginSession, body: ReplacePluginPins) {
    return this.savePins(session, body, true);
  }
  private savePins(
    session: PluginSession,
    body: ReplacePluginPins,
    mixed: boolean,
  ) {
    const { userId } = session;
    return write(
      this.db,
      session,
      mixed ? 'replacePluginCatalogPins' : 'replacePluginPins',
      null,
      body,
      async (tx, catalog) => {
        const ids = body.pins.map((pin) => pin.installationId);
        const items = await tx.personalPlugin.findMany({
          where: { userId, id: { in: ids } },
          include: { revision: true },
        });
        if (items.length !== ids.length)
          throw new BusinessException(ErrorCode.NOT_FOUND);
        checkVersion(catalog.pinsVersion, body.expectedPinsVersion);
        // The legacy client cannot represent a static pin. Never let its
        // partial list replace the account's complete order.
        if (
          !mixed &&
          (await tx.pluginPin.findFirst({
            where: { userId, installation: { url: null } },
            select: { position: true },
          }))
        )
          conflict();
        const old = await readPins(tx, userId);
        const byId = new Map(items.map((item) => [item.id, item]));
        for (const { installationId, expectedVersion } of body.pins) {
          checkVersion(byId.get(installationId)!.version, expectedVersion);
        }
        // Unpinning compacts the sequence. Hidden pins keep their remaining
        // slots, even when the visible entries are reordered around them.
        const retained = old.filter((id) => byId.has(id));
        for (const [position, id] of ids.entries()) {
          const item = byId.get(id)!;
          if (!item.enabled && retained[position] !== id)
            throw new BusinessException(ErrorCode.FORBIDDEN);
          if (item.url === null) {
            if (!mixed || item.removing || !packageItem(item).sidebarView)
              throw new BusinessException(ErrorCode.FORBIDDEN);
          } else if (!old.includes(id))
            checkedBinding(item.url, session.domains);
        }
        const changed =
          old.length !== ids.length || ids.some((id, i) => id !== old[i]);
        if (changed) await writePins(tx, userId, ids);
        return { installationId: null, changed, pinsChanged: changed };
      },
    );
  }
}

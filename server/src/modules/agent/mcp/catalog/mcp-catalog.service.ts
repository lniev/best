import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  mcpConnectionChangeSchema,
  mcpDiscoverySchema,
  mcpRemoteCreateSchema,
  mcpToolIdSchema,
  type McpConnectionList,
  type McpConnection,
  type McpConnectionChange,
  type McpDiscovery,
  type McpRemoteCreate,
  type McpToolList,
} from '@best/contracts';
import type { DiscoveredTool } from '@best/mcp-client';
import { z } from 'zod';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  Prisma,
  type McpConnection as Connection,
} from '../../../../generated/prisma/client.js';
import { reconcileConnection } from '../../plugin/plugin-read-link.js';
import type { ReadInvalidation } from '../../plugin/plugin-read-source.js';
import { CatalogDirectory, owned, summary } from './catalog-directory.js';
import {
  allow,
  checked,
  digest,
  id,
  logicalId,
  ownerSchema,
  remoteSchema,
  revisionSchema,
  selectionsSchema,
  serverConfig,
  snapshotSchema,
  sourceSchema,
  turnSchema,
  MCP_CATALOG_CONFIG,
  McpCatalogError,
  type CatalogBinding,
  type CatalogConfig,
  type CatalogOwner,
  type CatalogRevision,
  type CatalogSelection,
  type CatalogSnapshot,
  type CatalogSource,
  type CatalogTurn,
  type DeviceBinding,
} from './catalog-policy.js';
import {
  checkAttempt,
  checkDependency,
  selectionProof,
} from './catalog-selection.js';
import {
  RemoteCredential,
  type CatalogRemoteBinding,
} from './remote-credential.js';

type Tx = Prisma.TransactionClient;

function checkSignal(signal?: AbortSignal) {
  if (signal?.aborted) throw new McpCatalogError('cancelled');
}

async function connection(
  tx: Tx,
  owner: CatalogOwner,
  connectionId: string,
  revision?: number,
) {
  const row = await tx.mcpConnection.findFirst({
    where: { ...owned(owner), id: checked(id, connectionId), revision },
  });
  allow(row);
  return row;
}

async function advance(
  tx: Tx,
  row: Connection,
  data: Prisma.McpConnectionUncheckedUpdateInput,
) {
  return tx.mcpConnection.update({
    where: {
      id: row.id,
      userId: row.userId,
      serviceId: row.serviceId,
      revision: row.revision,
      deletedAt: null,
    },
    data: { ...data, revision: { increment: 1 } },
  });
}

async function disconnect(
  tx: Tx,
  row: Connection,
  data: Prisma.McpConnectionUncheckedUpdateInput = {},
) {
  const where = { connectionId: row.id };
  if (data.serviceId || data.deletedAt) await tx.mcpTool.deleteMany({ where });
  else
    await tx.mcpTool.updateMany({
      where,
      data: { enabled: false, grantHash: null },
    });
  return summary(await advance(tx, row, { ...data, protocolVersion: null }));
}

export const MCP_READ_INVALIDATION = Symbol('MCP_READ_INVALIDATION');

@Injectable()
export class McpCatalogService {
  private readonly directory: CatalogDirectory;
  readonly #credentials: RemoteCredential;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(MCP_CATALOG_CONFIG)
    config: CatalogConfig = serverConfig(),
    @Optional()
    @Inject(MCP_READ_INVALIDATION)
    private readonly notifyReadInvalidation?: (
      changes: readonly ReadInvalidation[],
    ) => void,
  ) {
    this.directory = new CatalogDirectory();
    this.#credentials = new RemoteCredential(config.key);
  }

  // Serialize catalog writers on one active owner. Share locks keep revision, device
  // and account stable through the last SQL statement without a network callback.
  private async scoped<T>(
    raw: CatalogOwner,
    signal: AbortSignal | undefined,
    write: boolean,
    action: (tx: Tx, owner: CatalogOwner) => Promise<T>,
  ): Promise<T> {
    const owner = checked(ownerSchema, raw);
    checkSignal(signal);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const lock = write
          ? Prisma.sql`FOR NO KEY UPDATE`
          : Prisma.sql`FOR SHARE`;
        const [user] = await tx.$queryRaw<{ id: number }[]>`
     SELECT id FROM users WHERE id=${owner.userId} AND is_active ${lock}
    `;
        allow(user);
        if (owner.device) {
          const { deviceId, generation, keyHash } = owner.device;
          allow(
            await tx.mcpDevice.findFirst({
              where: {
                id: deviceId,
                userId: owner.userId,
                generation,
                keyHash,
                revokedAt: null,
              },
            }),
          );
        }
        checkSignal(signal);
        const result = await action(tx, owner);
        checkSignal(signal);
        return result;
      });
    } catch (error) {
      checkSignal(signal);
      if (error instanceof McpCatalogError) throw error;
      throw new McpCatalogError('unavailable');
    }
  }

  private async edit<T>(
    owner: CatalogOwner,
    at: CatalogRevision,
    signal: AbortSignal | undefined,
    action: (tx: Tx, row: Connection) => Promise<T>,
  ) {
    const { connectionId, expectedRevision } = checked(revisionSchema, at);
    const { result, changes } = await this.scoped(
      owner,
      signal,
      true,
      async (tx, scope) => {
        const row = await connection(tx, scope, connectionId, expectedRevision);
        const { userId, id, serviceId, revision } = row;
        const result = await action(tx, row);
        // All edits advance exactly once, including soft deletion and failed
        // discovery cleanup. Keep the owner lock, never lock the plugin catalog.
        const changes = scope.device
          ? []
          : await reconcileConnection(tx, { userId, id, serviceId, revision });
        return { result, changes };
      },
    );
    if (changes.length && this.notifyReadInvalidation) {
      // The database has committed. Notification failure must never retry an edit.
      try {
        void Promise.resolve(this.notifyReadInvalidation(changes)).catch(
          () => {},
        );
      } catch {
        // A synchronous listener can also fail. Consumers recheck the database.
      }
    }
    return result;
  }

  async list(
    owner: CatalogOwner,
    signal?: AbortSignal,
    withToolUsage = false,
  ): Promise<McpConnectionList['list']> {
    if (!withToolUsage || owner?.device) {
      return this.scoped(owner, signal, false, async (tx, scope) => {
        const rows = await tx.mcpConnection.findMany({
          where: owned(scope),
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        return rows.map(summary);
      });
    }
    const rows = await this.scoped(owner, signal, false, async (tx, scope) =>
      tx.mcpConnection.findMany({
        where: owned(scope),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: {
          tools: { where: { enabled: true }, orderBy: { wireHash: 'asc' } },
        },
      }),
    );
    const result: McpConnectionList['list'] = [];
    for (const row of rows) {
      checkSignal(signal);
      const base = summary(row);
      if (base.status !== 'available') {
        result.push(base);
        continue;
      }
      try {
        const usage = await this.directory.toolUsage(row, row.tools);
        result.push({ ...base, ...usage });
      } catch {
        checkSignal(signal);
        result.push(base);
      }
    }
    checkSignal(signal);
    return result;
  }

  tools(
    owner: CatalogOwner,
    connectionId: string,
    signal?: AbortSignal,
  ): Promise<McpToolList> {
    return this.scoped(owner, signal, false, async (tx, scope) => {
      const row = await connection(tx, scope, connectionId);
      const tools = await tx.mcpTool.findMany({
        where: { connectionId },
        orderBy: { wireHash: 'asc' },
      });
      return this.directory.list(row, tools);
    });
  }

  async createRemote(
    userId: number,
    input: McpRemoteCreate,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    const { label, endpoint, credential } = checked(remoteSchema, input);
    return this.scoped({ userId }, signal, true, async (tx) => {
      const target = {
        id: randomUUID(),
        serviceId: randomUUID(),
        userId,
        endpoint,
        credentialRevision: 1,
      };
      return summary(
        await tx.mcpConnection.create({
          data: {
            ...target,
            label,
            credential: this.#credentials.seal(target, credential),
          },
        }),
      );
    });
  }

  async replaceRemote(
    userId: number,
    at: CatalogRevision,
    input: McpRemoteCreate,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    const { label, endpoint, credential } = checked(remoteSchema, input);
    return this.edit({ userId }, at, signal, (tx, row) => {
      const data = {
        label,
        endpoint,
        serviceId: randomUUID(),
        credentialRevision: row.revision + 1,
      };
      return disconnect(tx, row, {
        ...data,
        credential: this.#credentials.seal({ ...row, ...data }, credential),
      });
    });
  }

  async replaceCredential(
    userId: number,
    at: CatalogRevision,
    credential: string | null,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    const token = checked(
      mcpRemoteCreateSchema.shape.credential.unwrap().nullable(),
      credential,
    );
    return this.edit({ userId }, at, signal, (tx, row) => {
      allow(
        !token ||
          (!row.label.includes(token) && !row.endpoint?.includes(token)),
      );
      const credentialRevision = row.revision + 1;
      return disconnect(tx, row, {
        credentialRevision,
        credential: this.#credentials.seal(
          { ...row, credentialRevision },
          token,
        ),
      });
    });
  }

  async setEnabled(
    owner: CatalogOwner,
    input: McpConnectionChange,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    const { enabled, ...at } = checked(mcpConnectionChangeSchema, input);
    return this.edit(owner, at, signal, (tx, row) =>
      disconnect(tx, row, { enabled }),
    );
  }

  async setToolEnabled(
    owner: CatalogOwner,
    at: CatalogRevision,
    toolId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    checked(mcpToolIdSchema, toolId);
    checked(z.boolean(), enabled);
    return this.edit(owner, at, signal, async (tx, row) => {
      const tool = await tx.mcpTool.findFirst({
        where: { id: toolId.slice(5, 37), connectionId: row.id },
      });
      allow(tool && logicalId(tool) === toolId);
      const grantHash = enabled ? this.directory.confirm(row, tool) : null;
      await tx.mcpTool.update({
        where: { id: tool.id },
        data: { enabled, grantHash },
      });
      return summary(await advance(tx, row, {}));
    });
  }

  remove(
    owner: CatalogOwner,
    at: CatalogRevision,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.edit(owner, at, signal, async (tx, row) => {
      await disconnect(tx, row, {
        credential: null,
        enabled: false,
        deletedAt: new Date(),
      });
    });
  }

  // Suspend all use before calling the remote service. Only an uninterrupted
  // refresh can retain an exact personal grant, never a retry after disconnect.
  beginRefresh(
    owner: CatalogOwner,
    at: CatalogRevision,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    return this.edit(owner, at, signal, async (tx, row) => {
      allow(row.enabled && row.endpoint && !row.deviceId);
      if (!row.protocolVersion) return disconnect(tx, row);
      return summary(await advance(tx, row, { protocolVersion: null }));
    });
  }

  invalidate(
    owner: CatalogOwner,
    at: CatalogRevision,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    return this.edit(owner, at, signal, disconnect);
  }

  async remoteBinding(
    userId: number,
    at: CatalogRevision,
    signal?: AbortSignal,
  ): Promise<CatalogRemoteBinding> {
    const { connectionId, expectedRevision } = checked(revisionSchema, at);
    return this.scoped({ userId }, signal, false, async (tx, scope) => {
      const row = await connection(tx, scope, connectionId, expectedRevision);
      return this.#credentials.binding(row);
    });
  }

  async current(
    owner: CatalogOwner,
    at: CatalogRevision,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const { connectionId, expectedRevision } = checked(revisionSchema, at);
      return await this.scoped(
        owner,
        signal,
        false,
        async (tx, scope) =>
          (await connection(tx, scope, connectionId, expectedRevision)).enabled,
      );
    } catch {
      return false;
    }
  }

  async publish(
    owner: CatalogOwner,
    at: CatalogRevision,
    snapshot: CatalogSnapshot,
    signal?: AbortSignal,
  ): Promise<McpDiscovery> {
    const scope = checked(ownerSchema, owner);
    checkSignal(signal);
    const data = checked(snapshotSchema(!!scope.device), snapshot);
    return this.edit(scope, at, signal, async (tx, row) => {
      allow(row.enabled);
      // A malicious endpoint may try to reflect its bearer in a name or enum.
      if (row.credential) {
        const token = this.#credentials.binding(row).credential;
        allow(token && !JSON.stringify(data.tools).includes(token));
      }
      const tools = await this.directory.replace(tx, row, data);
      const updated = await advance(tx, row, {
        protocolVersion: data.protocolVersion,
      });
      return checked(mcpDiscoverySchema, {
        protocolVersion: data.protocolVersion,
        connection: summary(updated),
        tools: this.directory.list(updated, tools),
      });
    });
  }

  async resolve(
    owner: CatalogOwner,
    toolId: string,
    signal?: AbortSignal,
  ): Promise<CatalogBinding | null> {
    try {
      return await this.scoped(owner, signal, false, (tx, scope) =>
        this.directory.resolve(tx, scope, toolId),
      );
    } catch {
      return null;
    }
  }

  async definition(
    owner: CatalogOwner,
    toolId: string,
    bindingKey: string,
    signal?: AbortSignal,
  ): Promise<DiscoveredTool | null> {
    try {
      checked(digest, bindingKey);
      return await this.scoped(owner, signal, false, async (tx, scope) => {
        const current = await this.directory.load(tx, scope, toolId);
        return current?.binding.bindingKey === bindingKey
          ? current.definition
          : null;
      });
    } catch {
      return null;
    }
  }

  async bindDevice(
    userId: number,
    deviceId: string,
    keyHash: string,
    signal?: AbortSignal,
  ): Promise<DeviceBinding> {
    checked(id, deviceId);
    checked(digest, keyHash);
    return this.scoped({ userId }, signal, true, async (tx) => {
      const { generation } = await tx.mcpDevice.create({
        data: { id: deviceId, userId, keyHash },
      });
      return Object.freeze({ deviceId, keyHash, generation });
    });
  }

  private async changeDevice(
    userId: number,
    device: DeviceBinding,
    revoke: boolean,
    signal?: AbortSignal,
  ) {
    return this.scoped({ userId, device }, signal, true, async (tx, scope) => {
      allow(scope.device);
      const { deviceId, generation, keyHash } = scope.device;
      const where = owned(scope);
      if (revoke) await tx.mcpTool.deleteMany({ where: { connection: where } });
      else
        await tx.mcpTool.updateMany({
          where: { connection: where },
          data: { enabled: false, grantHash: null },
        });
      const date = revoke ? new Date() : null;
      await tx.mcpConnection.updateMany({
        where,
        data: {
          protocolVersion: null,
          revision: { increment: 1 },
          ...(revoke ? { deletedAt: date, enabled: false } : {}),
        },
      });
      const changed = await tx.mcpDevice.update({
        where: { id: deviceId, userId, generation, keyHash, revokedAt: null },
        data: { revokedAt: date, generation: { increment: 1 } },
      });
      return Object.freeze({
        deviceId,
        keyHash,
        generation: changed.generation,
      });
    });
  }

  rotateDevice(
    userId: number,
    device: DeviceBinding,
    signal?: AbortSignal,
  ): Promise<DeviceBinding> {
    return this.changeDevice(userId, device, false, signal);
  }

  async unbindDevice(
    userId: number,
    device: DeviceBinding,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.changeDevice(userId, device, true, signal);
  }

  async createLocal(
    owner: CatalogOwner,
    label: string,
    profileHash: string,
    signal?: AbortSignal,
  ): Promise<McpConnection> {
    checked(mcpRemoteCreateSchema.shape.label, label);
    checked(digest, profileHash);
    return this.scoped(owner, signal, true, async (tx, scope) => {
      allow(scope.device);
      return summary(
        await tx.mcpConnection.create({
          data: {
            id: randomUUID(),
            serviceId: randomUUID(),
            userId: scope.userId,
            deviceId: scope.device.deviceId,
            label,
            profileHash,
          },
        }),
      );
    });
  }

  async recordSelection(
    owner: CatalogOwner,
    turn: CatalogTurn,
    selections: readonly CatalogSelection[],
    signal?: AbortSignal,
  ): Promise<void> {
    const attempt = checked(turnSchema, turn);
    const items = checked(selectionsSchema, selections);
    await this.scoped(owner, signal, true, async (tx, scope) => {
      await checkAttempt(tx, scope, attempt, true);
      const messageId = attempt.assistantId;
      const data = [];
      for (const item of items) {
        await checkDependency(tx, scope, attempt, item, true);
        const binding = await this.directory.resolve(tx, scope, item.toolId);
        allow(binding && binding.bindingKey === item.bindingKey);
        data.push({
          messageId,
          toolId: item.toolId,
          proof: selectionProof(scope, attempt, item),
        });
      }
      const count = await tx.mcpSelection.count({ where: { messageId } });
      allow(count + data.length <= 32);
      await tx.mcpSelection.createMany({ data });
    });
  }

  async historyBinding(
    owner: CatalogOwner,
    turn: CatalogTurn,
    toolId: string,
    source: CatalogSource,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const attempt = checked(turnSchema, turn);
      const origin = checked(sourceSchema, source);
      checked(mcpToolIdSchema, toolId);
      return await this.scoped(owner, signal, false, async (tx, scope) => {
        await checkAttempt(tx, scope, attempt, false);
        const prior = await tx.mcpSelection.findUnique({
          where: {
            messageId_toolId: { messageId: attempt.assistantId, toolId },
          },
        });
        if (!prior) return null;
        await checkDependency(
          tx,
          scope,
          attempt,
          { source: origin, toolId },
          false,
        );
        const binding = await this.directory.resolve(tx, scope, toolId);
        if (!binding) return null;
        const { bindingKey } = binding;
        const proof = selectionProof(scope, attempt, {
          toolId,
          source: origin,
          bindingKey,
        });
        return proof === prior.proof ? bindingKey : null;
      });
    } catch {
      return null;
    }
  }
}

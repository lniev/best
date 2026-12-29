import {
  mcpDiscoverySchema,
  mcpProtocolVersionSchema,
  mcpRemoteCreateSchema,
  mcpToolIdSchema,
  type McpDiscovery,
} from '@best/contracts';
import { describeTool, toolPublicationSchema } from '@best/mcp-client';
import { z } from 'zod';
import type {
  CatalogOwner,
  CatalogRevision,
  DeviceBinding,
  McpCatalogService,
  CatalogBinding,
} from '../catalog/index.js';
import { hash, requireDevice, type Login } from './channel.js';

export type DeviceCatalog = Pick<
  McpCatalogService,
  | 'bindDevice'
  | 'rotateDevice'
  | 'unbindDevice'
  | 'createLocal'
  | 'publish'
  | 'setToolEnabled'
  | 'resolve'
>;
export type DeviceTrust = {
  authenticate(ticket: string, signal: AbortSignal): Promise<Login | null>;
  active(login: Login, signal: AbortSignal): Promise<boolean>;
  lookup(
    userId: number,
    deviceId: string,
    signal: AbortSignal,
  ): Promise<DeviceBinding | null>;
  profile(
    owner: CatalogOwner,
    profileHash: string,
    signal: AbortSignal,
  ): Promise<CatalogRevision | null>;
};
const publication = z.strictObject({
  profileHash: hash,
  protocolVersion: mcpProtocolVersionSchema,
  tools: z.array(toolPublicationSchema).min(1).max(256),
  unsupported: z.tuple([]),
});
const selected = z.array(mcpToolIdSchema).min(1).max(256);
export class Directory {
  private proposal?: McpDiscovery;
  private snapshot?: z.infer<typeof publication>;
  private approved = new Map<string, CatalogBinding>();
  private ready?: McpDiscovery;
  constructor(
    private readonly catalog: DeviceCatalog,
    private readonly trust: DeviceTrust,
    readonly owner: CatalogOwner,
    private readonly check: () => Promise<void>,
    private readonly signal: AbortSignal,
  ) {}
  get directory() {
    requireDevice(this.ready);
    return this.ready;
  }
  private async verifyProfile(connectionId: string, revision: number) {
    requireDevice(this.snapshot && this.owner.device && !this.signal.aborted);
    await this.check();
    const current = await this.trust.profile(
      this.owner,
      this.snapshot.profileHash,
      this.signal,
    );
    requireDevice(
      current?.connectionId === connectionId &&
        current.expectedRevision === revision,
    );
    await this.check();
  }

  async publish(name: unknown, raw: unknown) {
    requireDevice(!this.snapshot && this.owner.device && !this.signal.aborted);
    const label = mcpRemoteCreateSchema.shape.label.parse(name);
    const data = publication.parse(raw);
    requireDevice(
      new Set(data.tools.map((t) => t.wireName)).size === data.tools.length,
    );
    this.snapshot = data;
    const { signal, owner, catalog } = this;
    await this.check();
    let at = await this.trust.profile(owner, data.profileHash, signal);
    await this.check();
    if (!at) {
      const created = await catalog.createLocal(
        owner,
        label,
        data.profileHash,
        signal,
      );
      requireDevice(
        created.transport === 'stdio' &&
          created.enabled &&
          !created.hasCredential &&
          created.label === label,
      );
      at = {
        connectionId: created.connectionId,
        expectedRevision: created.revision,
      };
    }
    await this.verifyProfile(at.connectionId, at.expectedRevision);
    const result = mcpDiscoverySchema.parse(
      await catalog.publish(
        owner,
        at,
        {
          protocolVersion: data.protocolVersion,
          tools: data.tools,
          unsupported: [],
        },
        signal,
      ),
    );
    await this.check();
    requireDevice(
      result.connection.transport === 'stdio' &&
        !result.connection.hasCredential &&
        result.connection.label === label &&
        result.connection.connectionId === at.connectionId &&
        result.connection.revision === at.expectedRevision + 1 &&
        result.protocolVersion === data.protocolVersion &&
        result.tools.list.length === data.tools.length &&
        result.tools.list.every((tool) => tool.status === 'disabled'),
    );
    const items = new Map(data.tools.map((item) => [item.wireName, item]));
    for (const tool of result.tools.list) {
      const item = items.get(tool.name);
      requireDevice(
        item && describeTool(item).description === tool.description,
      );
      items.delete(tool.name);
    }
    await this.verifyProfile(
      result.connection.connectionId,
      result.connection.revision,
    );
    this.proposal = result;
    return result;
  }
  async enable(raw: unknown) {
    const { signal, owner, catalog, proposal, snapshot } = this;
    requireDevice(proposal && snapshot && !this.ready);
    const ids = selected.parse(raw);
    requireDevice(
      ids.length === new Set(ids).size &&
        ids.every((id) => proposal.tools.list.some((t) => t.id === id)),
    );
    let connection = proposal.connection;
    for (const toolId of ids) {
      const previous = connection.revision;
      await this.verifyProfile(connection.connectionId, previous);
      connection = await catalog.setToolEnabled(
        owner,
        {
          connectionId: connection.connectionId,
          expectedRevision: connection.revision,
        },
        toolId,
        true,
        signal,
      );
      requireDevice(
        connection.serviceId === proposal.connection.serviceId &&
          connection.connectionId === proposal.connection.connectionId &&
          connection.revision === previous + 1 &&
          connection.label === proposal.connection.label &&
          connection.transport === 'stdio' &&
          !connection.hasCredential,
      );
    }
    // Each change increments the revision of every tool on the connection.
    const bindings: { toolId: string; wireName: string }[] = [];
    for (const toolId of ids) {
      await this.check();
      const current = await catalog.resolve(owner, toolId, signal);
      requireDevice(
        current &&
          current.tool.id === toolId &&
          current.tool.status === 'available' &&
          current.protocolVersion === snapshot.protocolVersion &&
          current.tool.transport === 'stdio' &&
          current.tool.name === current.wireName &&
          proposal.tools.list.some(
            (t) =>
              t.id === toolId &&
              t.name === current.wireName &&
              t.description === current.tool.description,
          ) &&
          snapshot.tools.some(
            (t) =>
              t.wireName === current.wireName &&
              t.definitionHash === current.definitionHash,
          ) &&
          !bindings.some((t) => t.wireName === current.wireName),
      );
      this.approved.set(toolId, current);
      bindings.push({ toolId, wireName: current.wireName });
    }
    await this.verifyProfile(connection.connectionId, connection.revision);
    this.ready = mcpDiscoverySchema.parse({
      protocolVersion: proposal.protocolVersion,
      connection,
      tools: { list: [...this.approved.values()].map((b) => b.tool) },
    });
    return [this.ready, bindings];
  }
  async resolve(toolId: string, signal: AbortSignal) {
    const pinned = this.approved.get(toolId);
    if (!this.ready || !pinned || signal.aborted) return null;
    await this.verifyProfile(
      this.ready.connection.connectionId,
      this.ready.connection.revision,
    );
    const current = await this.catalog.resolve(this.owner, toolId, signal);
    await this.check();
    return !signal.aborted &&
      current?.bindingKey === pinned.bindingKey &&
      current.wireName === pinned.wireName &&
      current.definitionHash === pinned.definitionHash &&
      current.protocolVersion === pinned.protocolVersion &&
      current.tool.status === 'available' &&
      current.tool.revision === pinned.tool.revision &&
      current.tool.connectionId === pinned.tool.connectionId &&
      current.tool.serviceId === pinned.tool.serviceId &&
      current.tool.transport === 'stdio' &&
      current.tool.id === toolId
      ? current
      : null;
  }
}

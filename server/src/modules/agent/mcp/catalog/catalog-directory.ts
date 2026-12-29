import { randomUUID } from 'node:crypto';
import {
  mcpToolAlias,
  mcpConnectionSchema,
  mcpProtocolVersionSchema,
  mcpToolIdSchema,
  mcpToolListSchema,
  mcpToolSchema,
} from '@best/contracts';
import {
  estimateMcpTokens,
  describeTool,
  restoreTool,
  type DiscoveredTool,
} from '@best/mcp-client';
import type {
  McpConnection,
  McpTool,
  Prisma,
} from '../../../../generated/prisma/client.js';
import {
  allow,
  checked,
  hash,
  logicalId,
  type CatalogBinding,
  type CatalogOwner,
  type CatalogSnapshot,
} from './catalog-policy.js';

export function owned(owner: CatalogOwner) {
  return {
    userId: owner.userId,
    deviceId: owner.device?.deviceId ?? null,
    deletedAt: null,
  };
}

export function summary(row: McpConnection) {
  return checked(mcpConnectionSchema, {
    connectionId: row.id,
    serviceId: row.serviceId,
    revision: row.revision,
    label: row.label,
    transport: row.deviceId ? 'stdio' : 'streamable-http',
    hasCredential: row.credential !== null,
    enabled: row.enabled,
    status: !row.enabled
      ? 'disabled'
      : row.protocolVersion
        ? 'available'
        : 'disconnected',
  });
}

// This digest represents the user's decision about a specific declaration.
// A connection revision separately fences in-flight calls and history. Adding
// another tool on the same connection must not grant or revoke this one.
function approval(row: McpConnection, tool: McpTool, protocolVersion: string) {
  return hash([
    'mcp-personal-read-v1',
    row.userId,
    row.id,
    row.serviceId,
    row.endpoint,
    row.credentialRevision,
    row.deviceId,
    row.profileHash,
    protocolVersion,
    tool.id,
    tool.version,
    tool.wireHash,
    tool.definitionHash,
  ]);
}

function restore(row: McpConnection, tool: McpTool) {
  if (row.id !== tool.connectionId) return;
  const definition = restoreTool(tool.publication);
  if (
    definition &&
    definition.definitionHash === tool.definitionHash &&
    hash([definition.wireName]) === tool.wireHash
  )
    return definition;
}

export class CatalogDirectory {
  private project(
    row: McpConnection,
    tool: McpTool,
    definition: DiscoveredTool,
  ) {
    const { connectionId, serviceId, revision, transport, status } =
      summary(row);
    const enabled =
      tool.enabled &&
      row.protocolVersion &&
      tool.grantHash === approval(row, tool, row.protocolVersion);
    const { wireName, definitionHash, declaration } = definition;
    const { name, description } = describeTool({
      wireName,
      definitionHash,
      declaration,
    });
    return checked(mcpToolSchema, {
      id: logicalId(tool),
      connectionId,
      serviceId,
      revision,
      transport,
      name,
      description,
      effect: 'read',
      status: status === 'available' && !enabled ? 'disabled' : status,
    });
  }

  list(row: McpConnection, tools: McpTool[]) {
    return checked(mcpToolListSchema, {
      list: tools.flatMap((tool) => {
        const definition = restore(row, tool);
        return definition ? [this.project(row, tool, definition)] : [];
      }),
    });
  }

  async toolUsage(
    row: McpConnection,
    tools: McpTool[],
  ): Promise<{ toolCount?: number; toolTokens?: number }> {
    if (!row.enabled || row.deviceId !== null || row.deletedAt !== null)
      return {};
    const version =
      row.protocolVersion == null
        ? undefined
        : mcpProtocolVersionSchema.safeParse(row.protocolVersion);
    if (!version?.success) return {};
    const items: {
      name: string;
      description?: string;
      inputSchema: unknown;
    }[] = [];
    for (const tool of tools) {
      if (!tool.enabled || tool.connectionId !== row.id) continue;
      try {
        const definition = restore(row, tool);
        if (!definition) continue;
        const projected = this.project(row, tool, definition);
        if (!projected || projected.status !== 'available') continue;
        items.push({
          name: mcpToolAlias(projected.id),
          description: projected.description,
          inputSchema: definition.declaration.inputSchema,
        });
        if (items.length > 256) return {};
      } catch {
        continue;
      }
    }
    const toolCount = items.length;
    if (toolCount === 0) return {};
    try {
      const tokens = await estimateMcpTokens(items);
      if (tokens === undefined || !Number.isSafeInteger(tokens) || tokens < 0)
        return { toolCount };
      return { toolCount, toolTokens: tokens };
    } catch {
      return { toolCount };
    }
  }

  confirm(row: McpConnection, tool: McpTool) {
    allow(row.enabled && row.protocolVersion && restore(row, tool));
    return approval(row, tool, row.protocolVersion);
  }

  async replace(
    tx: Prisma.TransactionClient,
    row: McpConnection,
    snapshot: CatalogSnapshot,
  ) {
    const where = { connectionId: row.id };
    const prior = await tx.mcpTool.findMany({ where });
    const byName = new Map(prior.map((tool) => [tool.wireHash, tool]));
    const data = snapshot.tools.map((publication) => {
      const { wireName, definitionHash } = publication;
      const wireHash = hash([wireName]);
      const old = byName.get(wireHash);
      const sameDefinition = old?.definitionHash === definitionHash;
      // Local approvals belong to a live host lease and must never be inherited.
      const keep =
        !row.deviceId &&
        old?.enabled &&
        sameDefinition &&
        old.grantHash === approval(row, old, snapshot.protocolVersion) &&
        !!restore(row, old);
      return {
        ...where,
        id: old?.id ?? randomUUID(),
        wireHash,
        definitionHash,
        publication,
        version: old ? old.version + (sameDefinition ? 0 : 1) : 1,
        enabled: !!keep,
        grantHash: keep ? old.grantHash : null,
      };
    });
    await tx.mcpTool.deleteMany({ where });
    if (data.length) await tx.mcpTool.createMany({ data });
    return data;
  }

  async resolve(
    tx: Prisma.TransactionClient,
    owner: CatalogOwner,
    toolId: string,
  ): Promise<CatalogBinding | null> {
    return (await this.load(tx, owner, toolId))?.binding ?? null;
  }

  async load(
    tx: Prisma.TransactionClient,
    owner: CatalogOwner,
    toolId: string,
  ) {
    const id = checked(mcpToolIdSchema, toolId).slice(5, 37);
    const tool = await tx.mcpTool.findFirst({
      where: {
        id,
        enabled: true,
        connection: {
          ...owned(owner),
          enabled: true,
          protocolVersion: { not: null },
        },
      },
      include: { connection: true },
    });
    if (!tool || logicalId(tool) !== toolId) return null;
    const row = tool.connection;
    const definition = restore(row, tool);
    if (!definition) return null;
    const item = this.project(row, tool, definition);
    if (item.status !== 'available') return null;
    const protocolVersion = checked(
      mcpProtocolVersionSchema,
      row.protocolVersion,
    );
    const bindingKey = hash([
      'mcp-binding-v2',
      owner.userId,
      owner.device?.deviceId,
      owner.device?.generation,
      owner.device?.keyHash,
      row.id,
      row.serviceId,
      row.revision,
      protocolVersion,
      toolId,
      tool.grantHash,
    ]);
    const binding = Object.freeze({
      tool: Object.freeze(item),
      wireName: definition.wireName,
      definitionHash: tool.definitionHash,
      bindingKey,
      protocolVersion,
    });
    return { binding, definition };
  }
}

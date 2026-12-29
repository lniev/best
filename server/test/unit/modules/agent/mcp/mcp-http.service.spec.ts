import { randomUUID } from 'node:crypto';
import {
  compileTool,
  describeTool,
  publishTool,
  restoreTool,
} from '@best/mcp-client';
import { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../../../../src/database/prisma.service.js';
import type {
  McpConnection,
  McpTool,
} from '../../../../../src/generated/prisma/client.js';
import { AuthSessionLifecycle } from '../../../../../src/modules/auth/auth-session-lifecycle.js';
import { McpApprovalService } from '../../../../../src/modules/agent/mcp/approval/index.js';
import { McpCatalogService } from '../../../../../src/modules/agent/mcp/catalog/index.js';
import {
  hash,
  logicalId,
} from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import { DeviceHost } from '../../../../../src/modules/agent/mcp/device-host/index.js';
import { McpManagementService } from '../../../../../src/modules/agent/mcp/management/mcp-management.service.js';
import { McpHttpService } from '../../../../../src/modules/agent/mcp/mcp-http.service.js';

const shape = (key: string) => ({
  type: 'object',
  properties: { [key]: { type: 'number' } },
  required: [key],
  additionalProperties: false,
});
const raw = {
  name: 'convert',
  annotations: { readOnlyHint: true },
  inputSchema: shape('m'),
  outputSchema: shape('cm'),
};
const discovered = compileTool(raw, raw.name)!;
const publication = publishTool(discovered);
const login = { userId: 7, sessionId: randomUUID() };
const endpoint = 'https://converter.example.org/mcp';

describe('MCP HTTP personal definitions', () => {
  it('requires a real restricted declaration and rejects legacy digests and malformed or duplicate tools', async () => {
    const tool = restoreTool(publication)!;
    expect(tool.definitionHash).toBe(
      '18824d8cf52e1ea50ec6d6d94e333ff483b7209445ecac859ff2035bb321fba4',
    );
    expect(tool.input.safeParse({ m: 1.25 }).success).toBe(true);
    expect(tool.output.safeParse({ m: 1.25 }).success).toBe(false);
    expect(
      compileTool({ ...raw, inputSchema: { $ref: 'private' } }, raw.name),
    ).toBeUndefined();
    expect(compileTool({ ...raw, annotations: {} }, raw.name)).toBeUndefined();
    for (const value of [
      'private-invalid-json',
      { wireName: raw.name, definitionHash: publication.definitionHash },
      [raw, raw],
    ]) {
      expect(restoreTool(value)).toBeUndefined();
    }
    const catalog = new McpCatalogService({} as PrismaService);
    await expect(
      catalog.publish(
        { userId: login.userId },
        { connectionId: randomUUID(), expectedRevision: 1 },
        {
          protocolVersion: '2025-11-25',
          tools: [discovered, discovered],
          unsupported: [],
        },
      ),
    ).rejects.toMatchObject({ reason: 'invalid' });
  });

  it('projects only the current personal choice for this owner, endpoint and definition', async () => {
    const row: McpConnection = {
      id: randomUUID(),
      serviceId: randomUUID(),
      userId: login.userId,
      endpoint,
      label: '换算',
      revision: 2,
      enabled: true,
      protocolVersion: '2025-11-25',
      credential: null,
      credentialRevision: 1,
      deviceId: null,
      profileHash: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    };
    const tool: McpTool = {
      id: randomUUID(),
      connectionId: row.id,
      wireHash: hash([raw.name]),
      definitionHash: publication.definitionHash,
      version: 1,
      publication,
      enabled: false,
      grantHash: null,
    };
    const tx = {
      $queryRaw: async (sql: TemplateStringsArray) =>
        sql[0].includes('FROM users') ? [{ id: login.userId }] : [],
      $executeRaw: async () => 0,
      mcpConnection: {
        findMany: vi.fn(
          async ({
            where,
          }: {
            where: { userId: number; deviceId: string | null };
          }) =>
            where.userId === row.userId && where.deviceId === null ? [row] : [],
        ),
        findFirst: async () => row,
        update: async () => {
          row.revision++;
          return row;
        },
      },
      mcpTool: {
        findMany: async () => [tool],
        update: async ({
          data,
        }: {
          data: Pick<McpTool, 'enabled' | 'grantHash'>;
        }) => Object.assign(tool, data),
        findFirst: async () => ({ ...tool, connection: row }),
      },
    };
    const db = {
      authSession: {
        findFirst: async () => ({ expiresAt: new Date(Date.now() + 60000) }),
      },
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    } as unknown as PrismaService;
    const jwt = new JwtService();
    const sessions = new AuthSessionLifecycle(db, jwt);
    const catalog = new McpCatalogService(db);
    const approvals = new McpApprovalService(db, catalog, jwt);
    const http = new McpHttpService(
      sessions,
      approvals,
      new McpManagementService(catalog, approvals),
      catalog,
      new DeviceHost(db, catalog, sessions, null),
    );
    const signal = new AbortController().signal;
    const read = () => http.skillTools(login, signal);
    const enable = (enabled: boolean) =>
      catalog.setToolEnabled(
        { userId: login.userId },
        { connectionId: row.id, expectedRevision: row.revision },
        logicalId(tool),
        enabled,
        signal,
      );
    const lookup = vi.spyOn(catalog, 'definition');
    expect(await read()).toEqual({ list: [] });
    expect(lookup).not.toHaveBeenCalled();
    await enable(true);
    expect(await read()).toEqual({
      list: [
        {
          id: logicalId(tool),
          ...describeTool(publication),
          effect: 'read',
          status: 'available',
        },
      ],
    });
    expect(await http.skillTools({ ...login, userId: 8 }, signal)).toEqual({
      list: [],
    });
    expect(lookup).toHaveBeenCalledOnce();
    await enable(false);
    expect(tool.grantHash).toBeNull();
    expect(await read()).toEqual({ list: [] });
    expect(await read()).toEqual({ list: [] });
    expect(lookup).toHaveBeenCalledOnce();
    await enable(true);
    const once = lookup.mock.calls.length;
    lookup.mockResolvedValueOnce(null);
    expect(await read()).toEqual({ list: [] });
    expect(lookup.mock.calls.length).toBe(once + 1);
    expect((await read()).list).toHaveLength(1);
    tool.publication = null;
    expect(await read()).toEqual({ list: [] });
    tool.publication = publication;
    row.endpoint = 'https://other.example.org/mcp';
    expect(await read()).toEqual({ list: [] });
    row.endpoint = endpoint;
    tool.grantHash = 'f'.repeat(64);
    expect(await read()).toEqual({ list: [] });
    await expect(http.skillTools(login, AbortSignal.abort())).rejects.toThrow();
    sessions.onModuleDestroy();
  });
});

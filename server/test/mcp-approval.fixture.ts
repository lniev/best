import { randomBytes, randomUUID } from 'node:crypto';
import { type McpApprovalPreview, type McpDecision } from '@best/contracts';
import { JwtService } from '@nestjs/jwt';
import { expect, vi } from 'vitest';
import type { PrismaService } from '../src/database/prisma.service.js';
import {
  McpApprovalService,
  type RemoteApprovalRun,
} from '../src/modules/agent/mcp/approval/index.js';
import type {
  CatalogBinding,
  McpCatalogService,
} from '../src/modules/agent/mcp/catalog/index.js';

export function approvalFixture() {
  const login = { userId: 41, sessionId: randomUUID() };
  const turn = { conversationId: randomUUID(), assistantId: randomUUID() };
  const controller = new AbortController();
  const connection = {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 3,
    transport: 'streamable-http' as const,
    status: 'available' as const,
  };
  const binding: CatalogBinding = {
    tool: {
      ...connection,
      id: 'mcp.t' + randomUUID().replaceAll('-', '') + '@2',
      name: '单位换算',
      description: '转换长度',
      effect: 'read',
    },
    wireName: 'convert',
    definitionHash: 'f'.repeat(64),
    bindingKey: 'a'.repeat(64),
    protocolVersion: '2026-07-28',
  };
  const remote = Object.defineProperty(
    {
      ownerId: login.userId,
      connectionId: connection.connectionId,
      serviceId: connection.serviceId,
      revision: connection.revision,
      endpoint: 'https://clock.example.org/mcp/v1',
    },
    'credential',
    { value: 'synthetic-remote-only' },
  );
  const catalog = {
    resolve: vi.fn(async () => binding),
    list: vi.fn(async () => [
      { ...connection, label: '换算服务', enabled: true, hasCredential: true },
    ]),
    historyBinding: vi.fn(
      async (): Promise<string | null> => binding.bindingKey,
    ),
    remoteBinding: vi.fn(async () => remote),
    invalidate: vi.fn(async () => {}),
  };
  const sessions = new Map([[login.sessionId as string, login.userId]]);
  const prisma = {
    authSession: {
      findFirst: vi.fn(
        async ({ where }: { where: { id: string; userId: number } }) =>
          sessions.get(where.id) === where.userId ? { id: where.id } : null,
      ),
    },
    message: {
      findFirst: vi.fn(
        async (): Promise<{
          conversation: { model: { name: string } };
        } | null> => ({ conversation: { model: { name: '测试模型' } } }),
      ),
    },
  };
  const jwt = new JwtService({
    secret: randomBytes(32),
    signOptions: { algorithm: 'HS256', expiresIn: 90 },
    verifyOptions: { algorithms: ['HS256'] },
  });
  const run: RemoteApprovalRun = {
    login,
    turn,
    reference: {
      id: randomUUID(),
      providerId: 'private-provider',
      modelKey: 'private-key',
      maxOutputTokens: 512,
    },
    selection: { toolId: binding.tool.id, bindingKey: binding.bindingKey },
    arguments: { metres: 1.25 },
    signal: controller.signal,
    source: { kind: 'direct' },
    authorize: vi.fn(async () => true),
    pending: vi.fn(async () => {}),
    running: vi.fn(async () => {}),
  };
  const approvals = new McpApprovalService(
    prisma as unknown as PrismaService,
    catalog as unknown as McpCatalogService,
    jwt,
  );
  async function pending(phase: McpDecision['phase'] = 'invoke') {
    return vi.waitFor(
      async () => {
        const { list } = await approvals.list(login);
        expect(list[0]?.phase).toBe(phase);
        return list[0];
      },
      { interval: 5 },
    );
  }
  return {
    login,
    controller,
    run,
    binding,
    remote,
    sessions,
    catalog,
    prisma,
    jwt,
    approvals,
    pending,
  };
}

export function decision(
  { approvalId, callId, phase }: McpApprovalPreview,
  decision: McpDecision['decision'] = 'allow',
): McpDecision {
  return { approvalId, callId, phase, decision };
}

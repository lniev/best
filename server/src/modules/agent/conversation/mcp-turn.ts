import {
  ErrorCode,
  mcpSelectionSchema,
  type McpSelection,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { ModelCatalogService } from '../../admin/model/model-catalog.service.js';
import type {
  AuthLogin,
  AuthSessionLifecycle,
} from '../../auth/auth-session-lifecycle.js';
import type { McpCatalogService } from '../mcp/catalog/index.js';
import type { DeviceTurn } from '../mcp/device/index.js';
import { parseMetadata } from '../skill/skill-package.js';
import type { McpHistoryAccess } from './tool-history.js';

export type TurnContext = Readonly<{
  login: AuthLogin;
  signal: AbortSignal;
  claim?: (assistantId: string, signal: AbortSignal) => Promise<DeviceTurn>;
  runOwner?: string;
}>;
export type HistoryContext = Omit<TurnContext, 'claim'> & {
  device?: DeviceTurn;
};

function deny(): never {
  throw new BusinessException(ErrorCode.FORBIDDEN);
}

export function requestedMcp(value: unknown) {
  if (value == null) return;
  const result = mcpSelectionSchema.safeParse(value);
  if (!result.success) throw new BusinessException(ErrorCode.CONFLICT);
  return result.data;
}

// Model admission already holds a share lock on this user, serializing with
// N's catalog writers. Never run a nested catalog transaction under that lock.
// This checks intent only. The actual device proof arrives after admission.
export async function admitMcp(
  tx: Prisma.TransactionClient,
  userId: number,
  selection: McpSelection | undefined,
  context?: TurnContext,
) {
  if (!selection) return [];
  if (!context || context.login.userId !== userId || context.signal.aborted)
    deny();
  const session = await tx.authSession.findFirst({
    where: {
      id: context.login.sessionId,
      userId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
      user: { isActive: true },
    },
    select: { id: true },
  });
  if (!session || session.id !== context.login.sessionId) deny();
  const rows = await tx.mcpTool.findMany({
    where: {
      id: { in: selection.toolIds.map((id) => id.slice(5, 37)) },
      enabled: true,
      grantHash: { not: null },
      connection: {
        userId,
        deletedAt: null,
        enabled: true,
        protocolVersion: { not: null },
        OR: [
          { deviceId: null },
          ...(typeof context.claim === 'function'
            ? [{ device: { userId, revokedAt: null } }]
            : []),
        ],
      },
    },
    select: {
      id: true,
      version: true,
      connection: {
        select: { id: true, serviceId: true, revision: true, deviceId: true },
      },
    },
  });
  if (context.signal.aborted || rows.length !== selection.toolIds.length)
    deny();
  const local = [];
  for (const { id, version, connection } of rows) {
    const toolId = 'mcp.t' + id.replaceAll('-', '') + '@' + version;
    if (!selection.toolIds.includes(toolId)) deny();
    if (connection.deviceId) local.push({ toolId, connection });
  }
  return local;
}

export function turnBinding(
  userId: number,
  context: TurnContext | undefined,
  local: Awaited<ReturnType<typeof admitMcp>>,
) {
  let bound: HistoryContext | undefined;
  return {
    current: () => bound,
    bindMcp(
      this: void,
      login: AuthLogin,
      device: DeviceTurn | undefined,
      signal: AbortSignal,
    ) {
      if (
        bound ||
        !context ||
        context.login.userId !== userId ||
        login.userId !== userId ||
        login.sessionId !== context.login.sessionId ||
        context.signal.aborted ||
        signal.aborted ||
        !!device !== (typeof context.claim === 'function') ||
        (device &&
          (!device.owner.device ||
            device.owner.userId !== userId ||
            device.signal.aborted)) ||
        local.some(
          ({ toolId, connection }) =>
            !device ||
            device.owner.device?.deviceId !== connection.deviceId ||
            !device.directory.tools.list.some(
              (tool) =>
                tool.id === toolId &&
                tool.connectionId === connection.id &&
                tool.serviceId === connection.serviceId &&
                tool.revision === connection.revision &&
                tool.transport === 'stdio' &&
                tool.status === 'available',
            ),
        )
      )
        deny();
      bound = {
        login: Object.freeze({ ...login }),
        device,
        signal: AbortSignal.any([
          context.signal,
          signal,
          ...(device ? [device.signal] : []),
        ]),
      };
    },
  };
}

// The adapter can inspect the original question and live bindings, but
// cannot claim a device, recreate an approval, or invoke any tool.
export function mcpHistoryAccess(
  db: PrismaService,
  models: ModelCatalogService,
  catalog?: McpCatalogService,
  sessions?: AuthSessionLifecycle,
  context?: HistoryContext,
): McpHistoryAccess | undefined {
  if (!catalog || !sessions || !context) return;
  const { login, device } = context;
  return async ({ identity, source, destination }, parent) => {
    const { userId, conversationId, assistantId } = identity;
    const { id, origin, modelId } = source;
    const signal = AbortSignal.any([context.signal, parent]);
    if (
      !modelId ||
      login.userId !== userId ||
      !(await sessions.active(login, signal))
    )
      return null;
    const row = await db.message.findFirst({
      where: {
        id: assistantId,
        role: 'assistant',
        conversationId,
        conversation: { userId, deletedAt: null },
        OR: [
          { modelId },
          { modelId: null, conversation: { creationModelId: modelId } },
          { modelId: null, conversation: { creationModelId: null, modelId } },
        ],
        parent: { role: 'user', status: 'completed' },
      },
      select: {
        parent: { select: { requestedMcp: true } },
        skillUse: {
          select: {
            activated: true,
            snapshot: { select: { packageMetadata: true } },
          },
        },
        toolHistory: true,
        mcpHistoryHash: true,
      },
    });
    if (
      !row?.parent ||
      (origin.kind === 'direct' &&
        !requestedMcp(row.parent.requestedMcp)?.toolIds.includes(id))
    )
      return null;
    // An activated dependency wins even if the same tool was also checked
    // explicitly. A direct proof must never bypass a missing skill grant.
    if (origin.kind === 'direct' && row.skillUse?.activated) {
      const { requires = [], optional = [] } = parseMetadata(
        row.skillUse.snapshot.packageMetadata,
      );
      if (requires.includes(id) || optional.includes(id)) return null;
    }
    signal.throwIfAborted();
    const actual = await db.$transaction((tx) =>
      models.resolveModel(tx, userId, modelId),
    );
    if (actual.id !== modelId) return null;
    if (destination.kind === 'model') {
      const ref = destination.reference;
      if (
        actual.id !== ref.id ||
        actual.providerId !== ref.providerId ||
        actual.modelKey !== ref.modelKey ||
        actual.maxOutputTokens !== ref.maxOutputTokens
      )
        return null;
    }
    const local = device?.directory.tools.list.some((tool) => tool.id === id);
    const owner = local && device ? device.owner : { userId };
    const binding =
      local && device
        ? await device.resolve(id, signal)
        : await catalog.resolve(owner, id, signal);
    if (
      !binding ||
      binding.tool.id !== id ||
      binding.tool.status !== 'available' ||
      binding.tool.transport !== (local ? 'stdio' : 'streamable-http')
    )
      return null;
    const { connectionId, serviceId, revision, name } = binding.tool;
    const connection = await db.mcpConnection.findFirst({
      where: {
        id: connectionId,
        userId,
        serviceId,
        revision,
        deviceId: owner.device?.deviceId ?? null,
        enabled: true,
        deletedAt: null,
      },
      select: { label: true },
    });
    if (!connection) return null;
    const key = await catalog.historyBinding(
      owner,
      { conversationId, assistantId },
      id,
      origin,
      signal,
    );
    if (
      !key ||
      key !== binding.bindingKey ||
      !(await sessions.active(login, signal))
    )
      return null;
    signal.throwIfAborted();
    return {
      key,
      name,
      service: connection.label,
      connection: local ? 'local' : 'remote',
      original: row,
    };
  };
}

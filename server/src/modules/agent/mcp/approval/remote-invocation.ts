import { isDeepStrictEqual } from 'node:util';
import {
  CLOUD_TOOL_LIMITS,
  mcpInvocationSchema,
  mcpResultSchema,
  type McpInvocation,
  type McpResult,
} from '@best/contracts';
import { McpClientError, type DiscoveredTool } from '@best/mcp-client';
import type { PrismaService } from '../../../../database/prisma.service.js';
import {
  isPluginTurn,
  readEnvelope,
  loginHash,
  modelHash,
  type PluginEnvelope,
} from '../../conversation/plugin-chat-proof.js';
import type { ModelReference } from '../../model/model.service.js';
import type {
  CatalogSource,
  CatalogTurn,
  McpCatalogService,
  CatalogBinding,
  CatalogRemoteBinding,
} from '../catalog/index.js';
import { createRemoteMcpClient } from '../remote/remote-client.js';
import type { ApprovalAttempt, ApprovalLogin } from './approval-attempt.js';

export type RemoteApprovalRun = {
  login: ApprovalLogin;
  turn: CatalogTurn;
  reference: ModelReference;
  source: CatalogSource;
  selection: { toolId: string; bindingKey: string };
  arguments: Record<string, unknown>;
  signal: AbortSignal;
  authorize: (signal: AbortSignal) => Promise<boolean>;
  waiting?: (phase: 'invoke' | 'release', active: boolean) => void;
  pending?: (
    details: { service: string; name: string; inputCount: number },
    signal: AbortSignal,
  ) => Promise<void>;
  running?: (signal: AbortSignal) => Promise<void>;
  autoForEnabledTool?: true;
};

function requireAccess(condition: unknown): asserts condition {
  if (!condition) throw new McpClientError('denied');
}

// Reject reflected credentials, including common encodings, instead of
// mutating a payload after review. Arbitrary transformations by a malicious
// peer still require a trusted per-definition grant and a scoped credential.
export function protect(value: unknown, credential?: string) {
  if (!credential) return;
  const bytes = Buffer.from(credential);
  const forms = new Set([
    credential,
    encodeURIComponent(credential),
    bytes.toString('base64'),
    bytes.toString('base64url'),
    bytes.toString('hex'),
  ]);
  const serialized = JSON.stringify(value);
  for (const form of forms)
    if (serialized.includes(form)) throw new McpClientError('invalid');
}

export async function activeLogin(
  prisma: PrismaService,
  { userId, sessionId }: ApprovalLogin,
) {
  return !!(await prisma.authSession.findFirst({
    where: {
      id: sessionId,
      userId,
      revokedAt: null,
      expiresAt: { gt: new Date() },
      user: { isActive: true },
    },
    select: { id: true },
  }));
}

export async function currentModel(
  prisma: PrismaService,
  run: Pick<RemoteApprovalRun, 'login' | 'turn' | 'reference'>,
  protocol: 1 | 2 = 1,
  verify?: (proof: PluginEnvelope) => void,
) {
  const {
    login: { userId },
    turn,
    reference: { id, providerId, modelKey, maxOutputTokens },
  } = run;
  const row = await prisma.message.findFirst({
    where: {
      id: turn.assistantId,
      conversationId: turn.conversationId,
      role: 'assistant',
      status: 'generating',
      conversation: {
        userId,
        deletedAt: null,
        model: {
          id,
          providerId,
          modelKey,
          maxOutputTokens,
          enabled: true,
          OR: [
            { scope: 'all' },
            { scope: 'selected', users: { some: { userId } } },
          ],
        },
      },
    },
    select: {
      id: true,
      toolHistory: true,
      mcpHistoryHash: true,
      conversation: { select: { model: { select: { name: true } } } },
    },
  });
  if (!row) return;
  // A legacy turn may inherit protected history, but only the new route has admission.
  const envelope = readEnvelope(row);
  if (isPluginTurn(row.toolHistory) && !envelope) return;
  const admission = envelope?.admission;
  if (
    protocol === 1
      ? !!admission
      : !admission ||
        admission.loginHash !== loginHash(run.login) ||
        admission.modelHash !== modelHash(run.reference)
  )
    return;
  if (envelope) verify?.(envelope);
  return row.conversation.model.name;
}

export async function invokeRemote(
  prisma: PrismaService,
  catalog: McpCatalogService,
  attempt: ApprovalAttempt,
  run: RemoteApprovalRun,
  callId: string,
): Promise<McpResult> {
  const { login, turn, source, selection, reference } = run;
  const { userId } = login;
  const owner = { userId };
  const { signal } = attempt;
  const { toolId, bindingKey } = selection;
  attempt.assertLive();
  const binding = await catalog.resolve(owner, toolId, signal);
  requireAccess(binding && binding.bindingKey === bindingKey);
  const { tool } = binding;
  const { connectionId, serviceId, revision, name } = tool;
  requireAccess(
    tool.id === toolId &&
      tool.transport === 'streamable-http' &&
      tool.status === 'available' &&
      tool.effect === 'read',
  );
  attempt.connectionId = connectionId;
  const parsed = mcpInvocationSchema.safeParse({
    ...turn,
    toolId,
    callId,
    connectionId,
    serviceId,
    revision,
    arguments: run.arguments,
  });
  if (
    !parsed.success ||
    !isDeepStrictEqual(parsed.data.arguments, run.arguments)
  )
    throw new McpClientError('invalid');
  const invocation = parsed.data;
  const at = { connectionId, expectedRevision: revision };
  const [connection, modelName, remote] = await Promise.all([
    catalog
      .list(owner, signal)
      .then((rows) => rows.find((row) => row.connectionId === connectionId)),
    currentModel(prisma, run),
    catalog.remoteBinding(userId, at, signal),
  ]);
  requireAccess(
    connection &&
      modelName &&
      connection.enabled &&
      connection.status === 'available' &&
      connection.transport === 'streamable-http' &&
      connection.serviceId === serviceId &&
      connection.revision === revision &&
      remote.ownerId === userId &&
      remote.connectionId === connectionId &&
      remote.serviceId === serviceId &&
      remote.revision === revision &&
      connection.hasCredential === (remote.credential !== undefined),
  );

  // N's historyBinding also resolves the live tool. Its key covers the owner,
  // endpoint, credential generation, read grant, exact definition and revision.
  const check = async (scope: AbortSignal) => {
    scope.throwIfAborted();
    attempt.assertLive();
    const [active, model, key, authorized] = await Promise.all([
      activeLogin(prisma, login),
      currentModel(prisma, run),
      catalog.historyBinding(owner, turn, toolId, source, scope),
      run.authorize(scope),
    ]);
    scope.throwIfAborted();
    attempt.assertLive();
    requireAccess(
      active &&
        model === modelName &&
        key === bindingKey &&
        authorized === true,
    );
  };
  const service = connection.label;
  const details = {
    ...invocation,
    service,
    name,
    origin: new URL(remote.endpoint).origin,
    hasCredential: connection.hasCredential,
    modelId: reference.id,
    modelName,
    source,
  };
  protect(details, remote.credential);
  await check(signal);
  await run.pending?.(
    { name, service, inputCount: Object.keys(invocation.arguments).length },
    signal,
  );
  await check(signal);
  await attempt.confirm(details, check);
  await check(signal);
  const result = await dispatch(
    catalog,
    attempt,
    run,
    remote,
    binding,
    invocation,
    check,
  );
  await check(signal);
  protect(result.output, remote.credential);
  await attempt.confirm(details, check, result);
  await check(signal);
  return result;
}

// Only reachable after the invocation decision. Neither HTTP action accepts a
// destination, declaration, replacement payload or executable callback.
export async function dispatch(
  catalog: McpCatalogService,
  attempt: Pick<ApprovalAttempt, 'signal'>,
  run: Pick<RemoteApprovalRun, 'login' | 'running'>,
  remote: CatalogRemoteBinding,
  binding: CatalogBinding,
  invocation: McpInvocation,
  check: (signal: AbortSignal) => Promise<void>,
  declaration?: DiscoveredTool['declaration'],
) {
  const { wireName, definitionHash, protocolVersion } = binding;
  const { userId } = run.login;
  const { signal } = attempt;
  let invalidated = false;
  let lostAccess = false;
  let stage: 'discover' | 'call' | undefined = 'discover';
  const client = createRemoteMcpClient(
    {
      userId,
      signal,
      binding: remote,
      isAuthorized: async (operation, scope) => {
        if (
          invalidated ||
          operation.kind !== stage ||
          (operation.kind === 'call' &&
            (operation.wireName !== wireName ||
              operation.definitionHash !== definitionHash ||
              !isDeepStrictEqual(operation.invocation, invocation)))
        )
          return false;
        try {
          await check(scope);
        } catch (error) {
          // Losing one chat link during a transport check is not evidence
          // against the underlying service or any independent grant.
          lostAccess = true;
          throw error;
        }
        return !invalidated && stage === operation.kind;
      },
    },
    {
      protocolVersion,
      timeoutMs: CLOUD_TOOL_LIMITS.timeoutMs,
      onInvalidated() {
        invalidated = true;
      },
    },
  );
  let received: McpResult;
  try {
    const snapshot = await client.discover(signal);
    stage = undefined;
    const tool = snapshot.tools.find((item) => item.wireName === wireName);
    if (
      invalidated ||
      snapshot.protocolVersion !== protocolVersion ||
      !tool ||
      tool.definitionHash !== definitionHash ||
      (declaration !== undefined &&
        !isDeepStrictEqual(tool.declaration, declaration))
    ) {
      invalidated = true;
      throw new McpClientError('unavailable');
    }
    const input = tool.input.strict().safeParse(invocation.arguments);
    if (!input.success || !isDeepStrictEqual(input.data, invocation.arguments))
      throw new McpClientError('invalid');
    await check(signal);
    await run.running?.(signal);
    await check(signal);
    requireAccess(!invalidated);
    stage = 'call';
    const result = mcpResultSchema.safeParse(
      await client.call(tool, structuredClone(invocation), signal),
    );
    stage = undefined;
    requireAccess(!invalidated);
    if (!result.success || result.data.callId !== invocation.callId)
      throw new McpClientError('invalid');
    const output = tool.output.strict().safeParse(result.data.output);
    if (!output.success || !isDeepStrictEqual(output.data, result.data.output))
      throw new McpClientError('invalid');
    received = result.data;
  } finally {
    stage = undefined;
    try {
      await client.close();
    } finally {
      if (
        invalidated &&
        !signal.aborted &&
        !(declaration !== undefined && lostAccess)
      ) {
        // CAS against the old revision only. A newer discovery must survive.
        await catalog
          .invalidate(
            { userId },
            {
              connectionId: remote.connectionId,
              expectedRevision: remote.revision,
            },
            signal,
          )
          .catch(() => {});
      }
    }
  }
  requireAccess(!invalidated);
  return received;
}

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  automationInvocationSchema,
  automationSpecSchema,
  ErrorCode,
  mcpInvocationSchema,
  mcpResultSchema,
  type AutomationSpec,
} from '@best/contracts';
import { createSubscriptionMcpClient } from '@best/mcp-client';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { McpCatalogService } from '../mcp/catalog/index.js';
import { createHttpsTransport } from '../mcp/remote/https-transport.js';
import { remoteTarget } from '../mcp/remote/target.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';

export type AutomationContext = {
  subscriptionId: string;
  runId: string;
  token: string;
};

function requireAccess(value: unknown): asserts value {
  if (!value) throw new BusinessException(ErrorCode.FORBIDDEN);
}

// Only a catalog publication enabled by this account is eligible. Resolving
// metadata must never connect to the server or spend a tool call.
async function resolve(
  catalog: McpCatalogService | undefined,
  userId: number,
  spec: AutomationSpec,
  signal: AbortSignal,
) {
  requireAccess(catalog && spec.executor === 'cloud' && spec.mcp);
  const owner = { userId };
  const { toolId, connectionId, serviceId, revision, args } = spec.mcp;
  const at = { connectionId, expectedRevision: revision };
  const binding = await catalog.resolve(owner, toolId, signal);
  requireAccess(
    binding &&
      binding.tool.id === toolId &&
      binding.tool.status === 'available' &&
      binding.tool.effect === 'read' &&
      binding.tool.transport === 'streamable-http' &&
      binding.tool.connectionId === connectionId &&
      binding.tool.serviceId === serviceId &&
      binding.tool.revision === revision,
  );
  const [definition, remote] = await Promise.all([
    catalog.definition(owner, toolId, binding.bindingKey, signal),
    catalog.remoteBinding(userId, at, signal),
  ]);
  signal.throwIfAborted();
  requireAccess(
    definition &&
      definition.wireName === binding.wireName &&
      definition.definitionHash === binding.definitionHash &&
      remote.ownerId === userId &&
      remote.connectionId === connectionId &&
      remote.serviceId === serviceId &&
      remote.revision === revision,
  );
  const raw: unknown = JSON.parse(args);
  const input = mcpInvocationSchema.shape.arguments.safeParse(raw);
  const toolInput = definition.input.strict().safeParse(raw);
  if (
    !input.success ||
    !toolInput.success ||
    !isDeepStrictEqual(input.data, raw) ||
    !isDeepStrictEqual(toolInput.data, raw)
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  const destination = remoteTarget(remote.endpoint, remote.credential);
  return { binding, definition, destination, args: input.data };
}

async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  try {
    return await waitForOperation(signal, work);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof BusinessException) throw error;
    // Never pass through protocol details, remote credentials or raw input.
    throw new BusinessException(ErrorCode.FORBIDDEN);
  }
}

export async function validateSource(
  catalog: McpCatalogService | undefined,
  userId: number,
  spec: AutomationSpec,
) {
  if (!spec.mcp) return;
  if (!automationSpecSchema.safeParse(spec).success)
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  const signal = AbortSignal.timeout(5000);
  await bounded(signal, () => resolve(catalog, userId, spec, signal));
}

export async function readSource(
  db: PrismaService,
  catalog: McpCatalogService | undefined,
  userId: number,
  spec: AutomationSpec,
  context: AutomationContext | undefined,
  parent: AbortSignal,
) {
  if (!spec.mcp) return;
  requireAccess(
    catalog && context?.token && context.subscriptionId && context.runId,
  );
  const { subscriptionId, runId, token } = context;
  const fixed = structuredClone(spec);
  const { toolId, connectionId, serviceId, revision } = spec.mcp;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
  return bounded(signal, async () => {
    const { binding, definition, destination, args } = await resolve(
      catalog,
      userId,
      fixed,
      signal,
    );
    const invocation = automationInvocationSchema.parse({
      subscriptionId,
      runId,
      callId: randomUUID(),
      toolId,
      connectionId,
      serviceId,
      revision,
      arguments: args,
    });
    // Pin the exact source, subscription and lease, including during TLS
    // negotiation. A refreshed tool or a changed subscription needs a new run.
    let version: number | undefined;
    const authorize = async (scope: AbortSignal) => {
      scope.throwIfAborted();
      parent.throwIfAborted();
      const [live, remote] = await Promise.all([
        catalog.resolve({ userId }, toolId, scope),
        catalog.remoteBinding(
          userId,
          { connectionId, expectedRevision: revision },
          scope,
        ),
      ]);
      requireAccess(
        isDeepStrictEqual(live, binding) &&
          remote.ownerId === userId &&
          remote.connectionId === connectionId &&
          remote.serviceId === serviceId &&
          remote.revision === revision &&
          destination.credential === remote.credential &&
          isDeepStrictEqual(
            remoteTarget(remote.endpoint, remote.credential),
            destination,
          ),
      );
      const job = await db.subscriptionRun.findFirst({
        where: {
          id: runId,
          subscriptionId,
          executor: 'cloud',
          status: 'running',
          leaseToken: token,
          leaseUntil: { gt: new Date() },
          attempts: 1,
          subscription: { userId, deletedAt: null, user: { isActive: true } },
        },
        select: {
          leaseUntil: true,
          spec: true,
          manual: true,
          subscription: {
            select: { enabled: true, spec: true, version: true },
          },
        },
      });
      scope.throwIfAborted();
      parent.throwIfAborted();
      requireAccess(
        job &&
          job.leaseUntil &&
          job.leaseUntil.getTime() > Date.now() &&
          (job.manual || job.subscription.enabled) &&
          isDeepStrictEqual(job.spec, fixed) &&
          isDeepStrictEqual(job.subscription.spec, fixed) &&
          isDeepStrictEqual(spec, fixed),
      );
      version ??= job.subscription.version;
      requireAccess(version === job.subscription.version);
    };
    await authorize(signal);
    let ready = false,
      consumed = false;
    const transport = createHttpsTransport(
      destination,
      signal,
      () => authorize,
      async (scope) => {
        requireAccess(ready && !consumed);
        consumed = true;
        await authorize(scope);
      },
    );
    const client = createSubscriptionMcpClient(
      transport,
      binding.protocolVersion,
    );
    try {
      const snapshot = await client.discover(signal);
      const handle = snapshot.tools.find(
        (t) => t.wireName === binding.wireName,
      );
      requireAccess(
        snapshot.protocolVersion === binding.protocolVersion &&
          handle &&
          handle.definitionHash === binding.definitionHash &&
          isDeepStrictEqual(handle.declaration, definition.declaration),
      );
      await authorize(signal);
      ready = true;
      const result = mcpResultSchema.parse(
        await client.call(handle, invocation, signal),
      );
      ready = false;
      requireAccess(consumed && result.callId === invocation.callId);
      await authorize(signal);
      const text = JSON.stringify(result.output);
      requireAccess(
        !destination.credential || !text.includes(destination.credential),
      );
      return {
        text,
        check: async (active: AbortSignal) => {
          const limit = AbortSignal.any([active, AbortSignal.timeout(5000)]);
          await bounded(limit, () => authorize(limit));
        },
      };
    } finally {
      ready = false;
      await client.close();
    }
  });
}

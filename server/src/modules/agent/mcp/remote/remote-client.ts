import { mcpInvocationSchema, type McpInvocation } from '@best/contracts';
import {
  createMcpClient,
  McpClientError,
  type McpClient,
  type McpClientOptions,
} from '@best/mcp-client';
import { waitForOperation } from '../../runtime/wait-for-operation.js';
import { createHttpsTransport } from './https-transport.js';
import { remoteTarget } from './target.js';

export type RemoteMcpBinding = Readonly<{
  ownerId: number;
  connectionId: string;
  serviceId: string;
  revision: number;
  endpoint: string;
  credential?: string;
}>;

export type RemoteMcpOperation =
  | Readonly<{ kind: 'discover' }>
  | Readonly<{
      kind: 'call';
      wireName: string;
      definitionHash: string;
      invocation: McpInvocation;
    }>;

export type RemoteMcpContext = Readonly<{
  userId: number;
  binding: RemoteMcpBinding;
  signal: AbortSignal;
  isAuthorized: (
    operation: RemoteMcpOperation,
    signal: AbortSignal,
  ) => Promise<boolean>;
}>;

const scope = mcpInvocationSchema.pick({
  connectionId: true,
  serviceId: true,
  revision: true,
});

// The caller owns authentication, consuming each approval and checking the
// released result. This factory never accepts a URL from a model or a tool.
export function createRemoteMcpClient(
  context: RemoteMcpContext,
  options: McpClientOptions = {},
): McpClient {
  const { userId, binding, isAuthorized, signal: lifetime } = context;
  const { ownerId, connectionId, serviceId, revision, endpoint, credential } =
    binding;
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    userId !== ownerId ||
    typeof isAuthorized !== 'function'
  )
    throw new McpClientError('denied');
  if (lifetime.aborted) throw new McpClientError('cancelled');
  if (!scope.safeParse({ connectionId, serviceId, revision }).success)
    throw new McpClientError('invalid');
  const target = remoteTarget(endpoint, credential);
  const timeout = options.timeoutMs ?? 5000;
  const stopped = new AbortController();
  let active: RemoteMcpOperation | undefined;

  function authorize() {
    const operation = active;
    if (!operation || lifetime.aborted || stopped.signal.aborted)
      throw new McpClientError('denied');
    return async (signal: AbortSignal) => {
      try {
        const allowed = await waitForOperation(signal, () =>
          isAuthorized(structuredClone(operation), signal),
        );
        if (allowed === true && !lifetime.aborted && !stopped.signal.aborted)
          return;
      } catch {
        // Authorization failures must not surface their own error or input.
      }
      throw new McpClientError('denied');
    };
  }

  const transport = createHttpsTransport(target, lifetime, authorize);
  const onInvalidated = options.onInvalidated;
  const client = createMcpClient(transport, {
    ...options,
    onInvalidated() {
      lifetime.removeEventListener('abort', revoke);
      return onInvalidated?.();
    },
  });
  function revoke() {
    void close().catch(() => {});
  }
  lifetime.addEventListener('abort', revoke, { once: true });

  async function close() {
    lifetime.removeEventListener('abort', revoke);
    stopped.abort();
    // Explicit revocation also blocks any pending legacy notification.
    await Promise.all([transport.close(), client.close()]);
  }

  async function run<T>(
    operation: RemoteMcpOperation,
    parent: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    if (lifetime.aborted || parent.aborted)
      throw new McpClientError('cancelled');
    if (active || stopped.signal.aborted)
      throw new McpClientError('unavailable');
    active = operation;
    const signal = AbortSignal.any([lifetime, parent, stopped.signal]);
    const started = performance.now();
    let received = false;
    try {
      const result = await work(signal);
      received = true;
      // Do not publish a directory or release even a validated result after
      // permission changed in flight. Stay within M2's original time budget.
      const remaining = Math.floor(timeout - (performance.now() - started));
      if (remaining <= 0) throw new McpClientError('timeout');
      const deadline = AbortSignal.timeout(remaining);
      try {
        await authorize()(AbortSignal.any([signal, deadline]));
      } catch {
        throw new McpClientError(deadline.aborted ? 'timeout' : 'denied');
      }
      signal.throwIfAborted();
      return result;
    } catch (error) {
      const cancelled = signal.aborted;
      if (received && !stopped.signal.aborted) {
        // M2 already returned successfully. Invalidate its handles ourselves
        // when the final scope check fails, times out or gets cancelled.
        revoke();
        void Promise.resolve()
          .then(onInvalidated)
          .catch(() => {});
      }
      if (cancelled) throw new McpClientError('cancelled');
      if (error instanceof McpClientError) throw error;
      throw new McpClientError('unavailable');
    } finally {
      active = undefined;
    }
  }

  return {
    close,
    discover(signal) {
      return run({ kind: 'discover' }, signal, (s) => client.discover(s));
    },
    async call(tool, request, signal) {
      const parsed = mcpInvocationSchema.safeParse(request);
      if (!parsed.success) throw new McpClientError('invalid');
      const invocation = parsed.data;
      if (
        invocation.connectionId !== connectionId ||
        invocation.serviceId !== serviceId ||
        invocation.revision !== revision
      )
        throw new McpClientError('denied');
      const { wireName, definitionHash } = tool;
      return run(
        { kind: 'call', wireName, definitionHash, invocation },
        signal,
        (s) => client.call(tool, invocation, s),
      );
    },
  };
}

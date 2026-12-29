import { isDeepStrictEqual } from 'node:util';
import { pluginAppInvocationSchema, type McpResult } from '@best/contracts';
import { createAppMcpClient, McpClientError } from '@best/mcp-client';
import type { AuthSessionLifecycle } from '../../../auth/auth-session-lifecycle.js';
import type {
  AppDispatch,
  AppReadTransport,
} from '../../plugin/plugin-app-read.service.js';
import { waitForOperation } from '../../runtime/wait-for-operation.js';
import { allow, checked, McpCatalogError } from '../catalog/catalog-policy.js';
import type { McpCatalogService } from '../catalog/index.js';
import { createHttpsTransport } from './https-transport.js';
import { remoteTarget } from './target.js';

export class RemoteAppReadTransport implements AppReadTransport {
  // Reserve the one-use gate for this dispatch before the first await.
  // Only the verified socket may actually consume the decision.
  private readonly used = new WeakSet<AppDispatch['beforeCall']>();

  constructor(
    private readonly catalog: McpCatalogService,
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  async dispatch(input: AppDispatch): Promise<McpResult> {
    const { signal, beforeCall } = input;
    try {
      allow(typeof beforeCall === 'function' && !this.used.has(beforeCall));
      this.used.add(beforeCall);
      return await waitForOperation(signal, () => this.invoke(input));
    } catch (error) {
      // Never propagate callback errors, abort reasons, wire data or credentials.
      if (signal.aborted) throw new McpCatalogError('cancelled');
      if (error instanceof McpClientError && error.reason !== 'denied')
        throw new McpCatalogError('unavailable');
      throw new McpCatalogError('denied');
    }
  }

  private async invoke(input: AppDispatch) {
    const { signal, check, beforeCall } = input;
    const { login, pin, binding } = structuredClone({
      login: input.login,
      pin: input.pin,
      binding: input.binding,
    });
    const invocation = checked(pluginAppInvocationSchema, input.invocation);
    const { userId } = login;
    const owner = { userId };
    const { toolId, connectionId, serviceId, revision } = invocation;
    const at = { connectionId, expectedRevision: revision };
    const { tool, wireName, protocolVersion, definitionHash } = binding;
    allow(
      typeof check === 'function' &&
        pin.at.userId === userId &&
        pin.toolId === toolId &&
        tool.id === toolId &&
        pin.connectionId === connectionId &&
        tool.connectionId === connectionId &&
        pin.serviceId === serviceId &&
        tool.serviceId === serviceId &&
        pin.revision === revision &&
        tool.revision === revision &&
        pin.definitionHash === definitionHash &&
        pin.bindingKey === binding.bindingKey &&
        tool.transport === 'streamable-http' &&
        tool.status === 'available' &&
        tool.effect === 'read',
    );

    function unchanged(scope: AbortSignal) {
      scope.throwIfAborted();
      signal.throwIfAborted();
      allow(
        isDeepStrictEqual(input.login, login) &&
          isDeepStrictEqual(input.pin, pin) &&
          isDeepStrictEqual(input.binding, binding) &&
          isDeepStrictEqual(input.invocation, invocation),
      );
    }

    const current = async (scope: AbortSignal) => {
      unchanged(scope);
      const [active, live, remote] = await Promise.all([
        this.sessions.active(login, scope),
        this.catalog.resolve(owner, toolId, scope),
        this.catalog.remoteBinding(userId, at, scope),
      ]);
      unchanged(scope);
      allow(
        active === true &&
          isDeepStrictEqual(live, binding) &&
          remote.ownerId === userId &&
          remote.connectionId === connectionId &&
          remote.serviceId === serviceId &&
          remote.revision === revision,
      );
      // Finish with the original app ownership, link and monotonic deadline.
      await check(scope);
      unchanged(scope);
      return remote;
    };

    const remote = await current(signal);
    const definition = await this.catalog.definition(
      owner,
      toolId,
      pin.bindingKey,
      signal,
    );
    unchanged(signal);
    allow(
      definition &&
        definition.wireName === wireName &&
        definition.definitionHash === definitionHash,
    );
    const args = definition.input.strict().safeParse(invocation.arguments);
    allow(args.success && isDeepStrictEqual(args.data, invocation.arguments));

    // RemoteCredential deliberately makes the bearer non-enumerable. Compare
    // it explicitly, without copying it into a dispatch, snapshot or log.
    const authorize = async (scope: AbortSignal) => {
      const live = await current(scope);
      allow(
        live.endpoint === remote.endpoint &&
          live.credential === remote.credential,
      );
      unchanged(scope);
    };
    let ready = false;
    let consumed = false;
    const transport = createHttpsTransport(
      remoteTarget(remote.endpoint, remote.credential),
      signal,
      () => authorize,
      async (scope) => {
        unchanged(scope);
        allow(ready && !consumed);
        consumed = true;
        try {
          await beforeCall(scope);
        } catch {
          throw new McpClientError('denied');
        }
        unchanged(scope);
      },
    );
    const client = createAppMcpClient(transport, protocolVersion);
    try {
      const snapshot = await client.discover(signal);
      await authorize(signal);
      const handle = snapshot.tools.find((item) => item.wireName === wireName);
      allow(
        snapshot.protocolVersion === protocolVersion &&
          handle &&
          handle.definitionHash === definitionHash &&
          isDeepStrictEqual(handle.declaration, definition.declaration),
      );
      ready = true;
      const result = await client.call(handle, invocation, signal);
      allow(consumed && result.callId === invocation.callId);
      await authorize(signal);
      return result;
    } finally {
      ready = false;
      await client.close();
    }
  }
}

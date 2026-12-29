import {
  ErrorCode,
  type McpCredentialReplace,
  type McpEnabledChange,
  type McpRemoteCreate,
  type McpRemoteReplace,
  type McpToolChange,
} from '@best/contracts';
import {
  Inject,
  Injectable,
  type OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BusinessException } from '../../../../common/exceptions/business.exception.js';
import {
  McpCatalogError,
  McpCatalogService,
  type CatalogRevision,
} from '../catalog/index.js';
import { createRemoteMcpClient } from '../remote/remote-client.js';
import {
  MCP_MANAGEMENT_LIFECYCLE,
  type McpLogin,
  type McpManagementLifecycle,
  type McpSession,
} from './mcp-management-http.js';

@Injectable()
export class McpManagementService implements OnModuleDestroy {
  // A successful CAS can cancel only the exact generation it superseded.
  private readonly discovering = new Map<
    string,
    { controller: AbortController; login?: McpLogin }
  >();
  private readonly shutdown = new AbortController();
  constructor(
    @Inject(McpCatalogService) private readonly catalog: McpCatalogService,
    @Optional()
    @Inject(MCP_MANAGEMENT_LIFECYCLE)
    private readonly lifecycle?: McpManagementLifecycle,
  ) {}

  revoke(login: McpLogin) {
    for (const active of this.discovering.values()) {
      if (
        active.login?.userId === login.userId &&
        active.login.sessionId === login.sessionId
      )
        active.controller.abort();
    }
  }

  onModuleDestroy() {
    this.shutdown.abort();
    this.discovering.clear();
  }

  list(session: McpSession) {
    const { userId, signal } = session;
    return this.run(session, async () => ({
      list: await this.catalog.list({ userId }, signal, true),
    }));
  }

  tools(session: McpSession, connectionId: string) {
    const { userId, signal } = session;
    return this.run(
      session,
      () => this.catalog.tools({ userId }, connectionId, signal),
      connectionId,
    );
  }

  create(session: McpSession, input: McpRemoteCreate) {
    return this.run(session, () =>
      this.catalog.createRemote(session.userId, input, session.signal),
    );
  }

  replace(
    session: McpSession,
    connectionId: string,
    { expectedRevision, ...input }: McpRemoteReplace,
  ) {
    return this.change(session, { connectionId, expectedRevision }, (at) =>
      this.catalog.replaceRemote(session.userId, at, input, session.signal),
    );
  }

  credential(
    session: McpSession,
    connectionId: string,
    { expectedRevision, credential }: McpCredentialReplace,
  ) {
    return this.change(session, { connectionId, expectedRevision }, (at) =>
      this.catalog.replaceCredential(
        session.userId,
        at,
        credential,
        session.signal,
      ),
    );
  }

  enable(
    session: McpSession,
    connectionId: string,
    { expectedRevision, enabled }: McpEnabledChange,
  ) {
    return this.change(session, { connectionId, expectedRevision }, (at) =>
      this.catalog.setEnabled(
        { userId: session.userId },
        { ...at, enabled },
        session.signal,
      ),
    );
  }

  enableTool(
    session: McpSession,
    connectionId: string,
    { expectedRevision, toolId, enabled }: McpToolChange,
  ) {
    return this.change(session, { connectionId, expectedRevision }, (at) =>
      this.catalog.setToolEnabled(
        { userId: session.userId },
        at,
        toolId,
        enabled,
        session.signal,
      ),
    );
  }

  remove(session: McpSession, at: CatalogRevision) {
    return this.change(session, at, async (target) => {
      await this.catalog.remove(
        { userId: session.userId },
        target,
        session.signal,
      );
      return null;
    });
  }

  discover(session: McpSession, at: CatalogRevision) {
    const { userId, signal } = session;
    const owner = { userId };
    const { connectionId } = at;
    return this.run(
      session,
      async () => {
        // Check ownership, enabled state and revision while suspending use.
        // Only this uninterrupted refresh can retain an exact personal grant.
        const disconnected = await this.catalog.beginRefresh(owner, at, signal);
        const next = { connectionId, expectedRevision: disconnected.revision };
        const key = this.key(userId, next);
        const controller = new AbortController();
        const lifetime = AbortSignal.any([
          signal,
          controller.signal,
          this.shutdown.signal,
        ]);
        this.discovering.set(key, { controller, login: session.login });
        let published: CatalogRevision | undefined;
        try {
          this.cancel(userId, at);
          const binding = await this.catalog.remoteBinding(
            userId,
            next,
            lifetime,
          );
          if (
            binding.connectionId !== connectionId ||
            binding.serviceId !== disconnected.serviceId ||
            binding.revision !== next.expectedRevision
          )
            throw new McpCatalogError('denied');
          const client = createRemoteMcpClient(
            {
              userId,
              binding,
              signal: lifetime,
              isAuthorized: async (operation, check) =>
                operation.kind === 'discover' &&
                !lifetime.aborted &&
                (!session.isCurrent || (await session.isCurrent())) &&
                (await this.catalog.current(owner, next, check)),
            },
            { onInvalidated: () => controller.abort() },
          );
          let snapshot;
          try {
            snapshot = await client.discover(lifetime);
          } finally {
            await client.close();
          }
          lifetime.throwIfAborted();
          if (session.isCurrent && !(await session.isCurrent()))
            throw new ServiceUnavailableException();
          lifetime.throwIfAborted();
          // The catalog verifies the actual M2 handles, not reconstructed DTOs.
          const result = await this.catalog.publish(
            owner,
            next,
            snapshot,
            lifetime,
          );
          published = {
            connectionId,
            expectedRevision: result.connection.revision,
          };
          lifetime.throwIfAborted();
          if (session.isCurrent && !(await session.isCurrent()))
            throw new ServiceUnavailableException();
          if (!(await this.catalog.current(owner, published, lifetime)))
            throw new McpCatalogError('denied');
          lifetime.throwIfAborted();
          return result;
        } catch (error) {
          // Cleanup outlives the failed request. CAS only our suspended (or
          // just committed) revision. Never revoke a newer writer on conflict.
          controller.abort();
          await this.catalog.invalidate(owner, published ?? next);
          if (published) this.cancel(userId, published);
          // R reports cancellation uniformly. Preserve our own CAS conflict.
          if (controller.signal.reason instanceof McpCatalogError)
            throw controller.signal.reason;
          throw error;
        } finally {
          this.discovering.delete(key);
          controller.abort();
        }
      },
      connectionId,
    );
  }

  private key(userId: number, at: CatalogRevision) {
    return [userId, at.connectionId, at.expectedRevision].join(':');
  }

  private cancel(userId: number, at: CatalogRevision) {
    this.discovering
      .get(this.key(userId, at))
      ?.controller.abort(new McpCatalogError('denied'));
    this.lifecycle?.revokeConnection(userId, at.connectionId);
  }

  private change<T>(
    session: McpSession,
    at: CatalogRevision,
    write: (at: CatalogRevision) => Promise<T>,
  ) {
    return this.run(
      session,
      async () => {
        const result = await write(at);
        this.cancel(session.userId, at);
        return result;
      },
      at.connectionId,
    );
  }

  private async run<T>(
    session: McpSession,
    work: () => Promise<T>,
    connectionId?: string,
  ) {
    const { userId, signal } = session;
    try {
      signal.throwIfAborted();
      const result = await work();
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted) throw new BusinessException(ErrorCode.TOKEN_EXPIRED);
      if (error instanceof McpCatalogError) {
        if (error.reason === 'invalid')
          throw new BusinessException(ErrorCode.INVALID_PARAMS);
        if (error.reason === 'denied') {
          if (!connectionId) throw new BusinessException(ErrorCode.FORBIDDEN);
          // N deliberately conflates stale revisions with missing ownership.
          // Classify conflicts only from a fresh list of this user's connections.
          const own = await this.catalog
            .list({ userId }, signal)
            .catch(() => null);
          if (own)
            throw new BusinessException(
              own.some((item) => item.connectionId === connectionId)
                ? ErrorCode.CONFLICT
                : ErrorCode.NOT_FOUND,
            );
        }
      }
      throw new ServiceUnavailableException();
    }
  }
}

import {
  ErrorCode,
  bindPluginReadToolSchema,
  mcpProtocolVersionSchema,
  pluginReadAtSchema,
  pluginReadCandidateSchema,
  pluginReadDeclarationSchema,
  pluginReadLinkSchema,
  pluginReadOptionsSchema,
  pluginReadTargetSchema,
  readPluginToolDeclaration,
  unbindPluginReadToolSchema,
  type BindPluginReadTool,
  type PluginReadAt,
  type PluginReadCandidate,
  type PluginReadDeclaration,
  type PluginReadLink,
  type PluginReadOptions,
  type PluginReadTarget,
  type UnbindPluginReadTool,
} from '@best/contracts';
import type { DiscoveredTool } from '@best/mcp-client';
import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  CatalogDirectory,
  owned,
  summary,
} from '../mcp/catalog/catalog-directory.js';
import {
  McpCatalogError,
  checked,
  hash,
  remoteSchema,
  type CatalogBinding,
} from '../mcp/catalog/catalog-policy.js';
import type { PluginSession } from './plugin-http.js';
import { pluginReadLinks, type Changes } from './plugin-read-link.js';
import { PluginReadRegistry } from './plugin-read-registry.js';
import { pluginReadRevision } from './plugin-read-revision.js';
import type { PinnedRead } from './plugin-read-source.js';
import { conflict, verifyCommit, type Tx } from './plugin-repository.js';
import { PluginPackageStorage } from './storage/plugin-package.storage.js';

export type CurrentPluginTool = Readonly<{
  pin: PinnedRead;
  binding: CatalogBinding;
  definition: DiscoveredTool;
  service: string;
  origin: string;
  hasCredential: boolean;
}>;

export type PluginReadAccess = Readonly<{
  declaration: PluginReadDeclaration;
  sidebarView: string | null;
  transaction<T>(read: (tx: Tx) => Promise<T>): Promise<T>;
  current(tx: Tx, link: PluginReadLink): Promise<CurrentPluginTool | null>;
}>;

function linkOf({ ref, linkId, toolId, revision }: PinnedRead): PluginReadLink {
  return { ref, linkId, toolId, revision };
}

function originOf(row: { label: string; endpoint: string | null }) {
  const parsed = remoteSchema.safeParse({
    label: row.label,
    endpoint: row.endpoint,
  });
  return parsed.success ? new URL(parsed.data.endpoint).origin : null;
}

async function candidates(
  tx: Tx,
  userId: number,
  declaration: PluginReadDeclaration,
) {
  const names = new Set(declaration.tools.map((t) => t.name));
  const eligible = {
    enabled: true,
    wireHash: { in: Array.from(names, (name) => hash([name])) },
  };
  const rows = await tx.mcpConnection.findMany({
    where: {
      ...owned({ userId }),
      enabled: true,
      protocolVersion: { not: null },
      tools: { some: eligible },
    },
    include: { tools: { where: eligible, orderBy: { wireHash: 'asc' } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const directory = new CatalogDirectory();
  const result: PluginReadCandidate[] = [];
  for (const row of rows) {
    const origin = originOf(row);
    if (
      !origin ||
      !mcpProtocolVersionSchema.safeParse(row.protocolVersion).success
    )
      continue;
    // The hash only narrows the query. list restores the original wire name
    // and rechecks each personal grant before projecting display fields.
    const list = directory
      .list(row, row.tools)
      .list.filter(
        (tool) =>
          tool.status === 'available' &&
          tool.effect === 'read' &&
          names.has(tool.name),
      );
    if (list.length)
      result.push(
        pluginReadCandidateSchema.parse({
          connection: summary(row),
          origin,
          tools: { list },
        }),
      );
  }
  return result;
}

async function connectionInfo(tx: Tx, pin: PinnedRead) {
  const row = await tx.mcpConnection.findFirst({
    where: {
      ...owned({ userId: pin.at.userId }),
      id: pin.connectionId,
      serviceId: pin.serviceId,
      revision: pin.revision,
      enabled: true,
    },
    select: { label: true, endpoint: true, credential: true },
  });
  const origin = row && originOf(row);
  if (!row || !origin) throw new BusinessException(ErrorCode.FORBIDDEN);
  return { service: row.label, origin, hasCredential: row.credential !== null };
}

@Injectable()
export class PluginReadBindingService {
  constructor(
    @Inject(PrismaService) private readonly db: PrismaService,
    @Inject(PluginPackageStorage)
    private readonly storage: PluginPackageStorage,
    @Inject(PluginReadRegistry) private readonly registry: PluginReadRegistry,
  ) {}

  private async inspect(
    session: PluginSession,
    input: PluginReadAt,
    parent: AbortSignal,
  ) {
    const at = checked(pluginReadAtSchema, input);
    const signal = AbortSignal.any([session.signal, parent]);
    const revisions = pluginReadRevision(
      this.db,
      this.storage,
      session,
      readPluginToolDeclaration,
    );
    const verified = await revisions
      .inspect(session, at, signal)
      .catch(async (error: unknown) => {
        if (error instanceof McpCatalogError && error.reason === 'denied') {
          const row = await this.db.personalPlugin.findFirst({
            where: { userId: session.userId, id: at.installationId },
            select: { version: true, revisionId: true },
          });
          if (
            row &&
            (row.version !== at.expectedVersion ||
              row.revisionId !== at.expectedRevisionId)
          )
            conflict();
        }
        throw error;
      });
    const { mcp, tools, entrypoints } = verified.declared;
    const declaration = pluginReadDeclarationSchema.parse({
      kind: 'remote-read',
      version: 1,
      mcp,
      tools,
      chatTools: entrypoints?.chat?.tools,
    });
    const sidebarView = entrypoints?.sidebar?.view ?? null;
    const links = pluginReadLinks(revisions);
    return { at, verified, signal, declaration, sidebarView, links, revisions };
  }

  // Keep the verified revision and login private. The caller supplies only
  // the original link expectations, never a substitute discovery or grant.
  async prepare(
    session: PluginSession,
    at: PluginReadAt,
    parent: AbortSignal,
  ): Promise<PluginReadAccess> {
    const { verified, signal, declaration, sidebarView, links, revisions } =
      await this.inspect(session, at, parent);
    return Object.freeze({
      get declaration() {
        return structuredClone(declaration);
      },
      sidebarView,
      async transaction<T>(read: (tx: Tx) => Promise<T>) {
        const result = await revisions.transaction(signal, async (tx) => {
          await verifyCommit(tx, session);
          await revisions.assertCurrent(tx, verified.at);
          return read(tx);
        });
        await session.assertCurrent();
        signal.throwIfAborted();
        return result;
      },
      async current(tx: Tx, input: PluginReadLink) {
        signal.throwIfAborted();
        const link = checked(pluginReadLinkSchema, input);
        const pin = await links.current(tx, session, verified, link.linkId);
        if (
          !pin ||
          pin.ref !== link.ref ||
          pin.toolId !== link.toolId ||
          pin.revision !== link.revision
        )
          return null;
        const loaded = await new CatalogDirectory().load(
          tx,
          { userId: pin.at.userId },
          pin.toolId,
        );
        if (
          !loaded ||
          loaded.binding.bindingKey !== pin.bindingKey ||
          loaded.binding.definitionHash !== pin.definitionHash
        )
          return null;
        const info = await connectionInfo(tx, pin);
        await verifyCommit(tx, session);
        signal.throwIfAborted();
        return { pin, ...loaded, ...info };
      },
    });
  }

  async listPluginReadOptions(
    session: PluginSession,
    installationId: string,
    body: PluginReadTarget,
  ): Promise<PluginReadOptions> {
    return this.run(session, async () => {
      const input = {
        installationId,
        ...checked(pluginReadTargetSchema, body),
      };
      const {
        at,
        verified,
        signal,
        declaration,
        sidebarView,
        links,
        revisions,
      } = await this.inspect(session, input, session.signal);
      return revisions.transaction(signal, async (tx) => {
        const pins = await links.list(tx, session, verified);
        const available = await candidates(tx, verified.at.userId, declaration);
        const ids = new Set(
          available.flatMap((c) => c.tools.list.map((t) => t.id)),
        );
        return pluginReadOptionsSchema.parse({
          at,
          declaration,
          sidebarView,
          candidates: available,
          links: pins.filter((p) => ids.has(p.toolId)).map(linkOf),
        });
      });
    });
  }

  async bindPluginReadTool(
    session: PluginSession,
    installationId: string,
    body: BindPluginReadTool,
  ): Promise<PluginReadLink> {
    return this.run(session, async () => {
      const { pick, ...target } = checked(bindPluginReadToolSchema, body);
      const { verified, links } = await this.inspect(
        session,
        { installationId, ...target },
        session.signal,
      );
      return this.write(session, async (tx) => {
        const { pin, changes } = await links
          .bind(tx, session, verified, pick)
          .catch(async (error: unknown) => {
            // Classify a failed comparison only against this owner's remote row.
            if (error instanceof McpCatalogError && error.reason === 'denied') {
              const row = await tx.mcpConnection.findFirst({
                where: {
                  ...owned({ userId: verified.at.userId }),
                  id: pick.connectionId,
                },
                select: { revision: true },
              });
              if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
              if (row.revision !== pick.expectedRevision) conflict();
            }
            throw error;
          });
        await connectionInfo(tx, pin);
        return { data: linkOf(pin), changes };
      });
    });
  }

  async unbindPluginReadTool(
    session: PluginSession,
    installationId: string,
    body: UnbindPluginReadTool,
  ): Promise<null> {
    return this.run(session, async () => {
      const { linkId, ...target } = checked(unbindPluginReadToolSchema, body);
      const { verified, links } = await this.inspect(
        session,
        { installationId, ...target },
        session.signal,
      );
      return this.write(session, async (tx) => ({
        data: null,
        changes: await links.unbind(tx, session, verified, linkId),
      }));
    });
  }

  private async write<T>(
    session: PluginSession,
    change: (tx: Tx) => Promise<{ data: T; changes: Changes }>,
  ) {
    const { data, changes } = await this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        const result = await change(tx);
        await verifyCommit(tx, session);
        session.signal.throwIfAborted();
        return result;
      },
      { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 },
    );
    // A late disconnect cannot suppress revocation of a committed old link.
    if (changes.length) {
      try {
        this.registry.invalidate(changes);
      } catch {
        // Delivery is best effort. Neither authorization nor a retry depends on it.
      }
    }
    return data;
  }

  private async run<T>(
    session: PluginSession,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await action();
      await session.assertCurrent();
      session.signal.throwIfAborted();
      return result;
    } catch (error) {
      session.assertLive();
      if (error instanceof BusinessException) throw error;
      if (error instanceof McpCatalogError) {
        if (error.reason === 'invalid')
          throw new BusinessException(ErrorCode.INVALID_PARAMS);
        if (error.reason === 'denied')
          throw new BusinessException(ErrorCode.FORBIDDEN);
      }
      throw new ServiceUnavailableException();
    }
  }
}

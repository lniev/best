import { isDeepStrictEqual } from 'node:util';
import { parsePluginManifest, type PluginManifest } from '@best/contracts';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { PluginPackageRevision } from '../../../generated/prisma/client.js';
import { allow } from '../mcp/catalog/catalog-policy.js';
import type { PluginSession } from './plugin-http.js';
import { currentPackage, readVerified } from './plugin-package.js';
import type {
  At,
  Revision,
  RevisionPort,
  SourceData,
} from './plugin-read-source.js';
import { verifyCommit, type Tx } from './plugin-repository.js';
import type { PluginPackageStorage } from './storage/plugin-package.storage.js';

// Only a supported, immutable install-time projection can supply this.
// Neither a manifest containing tools nor an empty unsupported list suffices.
export type ReadToolDeclaration = (
  revision: Readonly<PluginPackageRevision>,
) => {
  kind: 'remote-read';
  tools: NonNullable<PluginManifest['tools']>;
  mcp: NonNullable<PluginManifest['mcp']>;
} | null;

export function pluginReadRevision(
  db: PrismaService,
  storage: PluginPackageStorage,
  session: PluginSession,
  readDeclaration: ReadToolDeclaration,
): RevisionPort & Pick<SourceData, 'transaction'> {
  const { userId, sessionId, signal: login } = session;

  function live() {
    login.throwIfAborted();
    allow(
      session.userId === userId &&
        session.sessionId === sessionId &&
        session.signal === login,
    );
    session.assertLive();
  }

  async function load(
    tx: Tx,
    { installationId, expectedVersion, expectedRevisionId }: At,
  ) {
    const { item, revision } = await currentPackage(
      tx,
      userId,
      installationId,
      expectedVersion,
    );
    allow(
      revision.userId === userId &&
        item.installationId === installationId &&
        item.enabled &&
        item.revisionId === expectedRevisionId &&
        !item.unsupported.some((feature) =>
          ['tools', 'mcp', 'host'].includes(feature),
        ),
    );
    const declaration = readDeclaration(revision);
    allow(
      declaration?.kind === 'remote-read' &&
        declaration.tools.length &&
        declaration.mcp.length,
    );
    const at: Revision = {
      userId,
      installationId,
      source: item.source,
      pluginId: item.pluginId,
      version: item.version,
      revisionId: item.revisionId,
      packageDigest: item.packageDigest,
    };
    return { at, revision, declaration };
  }

  // Caller already holds the catalog and login locks. Keep the two rows
  // stable through upstream resolution and evidence checks in this same tx.
  async function locked(tx: Tx, input: Revision) {
    live();
    const at = { ...input };
    allow(at.userId === userId);
    const { installationId, revisionId, version } = at;
    const [installation] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM personal_plugins
      WHERE user_id = ${userId} AND id = ${installationId}::uuid
        AND revision_id = ${revisionId}::uuid AND version = ${version}
        AND enabled AND NOT removing FOR SHARE
    `;
    allow(installation);
    const [revision] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM plugin_package_revisions
      WHERE user_id = ${userId} AND installation_id = ${installationId}::uuid
        AND id = ${revisionId}::uuid AND state = 'live' FOR SHARE
    `;
    allow(revision);
    const current = await load(tx, {
      installationId,
      expectedVersion: version,
      expectedRevisionId: revisionId,
    });
    live();
    allow(isDeepStrictEqual(current.at, at) && isDeepStrictEqual(input, at));
    return current;
  }

  async function transaction<T>(
    parent: AbortSignal,
    read: (tx: Tx) => Promise<T>,
  ) {
    const signal = AbortSignal.any([parent, login]);
    signal.throwIfAborted();
    live();
    try {
      const result = await db.$transaction(
        async (tx) => {
          signal.throwIfAborted();
          // Same owner order as lockCatalog, without creating or updating a row.
          await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
          const [catalog] = await tx.$queryRaw<{ user_id: number }[]>`
          SELECT user_id FROM plugin_catalogs WHERE user_id = ${userId} FOR SHARE
        `;
          allow(catalog);
          signal.throwIfAborted();
          live();
          // Both read callbacks start with verifyCommit. Recheck DB expiry
          // after any waits, while the session and owner are still locked.
          const value = await read(tx);
          signal.throwIfAborted();
          await verifyCommit(tx, session);
          signal.throwIfAborted();
          live();
          return value;
        },
        { isolationLevel: 'ReadCommitted', maxWait: 2000, timeout: 5000 },
      );
      signal.throwIfAborted();
      live();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }

  return {
    transaction,
    async assertCurrent(tx, at) {
      await locked(tx, at);
    },
    async inspect(owner, input, parent) {
      const signal = AbortSignal.any([parent, login]);
      try {
        signal.throwIfAborted();
        allow(owner === session);
        live();
        const request = { ...input };
        await session.assertCurrent();
        signal.throwIfAborted();
        live();
        const before = await load(db, request);
        signal.throwIfAborted();
        live();
        const files = await readVerified(
          storage,
          { ...session, signal },
          before.revision,
        );
        signal.throwIfAborted();
        live();
        const root = files.find((file) => file.path === 'plugin.json');
        allow(root);
        const { tools, mcp, entrypoints } = parsePluginManifest(
          Buffer.from(root.base64, 'base64'),
        );
        allow(
          isDeepStrictEqual(tools, before.declaration.tools) &&
            isDeepStrictEqual(mcp, before.declaration.mcp),
        );
        await transaction(signal, async (tx) => {
          await verifyCommit(tx, session);
          const current = await locked(tx, before.at);
          allow(isDeepStrictEqual(current, before));
        });
        signal.throwIfAborted();
        allow(isDeepStrictEqual(input, request));
        const sidebar = entrypoints?.sidebar;
        const chatTools = entrypoints?.chat?.tools;
        return {
          at: before.at,
          declared: {
            tools,
            mcp,
            entrypoints: {
              ...(sidebar && { sidebar }),
              ...(chatTools && { chat: { tools: chatTools } }),
            },
          },
        };
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    },
  };
}

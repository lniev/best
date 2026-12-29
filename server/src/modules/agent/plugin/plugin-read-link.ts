import { randomUUID } from 'node:crypto';
import { mcpToolIdSchema, type McpToolId } from '@best/contracts';
import { z } from 'zod';
import {
  Prisma,
  type McpConnection,
} from '../../../generated/prisma/client.js';
import { CatalogDirectory } from '../mcp/catalog/catalog-directory.js';
import {
  allow,
  checked,
  id,
  revisionSchema,
} from '../mcp/catalog/catalog-policy.js';
import type { PluginSession } from './plugin-http.js';
import type {
  PinnedRead,
  ReadInvalidation,
  Revision,
  RevisionPort,
  VerifiedRevision,
} from './plugin-read-source.js';
import { conflict, verifyCommit, type Tx } from './plugin-repository.js';

const pickSchema = revisionSchema.extend({
  ref: z.string().min(1).max(64),
  toolId: mcpToolIdSchema,
  expectedLinkId: id.nullable(),
  expectedSlotLinkIds: z.array(id).min(1).max(64).readonly().optional(),
});
export type PickTool = z.infer<typeof pickSchema>;
export type Changes = readonly ReadInvalidation[];
export type BoundRead = { pin: PinnedRead; changes: Changes };
export type PriorConnection = Pick<
  McpConnection,
  'userId' | 'id' | 'serviceId' | 'revision'
>;
type Scope = Pick<Revision, 'userId' | 'installationId' | 'revisionId'>;
type Target = Pick<
  PinnedRead,
  'connectionId' | 'serviceId' | 'revision' | 'toolId' | 'definitionHash'
> & { grantHash: string };
type Row = Target & {
  version: number;
  bindingRef: string;
  ref: string;
  linkId: string;
  previousLinkId: string | null;
};

function declaration({ declared }: VerifiedRevision, ref: string) {
  const tools = declared.tools?.filter((t) => t.id === ref);
  allow(tools?.length === 1);
  const [tool] = tools;
  const slots = declared.mcp?.filter((m) => m.id === tool.binding);
  allow(slots?.length === 1 && slots[0].transport === 'remote');
  return tool;
}

// CatalogDirectory.load restores the reviewed publication and verifies the
// original grant on this transaction. Never open a nested catalog transaction.
async function discover(tx: Tx, userId: number, toolId: McpToolId) {
  const loaded = await new CatalogDirectory().load(tx, { userId }, toolId);
  if (!loaded) return null;
  const { tool, wireName, definitionHash, bindingKey } = loaded.binding;
  const { connectionId, serviceId, revision } = tool;
  allow(
    tool.id === toolId &&
      tool.transport === 'streamable-http' &&
      tool.effect === 'read' &&
      tool.status === 'available',
  );
  const record = await tx.mcpTool.findFirst({
    where: {
      id: toolId.slice(5, 37),
      connectionId,
      definitionHash,
      enabled: true,
    },
    select: { grantHash: true },
  });
  allow(record?.grantHash);
  return {
    connectionId,
    serviceId,
    revision,
    toolId,
    definitionHash,
    bindingKey,
    wireName,
    grantHash: record.grantHash,
  };
}

function sameTarget(a: Target, b: Target) {
  return (
    a.connectionId === b.connectionId &&
    a.serviceId === b.serviceId &&
    a.revision === b.revision &&
    a.toolId === b.toolId &&
    a.definitionHash === b.definitionHash &&
    a.grantHash === b.grantHash
  );
}

function pin(
  at: Revision,
  linkId: string,
  ref: string,
  bindingRef: string,
  {
    connectionId,
    serviceId,
    revision,
    toolId,
    definitionHash,
    bindingKey,
  }: Target & { bindingKey: string },
): PinnedRead {
  return Object.freeze({
    at: Object.freeze({ ...at }),
    linkId,
    ref,
    bindingRef,
    connectionId,
    serviceId,
    revision,
    toolId,
    definitionHash,
    bindingKey,
  });
}

function scope({ userId, installationId, revisionId }: Scope) {
  return Prisma.sql`user_id=${userId} AND installation_id=${installationId}::uuid AND revision_id=${revisionId}::uuid`;
}

function rows(tx: Tx, at: Scope, filter: Prisma.Sql) {
  return tx.$queryRaw<Row[]>`
    SELECT link_id AS "linkId", previous_link_id AS "previousLinkId", ref, binding_ref AS "bindingRef",
      version, connection_id AS "connectionId", service_id AS "serviceId", revision,
      tool_id AS "toolId", definition_hash AS "definitionHash", grant_hash AS "grantHash"
    FROM plugin_read_links JOIN plugin_read_slots USING (user_id,installation_id,revision_id,binding_ref)
    WHERE ${scope(at)} AND ${filter}`;
}

function removed(
  userId: number,
  links: readonly { linkId: string }[],
): Changes {
  return links.map(({ linkId }) => ({ kind: 'link', userId, linkId }));
}

async function prune(tx: Tx, filter: Prisma.Sql) {
  await tx.$executeRaw`DELETE FROM plugin_read_slots s WHERE ${filter}
    AND NOT EXISTS (SELECT 1 FROM plugin_read_links l
      WHERE (l.user_id,l.installation_id,l.revision_id,l.binding_ref)
        = (s.user_id,s.installation_id,s.revision_id,s.binding_ref))`;
}

async function replace(
  tx: Tx,
  at: Revision,
  bindingRef: string,
  pick: PickTool,
  target: Target,
) {
  const { ref, expectedLinkId, expectedSlotLinkIds } = pick;
  const group = await rows(tx, at, Prisma.sql`binding_ref=${bindingRef}`);
  const old = group.find((l) => l.ref === ref);
  if (old && old.version === at.version && sameTarget(old, target)) {
    if (
      expectedLinkId !== null &&
      old.linkId !== expectedLinkId &&
      old.previousLinkId !== expectedLinkId
    )
      conflict();
    return { linkId: old.linkId, changes: [] };
  }
  if ((old?.linkId ?? null) !== expectedLinkId) conflict();
  const slot = group[0];
  const switchSlot =
    slot &&
    (slot.connectionId !== target.connectionId ||
      slot.serviceId !== target.serviceId ||
      slot.revision !== target.revision ||
      slot.version !== at.version);
  if (switchSlot) {
    // A single expected link never implicitly authorizes clearing its siblings.
    const expected = expectedSlotLinkIds ?? (old ? [old.linkId] : []);
    if (
      !old ||
      expected.length !== group.length ||
      !group.every((l) => expected.includes(l.linkId))
    )
      conflict();
    await tx.$executeRaw`DELETE FROM plugin_read_slots WHERE ${scope(at)} AND binding_ref=${bindingRef}`;
  } else if (old) {
    await tx.$executeRaw`DELETE FROM plugin_read_links WHERE ${scope(at)} AND link_id=${old.linkId}::uuid`;
  }
  const { userId, installationId, revisionId, source, pluginId, version } = at;
  if (!slot || switchSlot) {
    await tx.$executeRaw`INSERT INTO plugin_read_slots
      (user_id,installation_id,revision_id,binding_ref,source,plugin_id,version,connection_id,service_id,revision)
      VALUES (${userId},${installationId}::uuid,${revisionId}::uuid,${bindingRef},${source},${pluginId},
        ${version},${target.connectionId}::uuid,${target.serviceId}::uuid,${target.revision})`;
  }
  const linkId = randomUUID();
  await tx.$executeRaw`INSERT INTO plugin_read_links
    (link_id,previous_link_id,user_id,installation_id,revision_id,binding_ref,ref,tool_id,definition_hash,grant_hash)
    VALUES (${linkId}::uuid,${expectedLinkId}::uuid,${userId},${installationId}::uuid,${revisionId}::uuid,
      ${bindingRef},${ref},${target.toolId},${target.definitionHash},${target.grantHash})`;
  return {
    linkId,
    changes: removed(userId, switchSlot ? group : old ? [old] : []),
  };
}

export function pluginReadLinks(revisions: RevisionPort) {
  async function verify(
    tx: Tx,
    session: PluginSession,
    at: Revision,
    write: boolean,
  ) {
    session.signal.throwIfAborted();
    allow(at.userId === session.userId && at.source === 'directory');
    // Serialize edits on the existing catalog, without creating or advancing it.
    const lock = write ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`;
    const catalog = await tx.$queryRaw<{ user_id: number }[]>`
      SELECT user_id FROM plugin_catalogs WHERE user_id=${at.userId} ${lock}`;
    allow(catalog.length === 1);
    await verifyCommit(tx, session);
    await revisions.assertCurrent(tx, at);
  }

  async function read(
    tx: Tx,
    session: PluginSession,
    verified: VerifiedRevision,
    filter: Prisma.Sql,
  ) {
    const at = { ...verified.at };
    const { tools, mcp } = verified.declared;
    const declared = structuredClone({ tools, mcp });
    await verify(tx, session, at, false);
    // The catalog and owner share locks fence both writers. Use rows only as
    // locators until compared to the declaration and the restored grant.
    const pins: PinnedRead[] = [];
    const targets = new Map<McpToolId, Awaited<ReturnType<typeof discover>>>();
    for (const row of await rows(tx, at, filter)) {
      if (row.version !== at.version) continue;
      const { binding, name } = declaration({ at, declared }, row.ref);
      if (!targets.has(row.toolId))
        targets.set(row.toolId, await discover(tx, at.userId, row.toolId));
      const target = targets.get(row.toolId);
      if (
        target &&
        binding === row.bindingRef &&
        name === target.wireName &&
        sameTarget(row, target)
      )
        pins.push(pin(at, row.linkId, row.ref, binding, target));
    }
    await verifyCommit(tx, session);
    session.signal.throwIfAborted();
    return pins;
  }

  return {
    async bind(
      tx: Tx,
      session: PluginSession,
      verified: VerifiedRevision,
      input: PickTool,
    ): Promise<BoundRead> {
      const pick = checked(pickSchema, input);
      const at = { ...verified.at };
      const { binding, name } = declaration(verified, pick.ref);
      await verify(tx, session, at, true);
      const target = await discover(tx, at.userId, pick.toolId);
      allow(
        target &&
          target.wireName === name &&
          target.connectionId === pick.connectionId &&
          target.revision === pick.expectedRevision,
      );
      const { linkId, changes } = await replace(tx, at, binding, pick, target);
      await verifyCommit(tx, session);
      session.signal.throwIfAborted();
      return { pin: pin(at, linkId, pick.ref, binding, target), changes };
    },

    async unbind(
      tx: Tx,
      session: PluginSession,
      verified: VerifiedRevision,
      linkId: string,
    ): Promise<Changes> {
      checked(id, linkId);
      const at = { ...verified.at };
      await verify(tx, session, at, true);
      const deleted = await tx.$queryRaw<
        { linkId: string }[]
      >`DELETE FROM plugin_read_links
        WHERE ${scope(at)} AND link_id=${linkId}::uuid RETURNING link_id AS "linkId"`;
      if (deleted.length) await prune(tx, scope(at));
      await verifyCommit(tx, session);
      session.signal.throwIfAborted();
      return removed(at.userId, deleted);
    },

    async current(
      tx: Tx,
      session: PluginSession,
      verified: VerifiedRevision,
      linkId: string,
    ): Promise<PinnedRead | null> {
      checked(id, linkId);
      const [found] = await read(
        tx,
        session,
        verified,
        Prisma.sql`link_id=${linkId}::uuid`,
      );
      return found ?? null;
    },

    list(
      tx: Tx,
      session: PluginSession,
      verified: VerifiedRevision,
    ): Promise<readonly PinnedRead[]> {
      return read(tx, session, verified, Prisma.sql`TRUE ORDER BY ref`);
    },
  };
}

// Called under the existing plugin catalog write lock before physical removal.
// Take the owner lock before touching links, never after an MCP writer waits.
export async function invalidate(
  tx: Tx,
  userId: number,
  installationId: string,
  priorRevisionId: string,
): Promise<Changes> {
  await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR SHARE`;
  const match = scope({ userId, installationId, revisionId: priorRevisionId });
  const deleted = await tx.$queryRaw<
    { linkId: string }[]
  >`DELETE FROM plugin_read_links
    WHERE ${match} RETURNING link_id AS "linkId"`;
  await tx.$executeRaw`DELETE FROM plugin_read_slots WHERE ${match}`;
  return removed(userId, deleted);
}

// Call once after each remote advance in the same owner-locked transaction.
// Never bridge a revision gap. During beginRefresh the preserved enabled rows
// are dormant until publish revalidates them. Disconnect clears those rows.
export async function reconcileConnection(
  tx: Tx,
  prior: PriorConnection,
): Promise<Changes> {
  const { userId, id: connectionId, serviceId, revision } = prior;
  const row = await tx.mcpConnection.findFirst({
    where: { id: connectionId, userId, deviceId: null, revision: revision + 1 },
    select: { serviceId: true, revision: true, enabled: true, deletedAt: true },
  });
  allow(row);
  const match = Prisma.sql`user_id=${userId} AND connection_id=${connectionId}::uuid`;
  const deleted = await tx.$queryRaw<{ linkId: string }[]>`
    DELETE FROM plugin_read_links l USING plugin_read_slots s
    WHERE (l.user_id,l.installation_id,l.revision_id,l.binding_ref)
      = (s.user_id,s.installation_id,s.revision_id,s.binding_ref)
      AND s.user_id=${userId} AND s.connection_id=${connectionId}::uuid
      AND s.revision <= ${revision}
      AND (s.revision < ${revision} OR s.service_id <> ${serviceId}::uuid
        OR ${row.serviceId !== serviceId || !row.enabled || row.deletedAt !== null}
        OR NOT EXISTS (
          SELECT 1 FROM mcp_tools t WHERE t.connection_id=s.connection_id
            AND t.id=substring(l.tool_id FROM 6 FOR 32)::uuid
            AND t.version=split_part(l.tool_id,'@',2)::integer
            AND t.enabled AND t.definition_hash=l.definition_hash AND t.grant_hash=l.grant_hash
        ))
    RETURNING l.link_id AS "linkId"`;
  await prune(tx, match);
  await tx.$executeRaw`UPDATE plugin_read_slots SET revision=${row.revision} WHERE ${match} AND revision=${revision}`;
  return [
    { kind: 'connection', userId, connectionId, serviceId, revision },
    ...removed(userId, deleted),
  ];
}

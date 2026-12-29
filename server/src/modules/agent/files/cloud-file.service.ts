import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  cloudAttachmentsSchema,
  cloudFileQuerySchema,
  cloudFileSchema,
  ErrorCode,
  type CloudAttachment,
  type CloudFile,
  type CloudFileList,
  type CloudFileQuery,
} from '@best/contracts';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { attachmentMeta } from '../conversation/attachments.js';

// Serialize quota updates and use/delete races for one owner only.
const USER_LOCK_KEY = 19318;
const QUOTA_BYTES = 256 * 1024 * 1024;
const PAGE_SIZE = 30;
const MAX_LOAD_ITEMS = 10;
const TEXT_MIME = 'text/plain';
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CloudFileOrigin = NonNullable<CloudFile['origin']>;

const ORIGINS: readonly CloudFileOrigin[] = ['uploaded', 'generated'];

function isOrigin(value: unknown): value is CloudFileOrigin {
  return (
    typeof value === 'string' && (ORIGINS as readonly string[]).includes(value)
  );
}

export class CloudFileQuotaException extends BusinessException {
  constructor() {
    super(ErrorCode.CONFLICT);
  }
}

type StoredRow = {
  id: string;
  name: string;
  kind: string;
  mime: string;
  sizeBytes: number;
  body: Uint8Array;
  digest: string;
};

type ListRow = Pick<StoredRow, 'id' | 'name' | 'kind' | 'sizeBytes'> & {
  origin: string;
  createdAt: Date;
  lastUsedAt: Date;
};

type EncodedItem = {
  name: string;
  kind: 'text' | 'image';
  mime: string;
  body: Buffer;
  digest: string;
};

const cursorPayload = z.tuple([
  z.number(),
  z.string(),
  z.iso.datetime({ precision: 3 }),
  z.uuid(),
]);

function digestOf(name: string, kind: string, mime: string, body: Buffer) {
  return createHash('sha256')
    .update(JSON.stringify([name, kind, mime]))
    .update(body)
    .digest('hex');
}

function encodeItem(item: CloudAttachment): EncodedItem {
  if (item.kind === 'text') {
    const body = Buffer.from(item.text, 'utf8');
    return {
      name: item.name,
      kind: 'text',
      mime: TEXT_MIME,
      body,
      digest: digestOf(item.name, 'text', TEXT_MIME, body),
    };
  }
  // The prefix, base64 roundtrip and real image format were already verified.
  const comma = item.data.indexOf(',');
  const mime = item.data.slice('data:'.length, comma - ';base64'.length);
  const body = Buffer.from(item.data.slice(comma + 1), 'base64');
  return {
    name: item.name,
    kind: 'image',
    mime,
    body,
    digest: digestOf(item.name, 'image', mime, body),
  };
}

function decodeItem(row: StoredRow): CloudAttachment {
  if (!(row.body instanceof Uint8Array))
    throw new BusinessException(ErrorCode.NOT_FOUND);
  const body = Buffer.from(row.body);
  if (
    row.sizeBytes !== body.length ||
    row.digest !== digestOf(row.name, row.kind, row.mime, body)
  )
    throw new BusinessException(ErrorCode.NOT_FOUND);
  let item: CloudAttachment;
  if (row.kind === 'text') {
    if (row.mime !== TEXT_MIME)
      throw new BusinessException(ErrorCode.NOT_FOUND);
    const text = body.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(body))
      throw new BusinessException(ErrorCode.NOT_FOUND);
    item = { kind: 'text', name: row.name, text };
  } else if (row.kind === 'image' && IMAGE_MIMES.has(row.mime)) {
    item = {
      kind: 'image',
      name: row.name,
      data: `data:${row.mime};base64,${body.toString('base64')}`,
    };
  } else {
    throw new BusinessException(ErrorCode.NOT_FOUND);
  }
  const parsed = cloudAttachmentsSchema.safeParse([item]);
  if (!parsed.success) throw new BusinessException(ErrorCode.NOT_FOUND);
  try {
    attachmentMeta(parsed.data);
  } catch {
    throw new BusinessException(ErrorCode.NOT_FOUND);
  }
  return parsed.data[0];
}

async function lockUser(tx: Prisma.TransactionClient, userId: number) {
  await tx.$queryRaw`
    SELECT 1::int AS locked FROM pg_advisory_xact_lock(${USER_LOCK_KEY}::int, ${userId}::int)
  `;
}

async function requireActiveUser(tx: Prisma.TransactionClient, userId: number) {
  const [active] = await tx.$queryRaw<{ id: number }[]>`
    SELECT 1::int AS id FROM users WHERE id = ${userId} AND is_active FOR SHARE
  `;
  if (!active) throw new BusinessException(ErrorCode.FORBIDDEN);
}

function termHash(term: string) {
  return createHash('sha256').update(term).digest('hex');
}

function decodeBoundary(userId: number, q: string, cursor: string) {
  let payload: z.infer<typeof cursorPayload>;
  try {
    const raw = Buffer.from(cursor, 'base64url');
    if (raw.toString('base64url') !== cursor) throw new Error();
    payload = cursorPayload.parse(JSON.parse(raw.toString('utf8')));
  } catch {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
  const [owner, term, createdAt, id] = payload;
  if (owner !== userId || term !== termHash(q))
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return Prisma.sql`AND (created_at, id) < (${new Date(createdAt)}::timestamptz, ${id}::uuid)`;
}

function publicFile(row: ListRow): CloudFile {
  const parsed = cloudFileSchema.safeParse({
    id: row.id,
    name: row.name,
    kind: row.kind,
    sizeBytes: row.sizeBytes,
    origin: row.origin,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt.toISOString(),
  });
  if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return parsed.data;
}

type FileGroup = NonNullable<CloudFileQuery['group']>;

// Role of the conversation message that currently associates a cloud file:
// user messages own the sources (attachments), assistant messages own the
// artifacts they generated. cloud_files.origin is NOT the grouping criterion.
const FILE_GROUPS: Record<FileGroup, string> = {
  source: 'user',
  artifact: 'assistant',
};

type GroupPageRow = ListRow & {
  sequence: number;
  position: number;
};

const groupCursorPayload = z.tuple([
  z.literal('group'),
  z.number(),
  z.uuid(),
  z.enum(['source', 'artifact']),
  z.number().int().min(0).max(2147483647),
  z.number().int().min(0).max(9),
  z.uuid(),
]);

function decodeGroupBoundary(
  userId: number,
  conversationId: string,
  group: FileGroup,
  cursor: string,
) {
  let payload: z.infer<typeof groupCursorPayload>;
  try {
    const raw = Buffer.from(cursor, 'base64url');
    if (raw.toString('base64url') !== cursor) throw new Error();
    payload = groupCursorPayload.parse(JSON.parse(raw.toString('utf8')));
  } catch {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
  const [tag, owner, conversation, kind, sequence, position, fileId] = payload;
  if (
    tag !== 'group' ||
    owner !== userId ||
    conversation.toLowerCase() !== conversationId.toLowerCase() ||
    kind !== group
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return {
    sequence,
    position,
    fileId: fileId.toLowerCase(),
  };
}

// Keyset page over one group of a conversation, ordered by the latest
// associating message (sequence DESC), the attachment position (ASC) and the
// file id (ASC). Only metadata columns are selected; file bodies are never
// read here. Files that appear in several messages of the group are
// deduplicated by file id, keeping the row of their latest association.
async function listGroupPage(
  tx: Prisma.TransactionClient,
  userId: number,
  conversationId: string,
  group: FileGroup,
  boundary: { sequence: number; position: number; fileId: string } | null,
): Promise<{ rows: GroupPageRow[]; hasMore: boolean }> {
  const role = FILE_GROUPS[group];
  const keyset = boundary
    ? Prisma.sql`AND (sequence < ${boundary.sequence}::int OR (sequence = ${boundary.sequence}::int AND (position, id) > (${boundary.position}::int, ${boundary.fileId}::uuid)))`
    : Prisma.empty;
  const rows = await tx.$queryRaw<GroupPageRow[]>`
    WITH ranked AS (
      SELECT f.id, f.name, f.kind, f.size_bytes AS "sizeBytes", f.origin,
             f.created_at AS "createdAt", f.last_used_at AS "lastUsedAt",
             m.sequence, mf.position,
             ROW_NUMBER() OVER (
               PARTITION BY f.id ORDER BY m.sequence DESC, mf.position ASC
             ) AS rank
      FROM message_files mf
      JOIN conversations c
        ON c.id = mf.conversation_id
        AND c.user_id = mf.user_id
        AND c.deleted_at IS NULL
      JOIN messages m
        ON m.conversation_id = mf.conversation_id
        AND m.id = mf.message_id
        AND m.role = ${role}::"MessageRole"
        AND m.status = 'completed'
      JOIN cloud_files f
        ON f.id = mf.file_id
        AND f.user_id = mf.user_id
      WHERE mf.conversation_id = ${conversationId}::uuid
        AND mf.user_id = ${userId}
    )
    SELECT id, name, kind, "sizeBytes", origin, "createdAt", "lastUsedAt",
           sequence, position
    FROM ranked
    WHERE rank = 1 ${keyset}
    ORDER BY sequence DESC, position ASC, id ASC
    LIMIT ${PAGE_SIZE + 1}
  `;
  return { rows, hasMore: rows.length > PAGE_SIZE };
}

function sameBytes(existing: StoredRow, item: EncodedItem) {
  if (
    !(existing.body instanceof Uint8Array) ||
    existing.digest !== item.digest ||
    existing.name !== item.name ||
    existing.kind !== item.kind ||
    existing.mime !== item.mime ||
    existing.sizeBytes !== item.body.length
  )
    return false;
  return Buffer.from(existing.body).equals(item.body);
}

@Injectable()
export class CloudFileService {
  constructor(private readonly db: PrismaService) {}

  async save(
    tx: Prisma.TransactionClient,
    userId: number,
    items: readonly CloudAttachment[],
    origin: CloudFileOrigin = 'uploaded',
  ): Promise<string[]> {
    if (!items.length) return [];
    if (!isOrigin(origin))
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const parsed = cloudAttachmentsSchema.safeParse(items);
    if (!parsed.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    try {
      attachmentMeta(parsed.data);
    } catch {
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
    const encoded = parsed.data.map(encodeItem);

    await lockUser(tx, userId);
    await requireActiveUser(tx, userId);

    const [usage] = await tx.$queryRaw<{ used: bigint }[]>`
      SELECT COALESCE(SUM(size_bytes), 0)::bigint AS used
      FROM cloud_files WHERE user_id = ${userId}
    `;
    let used = Number(usage?.used ?? 0n);

    const ids: string[] = [];
    for (const item of encoded) {
      const [existing] = await tx.$queryRaw<StoredRow[]>`
        SELECT id, name, kind, mime, size_bytes AS "sizeBytes", body, digest
        FROM cloud_files
        WHERE user_id = ${userId} AND digest = ${item.digest}
        FOR UPDATE
      `;
      if (existing) {
        if (sameBytes(existing, item)) {
          await tx.$executeRaw`
            UPDATE cloud_files SET last_used_at = statement_timestamp()
            WHERE id = ${existing.id}::uuid AND user_id = ${userId}
          `;
          ids.push(existing.id);
          continue;
        }
        // Same user-owned digest slot with different stored bytes: never
        // overwrite or silently return it.
        throw new BusinessException(ErrorCode.CONFLICT);
      }
      if (used + item.body.length > QUOTA_BYTES)
        throw new CloudFileQuotaException();
      const id = randomUUID();
      await tx.$executeRaw`
        INSERT INTO cloud_files (
          id, user_id, name, kind, mime, body, size_bytes, digest, origin
        ) VALUES (
          ${id}::uuid, ${userId}::int, ${item.name}, ${item.kind}, ${item.mime},
          ${item.body}, ${item.body.length}::int, ${item.digest}, ${origin}
        )
      `;
      used += item.body.length;
      ids.push(id);
    }
    return ids;
  }

  async load(
    tx: Prisma.TransactionClient,
    userId: number,
    ids: readonly string[],
  ): Promise<CloudAttachment[]> {
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_LOAD_ITEMS ||
      ids.some((id) => typeof id !== 'string' || !UUID.test(id))
    )
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    if (!ids.length) return [];
    await lockUser(tx, userId);
    await requireActiveUser(tx, userId);

    const lowered = ids.map((id) => id.toLowerCase());
    const rows = await tx.$queryRaw<StoredRow[]>`
      SELECT id, name, kind, mime, size_bytes AS "sizeBytes", body, digest
      FROM cloud_files
      WHERE user_id = ${userId}
        AND id IN (${Prisma.join(lowered.map((id) => Prisma.sql`${id}::uuid`))})
      FOR SHARE
    `;
    const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
    const result = lowered.map((id) => {
      const row = byId.get(id);
      if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
      return decodeItem(row);
    });
    if (!cloudAttachmentsSchema.safeParse(result).success)
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    return result;
  }

  async list(userId: number, query: CloudFileQuery): Promise<CloudFileList> {
    const checked = cloudFileQuerySchema.safeParse(query);
    if (!checked.success) throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const term = checked.data.q ?? '';
    if (term.includes('\0') || /\p{Cs}/u.test(term))
      throw new BusinessException(ErrorCode.INVALID_PARAMS);
    const group = checked.data.group;
    if (group) {
      if (
        !checked.data.conversationId ||
        checked.data.q !== undefined ||
        checked.data.origin !== undefined
      )
        throw new BusinessException(ErrorCode.INVALID_PARAMS);
    }
    const groupBoundary =
      group && checked.data.conversationId && checked.data.cursor
        ? decodeGroupBoundary(
            userId,
            checked.data.conversationId,
            group,
            checked.data.cursor,
          )
        : null;
    return this.db.$transaction(async (tx) => {
      await requireActiveUser(tx, userId);
      const [usage] = await tx.$queryRaw<{ used: bigint }[]>`
        SELECT COALESCE(SUM(size_bytes), 0)::bigint AS used
        FROM cloud_files WHERE user_id = ${userId}
      `;
      if (group) {
        const conversationId = checked.data.conversationId!;
        const { rows, hasMore } = await listGroupPage(
          tx,
          userId,
          conversationId,
          group,
          groupBoundary,
        );
        const page = rows.slice(0, PAGE_SIZE);
        const last = page.at(-1);
        return {
          list: page.map(publicFile),
          nextCursor:
            hasMore && last
              ? Buffer.from(
                  JSON.stringify([
                    'group',
                    userId,
                    conversationId.toLowerCase(),
                    group,
                    last.sequence,
                    last.position,
                    last.id.toLowerCase(),
                  ]),
                ).toString('base64url')
              : null,
          usedBytes: Number(usage?.used ?? 0n),
          quotaBytes: QUOTA_BYTES,
        };
      }
      const origin = checked.data.origin;
      const scopeKey = JSON.stringify([
        term,
        checked.data.conversationId ?? null,
        ...(origin ? [origin] : []),
      ]);
      const boundary = checked.data.cursor
        ? decodeBoundary(userId, scopeKey, checked.data.cursor)
        : Prisma.empty;
      const match = term
        ? Prisma.sql`AND strpos(lower(name), lower(${term})) > 0`
        : Prisma.empty;
      const originFilter = origin
        ? Prisma.sql`AND origin = ${origin}`
        : Prisma.empty;
      const scope = checked.data.conversationId
        ? Prisma.sql`AND EXISTS (SELECT 1 FROM message_files mf JOIN conversations c ON c.id=mf.conversation_id AND c.user_id=mf.user_id WHERE mf.file_id=cloud_files.id AND mf.user_id=cloud_files.user_id AND mf.conversation_id=${checked.data.conversationId}::uuid AND c.deleted_at IS NULL)`
        : Prisma.empty;
      const rows = await tx.$queryRaw<ListRow[]>`
        SELECT id, name, kind, size_bytes AS "sizeBytes", origin,
               created_at AS "createdAt", last_used_at AS "lastUsedAt"
        FROM cloud_files
        WHERE user_id = ${userId} ${match} ${originFilter} ${scope} ${boundary}
        ORDER BY created_at DESC, id DESC
        LIMIT ${PAGE_SIZE + 1}
      `;
      const page = rows.slice(0, PAGE_SIZE);
      const last = page.at(-1);
      return {
        list: page.map(publicFile),
        nextCursor:
          rows.length > PAGE_SIZE && last
            ? Buffer.from(
                JSON.stringify([
                  userId,
                  termHash(scopeKey),
                  last.createdAt.toISOString(),
                  last.id,
                ]),
              ).toString('base64url')
            : null,
        usedBytes: Number(usage?.used ?? 0n),
        quotaBytes: QUOTA_BYTES,
      };
    });
  }

  async get(userId: number, id: string): Promise<CloudAttachment> {
    const [item] = await this.db.$transaction((tx) =>
      this.load(tx, userId, [id]),
    );
    if (!item) throw new BusinessException(ErrorCode.NOT_FOUND);
    return item;
  }

  async remove(userId: number, id: string): Promise<{ deleted: boolean }> {
    if (typeof id !== 'string' || !UUID.test(id))
      throw new BusinessException(ErrorCode.NOT_FOUND);
    return this.db.$transaction(async (tx) => {
      await lockUser(tx, userId);
      await requireActiveUser(tx, userId);
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM cloud_files
        WHERE id = ${id}::uuid AND user_id = ${userId}
        FOR UPDATE
      `;
      if (!row) throw new BusinessException(ErrorCode.NOT_FOUND);
      const [busy] = await tx.$queryRaw<{ busy: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM message_files f
          JOIN messages a
            ON a.conversation_id = f.conversation_id
            AND a.parent_id = f.message_id
          WHERE f.user_id = ${userId}::int
            AND f.file_id = ${row.id}::uuid
            AND a.role = 'assistant'
            AND a.status = 'generating'
        ) AS busy
      `;
      if (busy?.busy) throw new BusinessException(ErrorCode.CONFLICT);
      // Drop any cached part references before ON DELETE CASCADE removes
      // their links. The normal read projection rebuilds surviving parts.
      await tx.$executeRaw`
        UPDATE messages AS m
        SET parts = NULL, parts_version = NULL, revision = m.revision + 1
        FROM message_files f
        WHERE f.message_id = m.id AND f.conversation_id = m.conversation_id
          AND f.user_id = ${userId} AND f.file_id = ${row.id}::uuid
          AND m.status <> 'generating'
      `;
      await tx.$executeRaw`
        DELETE FROM cloud_files WHERE id = ${row.id}::uuid AND user_id = ${userId}
      `;
      return { deleted: true };
    });
  }
}

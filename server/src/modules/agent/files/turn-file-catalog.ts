import {
  localAttachmentNameSchema,
  type CloudAttachment,
} from '@best/contracts';
import { z } from 'zod';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { CloudFileService } from './cloud-file.service.js';
import { type AgentIdentity, ToolError } from '../runtime/tool-policy.js';

export type TurnFile = {
  id: string;
  name: string;
  kind: 'text' | 'image';
  sizeBytes: number;
  source: 'uploaded' | 'generated';
};

const Row = z.strictObject({
  id: z.uuid(),
  name: localAttachmentNameSchema,
  kind: z.enum(['text', 'image']),
  sizeBytes: z.number().int().nonnegative(),
  source: z.enum(['uploaded', 'generated']),
});

const denied = (): ToolError => new ToolError('tool-denied');

export class TurnCatalog {
  private readonly shown = new Set<string>();
  constructor(
    private readonly db: PrismaService,
    private readonly files: CloudFileService,
    private readonly owner: AgentIdentity,
  ) {}

  private active(): Prisma.Sql {
    const { userId, conversationId, assistantId } = this.owner;
    return Prisma.sql`
      SELECT a.sequence, (a.tool_history IS NOT NULL OR a.mcp_history_hash IS NOT NULL) AS protected
      FROM messages a
      JOIN conversations c ON c.id=a.conversation_id
      JOIN users u ON u.id=c.user_id
      WHERE a.id=${assistantId}::uuid AND a.conversation_id=${conversationId}::uuid
        AND c.user_id=${userId}::int AND c.deleted_at IS NULL AND u.is_active
        AND a.status='generating' AND a.role='assistant'`;
  }

  private members(): Prisma.Sql {
    const { userId, conversationId } = this.owner;
    return Prisma.sql`
      FROM message_files mf
      JOIN messages m ON m.id=mf.message_id AND m.conversation_id=mf.conversation_id
      JOIN cloud_files f ON f.id=mf.file_id AND f.user_id=mf.user_id
      JOIN active AS a ON m.sequence<a.sequence
      WHERE mf.user_id=${userId}::int AND mf.conversation_id=${conversationId}::uuid
        AND m.status='completed' AND m.role IN ('assistant','user')`;
  }

  async check(signal: AbortSignal): Promise<{ protected: boolean }> {
    signal.throwIfAborted();
    const shown = [...this.shown];
    const ids = shown.length
      ? Prisma.join(shown.map((id) => Prisma.sql`${id}::uuid`))
      : Prisma.sql`NULL::uuid`;
    const [row] = await this.db.$queryRaw<
      { protected: boolean; seen: bigint }[]
    >`
      WITH active AS (${this.active()})
      SELECT protected, (SELECT CASE WHEN ${shown.length} > 0 THEN (
        SELECT COUNT(DISTINCT f.id) ${this.members()} AND f.id IN (${ids})
      ) ELSE 0 END) AS seen FROM active`;
    signal.throwIfAborted();
    if (!row || Number(row.seen) !== shown.length) throw denied();
    return { protected: row.protected === true };
  }

  async page(
    offset: number,
    limit: number,
    signal: AbortSignal,
    filter?: { query: string; fileId?: string },
  ): Promise<{ files: TurnFile[]; next: number | null }> {
    signal.throwIfAborted();
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit <= 0
    )
      throw new ToolError('tool-invalid');
    const parts: Prisma.Sql[] = [];
    if (filter) {
      const { query, fileId } = filter;
      if (typeof query !== 'string') throw new ToolError('tool-invalid');
      if (fileId !== undefined) {
        if (typeof fileId !== 'string' || !fileId) throw denied();
        parts.push(Prisma.sql`AND f.id=${fileId}::uuid`);
      }
      if (query)
        parts.push(Prisma.sql`AND (strpos(lower(f.name), lower(${query})) > 0
        OR strpos(lower(CASE WHEN f.kind='text' THEN convert_from(f.body,'UTF8') ELSE '' END), lower(${query})) > 0)`);
    }
    const extra = parts.length
      ? Prisma.sql`${Prisma.join(parts, ' ')}`
      : Prisma.empty;
    const rows = await this.db.$queryRaw<unknown[]>`
      WITH active AS (${this.active()}),
      scoped AS (
        SELECT DISTINCT ON (f.id) f.id, f.name, f.kind, f.size_bytes AS "sizeBytes",
          f.origin AS source,
          m.sequence, mf.position ${this.members()} ${extra}
        ORDER BY f.id, m.sequence DESC, mf.position ASC
      )
      SELECT id, name, kind, "sizeBytes", source FROM scoped
      ORDER BY sequence DESC, position ASC, id OFFSET ${offset} LIMIT ${limit + 1}`;
    signal.throwIfAborted();
    const parsed = z.array(Row).safeParse(rows.slice(0, limit));
    if (!parsed.success) throw denied();
    const files: TurnFile[] = parsed.data;
    for (const file of files) this.shown.add(file.id);
    await this.check(signal);
    signal.throwIfAborted();
    return { files, next: rows.length > limit ? offset + limit : null };
  }

  async load(fileId: string, signal: AbortSignal): Promise<CloudAttachment> {
    signal.throwIfAborted();
    if (typeof fileId !== 'string' || !fileId) throw denied();
    const id = z.uuid().safeParse(fileId);
    if (!id.success) throw denied();
    const normalized = fileId.toLowerCase();
    const result = await this.db.$transaction(async (tx) => {
      const { userId } = this.owner;
      signal.throwIfAborted();
      const [row] = await tx.$queryRaw<{ allowed: boolean }[]>`
        WITH active AS (${this.active()})
        SELECT EXISTS (SELECT 1 ${this.members()} AND f.id=${normalized}::uuid) AS allowed`;
      signal.throwIfAborted();
      if (row?.allowed !== true) throw denied();
      const loaded = await this.files.load(tx, userId, [normalized]);
      signal.throwIfAborted();
      if (!loaded.length) throw denied();
      this.shown.add(normalized);
      return loaded[0];
    });
    signal.throwIfAborted();
    return result;
  }
}

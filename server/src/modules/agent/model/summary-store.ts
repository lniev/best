import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';

const VERSION = 1;
const coverageSchema = z
  .array(
    z.strictObject({
      id: z.uuid(),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .min(1)
  .max(4096);
export type SourceStamp = z.infer<typeof coverageSchema>[number];
type Scope = { userId: number; conversationId: string; modelId: string };

// The separator cannot occur in PostgreSQL text. Never cache an attachment,
// an activity payload or an authorization proof in the summary table.
export function sourceStamp(
  id: string,
  question: string,
  answer: string,
): SourceStamp {
  return {
    id,
    digest: createHash('sha256')
      .update(question)
      .update('\0')
      .update(answer)
      .digest('hex'),
  };
}

function matches(expected: SourceStamp[], actual: SourceStamp[]) {
  return expected.every(
    ({ id, digest }, i) => actual[i]?.id === id && actual[i].digest === digest,
  );
}

// One instance per model run. Reads always check the currently authorized
// branch. A slow worker cannot overwrite a later run's checkpoint.
export class SummaryStore {
  private updatedAt?: Date;
  private writable = false;

  constructor(
    private readonly db: Pick<
      PrismaService,
      'conversationSummary' | '$queryRaw'
    >,
    private readonly scope: Scope,
  ) {}

  async prefix(current: SourceStamp[]) {
    this.writable = false;
    if (!current.length) return;
    const row = await this.db.conversationSummary.findUnique({
      where: {
        userId_conversationId_modelId: this.scope,
        conversation: { deletedAt: null },
      },
      select: { version: true, updatedAt: true, coverage: true, summary: true },
    });
    if (row && row.version !== VERSION) return;
    this.updatedAt = row?.updatedAt;
    this.writable = true;
    if (!row) return;
    const covered = coverageSchema.safeParse(row.coverage).data;
    if (!covered) return;
    const shift = covered.findIndex(({ id }) => id === current[0].id);
    if (shift < 0) return;
    const shared = covered.slice(shift);
    if (current.length < shared.length && matches(current, shared)) {
      // A smaller prompt might need fewer turns compacted than last time.
      // Never summarize a retained turn twice or regress the shared cursor.
      this.writable = false;
      return;
    }
    if (!matches(shared, current)) return;
    const older = covered.slice(0, shift);
    if (older.length) {
      // SQL/graph history is bounded. Only extend beyond its left edge for
      // unchanged plain pairs: any protected row needs a fresh normal restore.
      // Fetch fingerprints, not an unbounded transcript or any raw tool data.
      const { conversationId, userId } = this.scope;
      const rows = await this.db.$queryRaw<SourceStamp[]>(Prisma.sql`
        SELECT m.id, encode(sha256(convert_to(q.content, 'UTF8') ||
          decode('00', 'hex') || convert_to(m.content, 'UTF8')), 'hex') AS digest
        FROM messages m
        JOIN messages q ON q.conversation_id = m.conversation_id AND q.id = m.parent_id
        JOIN conversations c ON c.id = m.conversation_id
        WHERE c.id = ${conversationId}::uuid AND c.user_id = ${userId}
          AND c.deleted_at IS NULL
          AND m.role = 'assistant' AND m.status = 'completed'
          AND q.role = 'user' AND q.status = 'completed'
          AND m.tool_history IS NULL AND m.mcp_history_hash IS NULL AND m.activities IS NULL
          AND m.sequence < (SELECT sequence FROM messages WHERE id = ${current[0].id}::uuid
                            AND conversation_id = c.id)
          AND m.id IN (${Prisma.join(older.map(({ id }) => Prisma.sql`${id}::uuid`))})
        ORDER BY m.sequence
      `);
      if (!matches(older, rows)) return;
    }
    return { summary: row.summary, count: covered.length - shift, older };
  }

  async save(coverage: SourceStamp[], summary: Record<string, string>) {
    if (!this.writable || !coverageSchema.safeParse(coverage).success) return;
    const data = { version: VERSION, coverage, summary };
    const updatedAt = new Date(
      Math.max(Date.now(), (this.updatedAt?.getTime() ?? 0) + 1),
    );
    if (this.updatedAt) {
      const result = await this.db.conversationSummary.updateMany({
        where: {
          ...this.scope,
          version: VERSION,
          updatedAt: this.updatedAt,
          conversation: { deletedAt: null },
        },
        data: { ...data, updatedAt },
      });
      if (!result.count) this.writable = false;
    } else {
      await this.db.conversationSummary.create({
        data: { ...this.scope, ...data, updatedAt },
      });
    }
    this.updatedAt = updatedAt;
  }
}

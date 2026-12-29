import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { Pool } from 'pg';
import { Prisma } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  type AttemptSaver,
  type CheckpointAttempt,
  type CheckpointScope,
  CheckpointError,
  createAttempt,
  storage,
  threadIdFor,
} from './attempt-saver.js';

export {
  type AttemptSaver,
  type CheckpointAttempt,
  type CheckpointScope,
  CheckpointError,
  createAttempt,
} from './attempt-saver.js';

@Injectable()
export class CheckpointService implements OnApplicationShutdown {
  private readonly logger = new Logger(CheckpointService.name);
  private ready?: Promise<PostgresSaver>;
  private closed = false;

  constructor(private readonly prisma: PrismaService) {}

  private async connect() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString?.trim()) throw new CheckpointError('not_ready');
    const pool = new Pool({
      connectionString,
      max: 5,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
    });
    pool.on('error', () => this.logger.warn('Checkpoint connection lost'));
    try {
      // PostgresSaver 1.2.0 ships migrations 0..5. Setup is deployment-only.
      const { rows } = await pool.query<{ ready: boolean }>(`
        SELECT count(*) = 6
          AND to_regclass('langgraph.checkpoints') IS NOT NULL
          AND to_regclass('langgraph.checkpoint_blobs') IS NOT NULL
          AND to_regclass('langgraph.checkpoint_writes') IS NOT NULL AS ready
        FROM langgraph.checkpoint_migrations WHERE v BETWEEN 0 AND 5
      `);
      if (!rows[0]?.ready) throw new CheckpointError('not_ready');
      return new PostgresSaver(pool, undefined, { schema: 'langgraph' });
    } catch (error) {
      await pool.end();
      throw error;
    }
  }

  private saver() {
    if (this.closed) throw new CheckpointError();
    this.ready ??= storage(() => this.connect()).catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  async open({
    userId,
    conversationId,
    assistantId,
    previousAssistantId,
    runOwner,
  }: CheckpointAttempt): Promise<AttemptSaver> {
    const saver = await this.saver();
    return createAttempt(
      saver,
      { userId, conversationId, assistantId, previousAssistantId },
      // A late write either finishes before soft deletion or fails this check.
      // Lock only for this saver operation, never for a model or tool call.
      (write) =>
        this.prisma.$transaction(
          async (tx) => {
            const guard = runOwner
              ? Prisma.sql`
                  AND NOT EXISTS (
                    SELECT 1 FROM public.cloud_turn_jobs j
                    WHERE j.assistant_id = m.id
                      AND (j.owner_id <> ${runOwner}::uuid
                        OR j.lease_until <= statement_timestamp()
                        OR j.stop_requested
                        OR j.deadline_at <= statement_timestamp())
                  )`
              : Prisma.empty;
            const rows = await tx.$queryRaw<{ id: string }[]>`
                SELECT c.id FROM public.conversations c
                JOIN public.messages m ON m.conversation_id = c.id
                WHERE c.id = ${conversationId}::uuid AND c.user_id = ${userId}
                  AND c.deleted_at IS NULL AND m.id = ${assistantId}::uuid
                  AND m.role = 'assistant' AND m.status = 'generating'
                  ${guard}
                FOR SHARE OF c, m
              `;
            if (!rows.length) throw new CheckpointError();
            return write();
          },
          { timeout: 20_000 },
        ),
    );
  }

  async deleteThread(scope: CheckpointScope) {
    const threadId = threadIdFor(scope);
    const saver = await this.saver();
    await storage(() => saver.deleteThread(threadId));
  }

  async onApplicationShutdown() {
    if (this.closed) return;
    this.closed = true;
    const saver = await this.ready?.catch(() => undefined);
    if (saver) await storage(() => saver.end());
  }
}

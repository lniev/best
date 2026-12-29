import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ModelReference } from '../model/model.service.js';
import { settleInterruptedParts } from '../conversation/message-parts.js';

const LEASE_SECONDS = 15;
const MAX_JOBS_PER_USER = 3;
const USER_LOCK_KEY = 19317;

export type Progress = {
  phase: 'model' | 'tools';
  calls: number;
  tokens: number;
  bytes: number;
};

export type CloudJob = Progress & {
  assistantId: string;
  userId: number;
  sessionId: string;
  conversationId: string;
  ownerId: string;
  deadlineAt: Date;
  reference: ModelReference & { attachmentDestination?: string };
  previousAssistantId: string | null;
  stopRequested: boolean;
  attempts: number;
};

type HeartbeatRow = { stopRequested: boolean };

@Injectable()
export class CloudJobStore {
  constructor(private readonly db: PrismaService) {}

  async create(job: CloudJob): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      // Serialize admission per user. The SELECT wrapper keeps Prisma from
      // mapping a `void` function result to an unsupported type.
      await tx.$queryRaw`
        SELECT 1::int AS locked FROM pg_advisory_xact_lock(${USER_LOCK_KEY}::int, ${job.userId}::int)
      `;
      const count = await tx.$executeRaw`
        INSERT INTO cloud_turn_jobs (
          assistant_id, user_id, session_id, conversation_id, owner_id,
          lease_until, deadline_at, stop_requested, attempts, phase,
          reference, previous_assistant_id, calls, tokens, bytes
        )
        SELECT
          ${job.assistantId}::uuid, ${job.userId}::int, ${job.sessionId}::uuid,
          ${job.conversationId}::uuid, ${job.ownerId}::uuid,
          statement_timestamp() + make_interval(secs => ${LEASE_SECONDS}::int), ${job.deadlineAt}::timestamptz,
          false, 0, ${job.phase}::text, ${JSON.stringify(job.reference)}::jsonb,
          ${job.previousAssistantId}::uuid, ${job.calls}::int, ${job.tokens}::int,
          ${job.bytes}::int
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        JOIN auth_sessions s ON s.id = ${job.sessionId}::uuid
        WHERE m.id = ${job.assistantId}::uuid
          AND m.conversation_id = ${job.conversationId}::uuid
          AND m.role = 'assistant' AND m.status = 'generating'
          AND m.model_id = ${job.reference.id}::uuid
          AND c.user_id = ${job.userId}::int AND c.deleted_at IS NULL
          AND s.user_id = ${job.userId}::int AND s.revoked_at IS NULL
          AND s.expires_at > statement_timestamp()
          AND (
            SELECT count(*) FROM cloud_turn_jobs existing
            WHERE existing.user_id = ${job.userId}::int
          ) < ${MAX_JOBS_PER_USER}::int
        ON CONFLICT (assistant_id) DO NOTHING
      `;
      return count === 1;
    });
  }

  async save(job: CloudJob): Promise<boolean> {
    const count = await this.db.$executeRaw`
      UPDATE cloud_turn_jobs
      SET phase = ${job.phase}::text, calls = ${job.calls}::int,
          tokens = ${job.tokens}::int, bytes = ${job.bytes}::int
      WHERE assistant_id = ${job.assistantId}::uuid
        AND owner_id = ${job.ownerId}::uuid
        AND lease_until > statement_timestamp()
        AND stop_requested = false
        AND deadline_at > statement_timestamp()
    `;
    return count === 1;
  }

  async heartbeat(job: CloudJob): Promise<'active' | 'stop' | 'lost'> {
    const rows = await this.db.$queryRaw<HeartbeatRow[]>`
      UPDATE cloud_turn_jobs
      SET lease_until = statement_timestamp() + make_interval(secs => ${LEASE_SECONDS}::int)
      WHERE assistant_id = ${job.assistantId}::uuid
        AND owner_id = ${job.ownerId}::uuid
        AND lease_until > statement_timestamp()
      RETURNING stop_requested AS "stopRequested"
    `;
    const row = rows[0];
    if (!row) return 'lost';
    return row.stopRequested ? 'stop' : 'active';
  }

  async claim(): Promise<CloudJob | undefined> {
    const ownerId = randomUUID();
    const rows = await this.db.$queryRaw<CloudJob[]>`
      WITH candidate AS (
        SELECT assistant_id
        FROM cloud_turn_jobs
        WHERE lease_until <= statement_timestamp()
        ORDER BY lease_until ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE cloud_turn_jobs j
      SET owner_id = ${ownerId}::uuid,
          lease_until = statement_timestamp() + make_interval(secs => ${LEASE_SECONDS}::int),
          attempts = j.attempts + 1
      FROM candidate
      WHERE j.assistant_id = candidate.assistant_id
      RETURNING
        j.assistant_id AS "assistantId",
        j.user_id AS "userId",
        j.session_id AS "sessionId",
        j.conversation_id AS "conversationId",
        j.owner_id AS "ownerId",
        j.deadline_at AS "deadlineAt",
        j.reference AS "reference",
        j.previous_assistant_id AS "previousAssistantId",
        j.stop_requested AS "stopRequested",
        j.attempts AS "attempts",
        j.phase AS "phase",
        j.calls AS "calls",
        j.tokens AS "tokens",
        j.bytes AS "bytes"
    `;
    return rows[0];
  }

  async stop(
    login: AuthLogin,
    conversationId: string,
    assistantId: string,
  ): Promise<boolean> {
    const count = await this.db.$executeRaw`
      UPDATE cloud_turn_jobs
      SET stop_requested = true
      WHERE assistant_id = ${assistantId}::uuid
        AND conversation_id = ${conversationId}::uuid
        AND user_id = ${login.userId}::int
        AND session_id = ${login.sessionId}::uuid
        AND EXISTS (
          SELECT 1 FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          WHERE m.id = ${assistantId}::uuid
            AND m.conversation_id = ${conversationId}::uuid
            AND m.role = 'assistant' AND m.status = 'generating'
            AND c.user_id = ${login.userId}::int AND c.deleted_at IS NULL
        )
    `;
    return count > 0;
  }

  async release(job: CloudJob): Promise<void> {
    await this.db.$executeRaw`
      UPDATE cloud_turn_jobs
      SET lease_until = statement_timestamp()
      WHERE assistant_id = ${job.assistantId}::uuid
        AND owner_id = ${job.ownerId}::uuid
        AND lease_until > statement_timestamp()
    `;
  }

  async remove(job: CloudJob): Promise<void> {
    await this.db.$executeRaw`
      DELETE FROM cloud_turn_jobs
      WHERE assistant_id = ${job.assistantId}::uuid
        AND owner_id = ${job.ownerId}::uuid
        AND stop_requested = false
    `;
  }

  async terminate(job: CloudJob, status: 'failed' | 'stopped'): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{ assistantId: string; stopRequested: boolean }>
      >`
        SELECT assistant_id AS "assistantId",
          stop_requested AS "stopRequested"
        FROM cloud_turn_jobs
        WHERE assistant_id = ${job.assistantId}::uuid
          AND owner_id = ${job.ownerId}::uuid
        FOR UPDATE
      `;
      const locked = rows[0];
      if (!locked) return;
      await tx.$executeRaw`
        DELETE FROM cloud_turn_jobs
        WHERE assistant_id = ${locked.assistantId}::uuid
          AND owner_id = ${job.ownerId}::uuid
      `;
      const finalStatus = locked.stopRequested ? 'stopped' : status;
      await tx.$executeRaw`
        UPDATE messages m
        SET status = ${finalStatus}::"MessageStatus",
            updated_at = statement_timestamp(),
            revision = revision + 1, parts = ${settleInterruptedParts(finalStatus)},
            activities = CASE
              WHEN jsonb_typeof(m.activities) = 'array' THEN (
                SELECT coalesce(jsonb_agg(
                  CASE
                    WHEN entry #>> '{part,data,status}' IN ('running','pending')
                      THEN jsonb_set(entry, '{part,data,status}', to_jsonb(${finalStatus === 'stopped' ? 'cancelled' : 'failed'}::text))
                    ELSE entry
                  END ORDER BY ordinal
                ), '[]'::jsonb)
                FROM jsonb_array_elements(m.activities) WITH ORDINALITY AS parts(entry, ordinal)
              )
              ELSE m.activities
            END
        FROM conversations c
        WHERE m.id = ${job.assistantId}::uuid
          AND m.conversation_id = ${job.conversationId}::uuid
          AND m.role = 'assistant' AND m.status = 'generating'
          AND c.id = m.conversation_id
          AND c.user_id = ${job.userId}::int
      `;
    });
  }
}

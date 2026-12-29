import { Prisma } from '../../../generated/prisma/client.js';

// Cancellation and failure still need their final write under the same lease.
export function generationFence(
  runOwner?: string,
  terminal = false,
): Prisma.Sql {
  if (!runOwner) return Prisma.empty;
  const liveness = terminal
    ? Prisma.empty
    : Prisma.sql`OR j.stop_requested OR j.deadline_at <= statement_timestamp()`;
  return Prisma.sql`AND NOT EXISTS (
    SELECT 1 FROM cloud_turn_jobs j
    WHERE j.assistant_id = m.id
      AND (j.owner_id IS DISTINCT FROM ${runOwner}::uuid
        OR j.lease_until <= statement_timestamp() ${liveness})
  )`;
}

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  messagePartsSchema,
  type ChatMessage,
  type CloudAttachment,
  type MessagePart,
} from '@best/contracts';
import {
  activityPart,
  cloudMessageParts,
  findInMessage,
  partSearchText,
} from '@best/message-core';
import { Prisma, type Message } from '../../../generated/prisma/client.js';

type FileLink = {
  position: number;
  cloudFile: { id: string; name: string; sizeBytes: number };
};

function uploadParts(
  message: Pick<ChatMessage, 'id' | 'content' | 'attachmentNames'>,
  files: readonly FileLink[],
) {
  const parts = cloudMessageParts({ ...message, role: 'user' });
  const byPosition = new Map(
    files.map((file) => [file.position, file.cloudFile]),
  );
  let position = 0;
  for (const part of parts) {
    if (part.type !== 'file' || part.generated) continue;
    const file = byPosition.get(position++);
    if (file && file.name === part.name) {
      part.artifactId = file.id;
      part.sizeBytes = file.sizeBytes;
    }
  }
  return parts;
}

function attachmentBytes(item: CloudAttachment) {
  return item.kind === 'text'
    ? Buffer.byteLength(item.text)
    : Buffer.byteLength(item.data.slice(item.data.indexOf(',') + 1), 'base64');
}

export function questionSnapshot(
  content: string,
  saved?: {
    meta: { fileIds: string[]; names: string[] };
    attachments: CloudAttachment[];
  },
) {
  const id = randomUUID();
  const links = saved?.attachments.map((item, position) => ({
    position,
    cloudFile: {
      id: saved.meta.fileIds[position]!,
      name: item.name,
      sizeBytes: attachmentBytes(item),
    },
  }));
  return {
    id,
    content,
    partsVersion: 1,
    revision: 1,
    parts: uploadParts(
      { id, content, attachmentNames: saved?.meta.names },
      links ?? [],
    ),
  };
}

// Stored JSON is a display snapshot, never proof of access. Reproject after
// checking tool provenance, file ownership and late revocations. Older rows,
// corrupted snapshots and deleted file links fall back to the same projection.
export function visibleParts(
  message: ChatMessage,
  row: Pick<Message, 'parts' | 'partsVersion' | 'revision'> & {
    messageFiles?: FileLink[];
  },
): ChatMessage {
  if (message.redacted) return message;
  const projection =
    message.role === 'user'
      ? uploadParts(message, row.messageFiles ?? [])
      : cloudMessageParts(message);
  const stored =
    row.partsVersion === 1 && messagePartsSchema.safeParse(row.parts).data;
  return {
    ...message,
    partsVersion: 1,
    revision: row.revision ?? 0,
    parts:
      stored && isDeepStrictEqual(stored, projection) ? stored : projection,
  };
}

export function searchParts(
  messageId: string,
  parts: readonly MessagePart[],
  term: string,
) {
  const [hit] = findInMessage(parts, term);
  if (hit) return { messageId, ...hit };
}

// The SQL prefilter only returns IDs. Every protected message is a candidate,
// regardless of the term, so permission checks cannot disclose a match. For
// ordinary rows select the same public fields as findInMessage, never JSON text.
export function partSearchCandidates(userId: number, term: string) {
  const operations = (['check', 'build', 'test'] as const).filter((operation) =>
    partSearchText(
      activityPart({
        type: 'data-activity',
        id: 'label',
        data: { kind: 'terminal', status: 'running', operation },
      }),
    )
      .toLowerCase()
      .includes(term.toLowerCase()),
  );
  const terminal = operations.length
    ? Prisma.sql`OR (entry #>> '{part,data,kind}' = 'terminal'
        AND entry #>> '{part,data,operation}' IN (${Prisma.join(operations)}))`
    : Prisma.empty;
  return Prisma.sql`
    CROSS JOIN LATERAL (
      SELECT array_agg(candidate.id ORDER BY candidate.sequence DESC) AS candidates
      FROM (
        SELECT m.id, m.sequence FROM messages m
        WHERE m.conversation_id = c.id AND (
          m.tool_history IS NOT NULL OR m.mcp_history_hash IS NOT NULL
          OR strpos(lower(m.content), lower(${term})) > 0
          OR (m.role = 'user' AND m.attachment_meta IS NOT NULL AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(m.attachment_meta->'names') = 'array'
                THEN m.attachment_meta->'names' ELSE '[]'::jsonb END
            ) AS labels(name)
            WHERE strpos(lower(labels.name), lower(${term})) > 0
          ))
          OR (m.role = 'assistant' AND m.activities IS NOT NULL AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(m.activities) = 'array' THEN m.activities ELSE '[]'::jsonb END
            ) AS activities(entry)
            WHERE (entry #>> '{part,data,kind}' = 'tool'
              AND strpos(lower(entry #>> '{part,data,name}'), lower(${term})) > 0)
              ${terminal}
          ))
          OR (m.role = 'assistant' AND m.status = 'completed' AND EXISTS (
            SELECT 1 FROM message_files f JOIN cloud_files cf
              ON f.file_id = cf.id AND f.user_id = cf.user_id
            WHERE f.message_id = m.id AND f.user_id = ${userId}::int
              AND cf.kind = 'text' AND strpos(lower(cf.name), lower(${term})) > 0
          ))
        )
        UNION ALL
        (SELECT a.id, a.sequence FROM messages a
          WHERE a.conversation_id = c.id AND a.role = 'user'
            AND strpos(lower(c.title), lower(${term})) > 0
          ORDER BY a.sequence DESC LIMIT 1)
      ) candidate
      HAVING count(*) > 0
    ) hits`;
}

// A stale lease can be closed by SQL without a running MessageReducer. Mirror
// the legacy activity update without changing IDs, ordering or older formats.
export function settleInterruptedParts(status: 'stopped' | 'failed') {
  const value = status === 'stopped' ? 'cancelled' : 'failed';
  return Prisma.sql`CASE WHEN parts_version = 1 THEN (
    SELECT coalesce(jsonb_agg(
      CASE WHEN entry->>'type' = 'tool' AND entry->>'status' IN ('running','pending')
        THEN jsonb_set(
          jsonb_set(entry, '{status}', to_jsonb(${value}::text)),
          '{activity,data,status}', to_jsonb(${value}::text), false
        )
      WHEN entry->>'type' IN ('reasoning','todo-list') AND entry #>> '{activity,data,status}' IN ('running','pending')
        THEN jsonb_set(entry, '{activity,data,status}', to_jsonb(${value}::text), false)
        ELSE entry END ORDER BY ordinal
    ), '[]'::jsonb) FROM jsonb_array_elements(parts) WITH ORDINALITY AS body(entry, ordinal)
  ) ELSE parts END`;
}

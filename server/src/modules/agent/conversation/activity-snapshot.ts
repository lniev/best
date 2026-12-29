import { isDeepStrictEqual } from 'node:util';
import {
  canUpdateChatActivity,
  chatMessageSchema,
  isChatActivityActive,
  type ChatActivityEntry,
  type ChatMessage,
} from '@best/contracts';

// Never include a failed parse or the untrusted JSON in an error or a log.
export function parseActivities(
  id: string,
  raw: unknown,
  content?: string,
  status?: ChatMessage['status'],
) {
  if (raw == null) return [];
  const entries = chatMessageSchema.shape.activities.safeParse(raw).data;
  if (!entries) return;
  const seen = new Set([id.toLowerCase()]);
  let last = 0;
  for (const { offset, part } of entries) {
    if (seen.has(part.id) || offset < last) return;
    if (
      content !== undefined &&
      (offset > content.length ||
        /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(
          content.slice(Math.max(0, offset - 1), offset + 1),
        ))
    )
      return;
    if (isChatActivityActive(part.data)) {
      if (status === 'completed') return;
      if (status === 'stopped') part.data.status = 'cancelled';
      if (status === 'failed') part.data.status = 'failed';
    }
    last = offset;
    seen.add(part.id);
  }
  return entries;
}

export function extendsSnapshot(
  previous: readonly ChatActivityEntry[],
  next: readonly ChatActivityEntry[],
  previousLength: number,
) {
  if (next.length < previous.length) return false;
  return next.every(({ offset, part }, i) => {
    const prior = previous[i];
    if (!prior) return offset >= previousLength;
    return (
      prior.offset === offset &&
      prior.part.id === part.id &&
      (isDeepStrictEqual(prior.part.data, part.data) ||
        canUpdateChatActivity(prior.part.data, part.data))
    );
  });
}

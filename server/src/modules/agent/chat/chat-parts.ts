import { isDeepStrictEqual } from 'node:util';
import {
  CHAT_ACTIVITY_LIMITS,
  canUpdateChatActivity,
  chatActivityPartSchema,
  chatMessageSchema,
  cloudSpeedFrameSchema,
  cloudUsageFrameSchema,
  isChatActivityActive,
  type AgentUsage,
  type ChatActivityEntry,
  type ChatActivityPart,
  type ChatMessage,
} from '@best/contracts';
import type { UIMessageChunk } from 'ai';
import { parseActivities } from '../conversation/activity-snapshot.js';

// One instance per admitted assistant. Chat owns serialization, checkpoint,
// permission refresh and cancellation before forwarding each returned chunk.
export function createChatParts(
  assistantId: string,
  previous?: {
    content: string;
    activities?: readonly ChatActivityEntry[];
  },
) {
  const id = chatMessageSchema.shape.id.parse(assistantId);
  const entries = new Map<string, ChatActivityEntry>();
  let content = '';
  // Open text segment id. A seeded instance starts with none: the restored
  // text was already emitted as segment `id` and closed before the seed.
  let textId: string | undefined = id;
  let segment = 0;
  let frames = 0;
  let closed = false;

  if (previous !== undefined) {
    if (typeof previous.content !== 'string')
      throw new Error('Invalid snapshot');
    const raw = previous.activities;
    if (raw !== undefined && !Array.isArray(raw))
      throw new Error('Invalid snapshot');
    const activities = raw ?? [];
    const parsed =
      activities.length === 0
        ? []
        : parseActivities(id, activities, previous.content, 'completed');
    // parseActivities normalizes active parts for other statuses; a saved
    // completed snapshot must round-trip unchanged to be accepted.
    if (
      !parsed ||
      parsed.length !== activities.length ||
      !isDeepStrictEqual(parsed, activities)
    )
      throw new Error('Invalid snapshot');
    content = previous.content;
    for (const entry of parsed) entries.set(entry.part.id, entry);
    frames = parsed.length;
    textId = undefined;
  }

  function checkOpen() {
    if (closed) throw new Error('Answer closed');
  }

  function openText(): UIMessageChunk[] {
    if (textId) return [];
    textId = id + ':' + ++segment;
    return [{ type: 'text-start', id: textId }];
  }

  function closeText(): UIMessageChunk[] {
    if (!textId) return [];
    const chunk = { type: 'text-end', id: textId } as const;
    textId = undefined;
    return [chunk];
  }

  return {
    start: [
      { type: 'start', messageId: id },
      { type: 'text-start', id },
    ] satisfies UIMessageChunk[],

    text(delta: string): UIMessageChunk[] {
      checkOpen();
      const chunks = openText();
      content += delta;
      chunks.push({ type: 'text-delta', id: textId!, delta });
      return chunks;
    },

    // Only the execution layer may issue these already approved projections.
    activity(input: ChatActivityPart): UIMessageChunk[] {
      checkOpen();
      const part = chatActivityPartSchema.safeParse(input).data;
      const previous = part && entries.get(part.id);
      if (
        !part ||
        part.id === id.toLowerCase() ||
        ++frames > CHAT_ACTIVITY_LIMITS.frames ||
        (!previous &&
          (entries.size >= CHAT_ACTIVITY_LIMITS.parts ||
            /[\uD800-\uDBFF]$/.test(content))) ||
        !canUpdateChatActivity(previous?.part.data, part.data)
      )
        throw new Error('Invalid activity');
      entries.set(part.id, {
        offset: previous?.offset ?? content.length,
        part: structuredClone(part),
      });
      return previous ? [part] : [...closeText(), part];
    },

    snapshot() {
      return entries.size
        ? { content, activities: structuredClone([...entries.values()]) }
        : { content };
    },

    usage(report: AgentUsage): UIMessageChunk[] {
      const { tokensPerSecond, estimated: _estimate, scope: _scope, ...data } = report;
      const chunks: UIMessageChunk[] = [];
      // Older clients count unknown display frames against the activity cap.
      if (tokensPerSecond !== undefined && frames < CHAT_ACTIVITY_LIMITS.frames) {
        chunks.push(cloudSpeedFrameSchema.parse({
          type: 'data-output-speed',
          data: tokensPerSecond,
        }));
      }
      chunks.push(cloudUsageFrameSchema.parse({ type: 'data-usage', data }));
      return chunks;
    },

    // Preflight before final persistence. Only send these after commit.
    finish(hasGeneratedFiles = false): UIMessageChunk[] {
      checkOpen();
      if (
        (!content.trim() && !hasGeneratedFiles) ||
        [...entries.values()].some((entry) =>
          isChatActivityActive(entry.part.data),
        )
      )
        throw new Error('Incomplete answer');
      closed = true;
      return [...closeText(), { type: 'finish', finishReason: 'stop' }];
    },

    interrupt(status: 'failed' | 'stopped') {
      closed = true;
      for (const { part } of entries.values()) {
        if (isChatActivityActive(part.data)) {
          part.data.status = status === 'stopped' ? 'cancelled' : 'failed';
        }
      }
    },
  };
}

// Apply only after the history layer has verified the whole turn for display.
// A missing proof is never a reason to expose content or activity metadata.
export function displayAnswer(
  message: ChatMessage,
  allowed: boolean,
): ChatMessage {
  if (message.role !== 'assistant') throw new Error('Expected assistant');
  if (allowed === true && !message.redacted)
    return chatMessageSchema.parse(message);
  const {
    parts: _parts,
    partsVersion: _version,
    revision: _revision,
    activities: _activities,
    generatedFiles: _generatedFiles,
    ...base
  } = message;
  return chatMessageSchema.parse({
    ...base,
    content: message.content ? '当前无权查看此回答' : '',
    redacted: true,
  });
}

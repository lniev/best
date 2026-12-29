import type { ProtectedRef } from './history-schema.js';
import { pluginPair } from './plugin-history.js';
import type {
  ChatActivityEntry,
  CloudAttachment,
  MessagePart,
} from '@best/contracts';
import { cloudMessageParts } from '@best/message-core';
import { extendsSnapshot, parseActivities } from './activity-snapshot.js';
import {
  Prisma,
  type Message,
  type MessageStatus,
} from '../../../generated/prisma/client.js';
import { generationFence } from './generation-fence.js';
import { settleInterruptedParts } from './message-parts.js';
import { interruptedActivity } from './mcp-retry.js';
import type { ModelReference } from '../model/model.service.js';
import {
  MAX_HISTORY_CANDIDATES,
  historyTokenBudget,
  textTokens,
} from '../model/context-window.js';
import {
  hasOnlyPublicActivities,
  type HistoryCall,
  type HistorySource,
  type historyReader,
  type toolHistory,
  reusableCalls,
} from './tool-history.js';

const PAIR_OVERHEAD = 8;
const CHECKPOINT_INTERVAL_MS = 1_000;

type ContextMessage = { role: 'user' | 'assistant'; content: string };
type TerminalStatus = Exclude<MessageStatus, 'generating'>;

type Attempt = Pick<Message, 'id' | 'conversationId' | 'sequence'> &
  Partial<Pick<Message, 'modelId'>>;
type Question = { id: string; content: string };
export type HistoryTurn = {
  assistantId: string;
  question: string;
  answer: string;
  calls: readonly HistoryCall[];
};
type RestoredTurn = Omit<HistoryTurn, 'calls'> & {
  callIds: string[];
  parts?: MessagePart[];
};

type RestoreOptions = {
  turns?: readonly HistoryTurn[];
  signal: AbortSignal;
  reader: ReturnType<typeof historyReader>;
  history: ReturnType<typeof toolHistory>;
  reference?: ModelReference;
};

// A graph checkpoint can only supply paired calls. Confirm every text and
// attempt against the owned, committed SQL branch, including bootstrap turns.
export async function restoreHistory(
  db: Prisma.TransactionClient,
  userId: number,
  answer: Attempt,
  question: Question,
  previousAssistantId: string | null,
  options?: RestoreOptions,
): Promise<RestoredTurn[]> {
  options?.signal.throwIfAborted();
  if (!previousAssistantId) return [];
  const files = {
    orderBy: { position: 'asc' },
    select: {
      cloudFile: { select: { id: true, name: true, sizeBytes: true } },
    },
  } as const;
  const history = await db.message.findMany({
    where: {
      conversationId: answer.conversationId,
      conversation: {
        userId,
        deletedAt: null,
        messages: { some: { id: answer.id, status: 'generating' } },
      },
      sequence: { lt: answer.sequence },
      role: 'assistant',
      status: 'completed',
      parentId: { not: question.id },
      parent: { role: 'user', status: 'completed' },
    },
    orderBy: { sequence: 'desc' },
    take: MAX_HISTORY_CANDIDATES,
    select: {
      id: true,
      modelId: true,
      conversation: { select: { creationModelId: true, modelId: true } },
      content: true,
      toolHistory: true,
      mcpHistoryHash: true,
      activities: true,
      messageFiles: files,
      parent: { select: { id: true, content: true, messageFiles: files } },
    },
  });
  if (history[0]?.id !== previousAssistantId) {
    throw new Error('Generation history changed');
  }
  const context: RestoredTurn[] = [];
  const sources: HistorySource[] = [];
  const refs: ProtectedRef[] = [];
  const remainingBudget = historyTokenBudget(options?.reference);
  let remaining = remainingBudget - textTokens(question.content);
  for (const {
    id,
    modelId,
    conversation,
    parent,
    content,
    toolHistory,
    mcpHistoryHash,
    activities,
    messageFiles,
  } of history) {
    options?.signal.throwIfAborted();
    if (!parent) continue;
    const matches = options?.turns?.filter((turn) => turn.assistantId === id);
    const turn = matches?.[0];
    // A prior tool release was scoped to its original destination. Neither
    // the recorded output nor the answer derived from it may cross models.
    if (
      answer.modelId &&
      (toolHistory != null || mcpHistoryHash != null || turn?.calls.length) &&
      (modelId ?? conversation?.creationModelId ?? conversation?.modelId) !==
        answer.modelId
    )
      continue;
    if (
      matches &&
      (matches.length !== 1 ||
        !turn ||
        turn.question !== parent.content ||
        turn.answer !== content)
    )
      continue;
    const snapshot = parseActivities(id, activities, content, 'completed');
    if (!snapshot) continue;
    const proof = options
      ? await options.reader.read(
          answer.conversationId,
          id,
          toolHistory,
          snapshot,
          mcpHistoryHash,
          content,
          parent.content,
        )
      : toolHistory == null &&
          mcpHistoryHash == null &&
          hasOnlyPublicActivities(snapshot)
        ? { calls: [], sources: [] }
        : undefined;
    if (!proof || (!content.trim() && !messageFiles?.length)) continue;
    let budget =
      remaining -
      textTokens(parent.content) -
      textTokens(content) -
      PAIR_OVERHEAD;
    const callIds: string[] = [];
    if (turn && options) {
      const released = proof.pluginCalls ?? [];
      const personal = turn.calls.filter(
        (call) => !released.some((r) => r.modelCallId === call.callId),
      );
      if (
        released.some((r) => {
          const pairs = turn.calls.filter((c) => c.callId === r.modelCallId);
          return (
            pairs.length > 1 ||
            (pairs.length === 1 && pluginPair(pairs[0], r) !== r.pairHash)
          );
        })
      )
        continue;
      const allowed = await reusableCalls(
        options.reader,
        answer.conversationId,
        personal,
        proof.calls,
      );
      // A business call with no matching record contradicts a plain SQL
      // answer. In that case the derived text is not safe to keep either.
      if (!allowed) continue;
      for (const { name, callId, args, result } of turn.calls) {
        if (proof.protectedRef || !allowed.includes(callId)) continue;
        const cost =
          textTokens(
            JSON.stringify({ name, id: callId, args, type: 'tool_call' }),
          ) + textTokens(result);
        if (cost > budget) continue;
        budget -= cost;
        callIds.push(callId);
      }
    }
    if (budget < 0) break;
    remaining = budget;
    sources.push(...proof.sources);
    if (proof.protectedRef) refs.push(proof.protectedRef);
    // The summary receives only live linked filenames and public tool labels,
    // never image bytes, hidden reasoning or detached historical file IDs.
    const parts = [
      ...cloudMessageParts({
        id: parent.id,
        content: '',
        attachmentNames: parent.messageFiles?.map(
          ({ cloudFile }) => cloudFile.name,
        ),
      }),
      ...cloudMessageParts({
        id,
        content,
        activities: snapshot,
        generatedFiles: messageFiles?.map(({ cloudFile }) => cloudFile),
      }),
    ].flatMap<MessagePart>((part) => {
      if (part.type === 'file' || part.type === 'visualization') return [part];
      if (part.type !== 'tool') return [];
      const data = part.activity?.data;
      if (data?.kind === 'tool') {
        const { executionImageIds: _images, ...label } = data;
        return [{ ...part, activity: { ...part.activity!, data: label } }];
      }
      if (data?.kind === 'terminal') {
        const { output: _output, ...label } = data;
        return [{ ...part, activity: { ...part.activity!, data: label } }];
      }
      return [part];
    });
    context.unshift({
      assistantId: id,
      question: parent.content,
      answer: content,
      callIds,
      ...(parts.length && { parts }),
    });
  }
  if (options) await options.history.inherit(sources, options.signal, refs);
  return context;
}

export async function loadHistory(
  db: Prisma.TransactionClient,
  userId: number,
  answer: Attempt,
  question: Question,
  previousAssistantId: string | null,
  options?: RestoreOptions,
): Promise<ContextMessage[]> {
  const turns = await restoreHistory(
    db,
    userId,
    answer,
    question,
    previousAssistantId,
    options,
  );
  return turns.flatMap<ContextMessage>((turn) => [
    { role: 'user', content: turn.question },
    { role: 'assistant', content: turn.answer },
  ]);
}

// The model deadline is shorter than this lease, even for a silent stream.
// Use the database clock for the expiry check and every extension.
export function recoverStale(
  tx: Prisma.TransactionClient,
  conversationId: string,
) {
  return tx.$executeRaw`
    UPDATE messages SET status = 'failed', updated_at = statement_timestamp(),
      revision = revision + 1, parts = ${settleInterruptedParts('failed')},
      activities = (
        SELECT jsonb_agg(
          CASE WHEN entry #>> '{part,data,status}' IN ('pending','running')
            THEN jsonb_set(entry, '{part,data,status}', '"failed"'::jsonb)
            ELSE entry END ORDER BY ordinal
        ) FROM jsonb_array_elements(activities) WITH ORDINALITY AS parts(entry, ordinal)
      )
    WHERE conversation_id = ${conversationId}::uuid AND status = 'generating'
      AND updated_at <= statement_timestamp() - INTERVAL '10 minutes'
      AND NOT EXISTS (
        SELECT 1 FROM cloud_turn_jobs j
        WHERE j.assistant_id = messages.id AND j.deadline_at > statement_timestamp()
      )
  `;
}

export type GenerationWriterOptions = {
  runOwner?: string;
  initial?: {
    content: string;
    activities: ChatActivityEntry[];
    revision?: number;
  };
  publish?: (
    outputs: readonly CloudAttachment[],
    commit: (tx: Prisma.TransactionClient) => Promise<boolean>,
  ) => Promise<boolean>;
};

export function generationWriter(
  db: Prisma.TransactionClient,
  userId: number,
  messageId: string,
  beforeDispatch?: (activityId: string, status: string) => string | undefined,
  history?: Pick<ReturnType<typeof toolHistory>, 'protected' | 'seal'>,
  options?: GenerationWriterOptions,
) {
  let nextCheckpoint = 0;
  let revision = options?.initial?.revision ?? 0;
  // A resumed turn starts from the row it must replace: a persisted null
  // snapshot only matches an empty activity list, never a non-empty one.
  const initialContent = options?.initial?.content ?? '';
  let persisted = {
    content: initialContent,
    activities: null as string | null,
  };
  let last = { content: initialContent, entries: [] as ChatActivityEntry[] };
  if (options?.initial) {
    const initial = structuredClone(options.initial);
    const entries = parseActivities(
      messageId,
      Array.isArray(initial.activities) && !initial.activities.length
        ? undefined
        : initial.activities,
      initial.content,
      'generating',
    );
    if (!entries) throw new Error('Invalid generation snapshot');
    persisted.activities = entries.length ? JSON.stringify(entries) : null;
    last.entries = entries;
  }
  let closed = false;
  let tail = Promise.resolve();
  const runOwner = options?.runOwner;
  const publish = options?.publish;

  // Serialize even callers that don't await a checkpoint. Copy on admission,
  // not after waiting, so a mutable live event cannot change an earlier write.
  async function enqueue(
    status: MessageStatus,
    content: string,
    activities?: readonly ChatActivityEntry[],
    outputs?: readonly CloudAttachment[],
  ) {
    if (status !== 'completed' && outputs?.length)
      throw new Error('Invalid generation outputs');
    const entries = parseActivities(
      messageId,
      Array.isArray(activities) && !activities.length ? undefined : activities,
      content,
      status,
    );
    if (!entries) return false;
    const published = outputs?.length ? structuredClone(outputs) : null;
    if (published && !publish) throw new Error('Invalid generation outputs');
    const write = tail.then(async () => {
      if (closed) return false;
      // A failed post-checkpoint permission refresh can retract unsent text.
      const rollback =
        status === 'failed' &&
        content.startsWith(initialContent) &&
        last.content.startsWith(content);
      if (
        (!content.startsWith(last.content) && !rollback) ||
        !extendsSnapshot(last.entries, entries, last.content.length)
      )
        return false;

      const value = entries.length ? JSON.stringify(entries) : null;
      const now = performance.now();
      if (
        status === 'generating' &&
        value === persisted.activities &&
        now < nextCheckpoint
      ) {
        last = { content, entries };
        return true;
      }

      const pending = interruptedActivity(last.entries, entries, status);
      const marker =
        status === 'completed' && history?.protected()
          ? await history.seal(content, entries)
          : null;
      const matchProof = marker
        ? Prisma.sql`AND m.mcp_history_hash=${marker}`
        : Prisma.empty;
      const seal =
        pending && !history?.protected() && beforeDispatch?.(pending, status);
      // Save this boundary in the same CAS as the terminal snapshot. Prior
      // history stays private, with its original marker and no invented call.
      const interruption = seal
        ? Prisma.sql`, tool_history=jsonb_build_object(
          'interruptedMcp', ${seal}::text, 'previous', m.tool_history,
          'selectionCount', (SELECT count(*) FROM mcp_selections s WHERE s.message_id=m.id))`
        : Prisma.empty;
      const baseFence = runOwner
        ? Prisma.sql`${matchProof} ${generationFence(
            runOwner,
            status === 'stopped' || status === 'failed',
          )}`
        : matchProof;
      // Files must not be derived from protected tool/MCP history.
      const fence = published
        ? Prisma.sql`${baseFence} AND m.tool_history IS NULL AND m.mcp_history_hash IS NULL`
        : baseFence;
      const snapshot = cloudMessageParts({
        id: messageId,
        content,
        activities: entries,
      });
      // CAS on the revision and both legacy fields fences stale writers. Tool
      // provenance may be advancing separately and must never be overwritten.
      const commit = async (tx: Prisma.TransactionClient) =>
        (await tx.$executeRaw`
          UPDATE messages m
          SET content = ${content}, status = ${status}::"MessageStatus",
              activities = ${value}::jsonb, updated_at = statement_timestamp() ${interruption},
              parts = ${JSON.stringify(snapshot)}::jsonb, parts_version = 1,
              revision = m.revision + 1
          FROM conversations c
          WHERE m.id = ${messageId}::uuid AND m.role = 'assistant' AND m.status = 'generating'
            AND c.id = m.conversation_id AND c.user_id = ${userId} AND c.deleted_at IS NULL
            AND m.revision = ${revision}::int
            AND m.content = ${persisted.content}
            AND m.activities IS NOT DISTINCT FROM ${persisted.activities}::jsonb ${fence}
        `) === 1;
      const count = published
        ? await publish!(published, commit)
        : await commit(db);
      // A conditional failure or terminal write closes the writer; a thrown
      // error leaves it open so a failed write can follow the rollback.
      closed = !count || status !== 'generating';
      if (!count) return false;
      revision++;
      nextCheckpoint = now + CHECKPOINT_INTERVAL_MS;
      persisted = { content, activities: value };
      last = { content, entries };
      return true;
    });
    // A failed DB operation must still reach its caller. Allow a conditional
    // failure finalizer to run even if the previous promise rejected.
    tail = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  return {
    checkpoint(content: string, activities?: readonly ChatActivityEntry[]) {
      return enqueue('generating', content, activities);
    },
    finish(
      status: TerminalStatus,
      content: string,
      activities?: readonly ChatActivityEntry[],
      outputs?: readonly CloudAttachment[],
    ) {
      return enqueue(status, content, activities, outputs);
    },
  };
}

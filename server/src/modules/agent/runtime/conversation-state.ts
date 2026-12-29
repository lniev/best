import { isDeepStrictEqual } from 'node:util';
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  RemoveMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { AttemptSaver } from '../checkpoint/checkpoint.service.js';
import type { MessagePart } from '@best/contracts';
import {
  ModelError,
  type ModelMessage,
  type ModelReference,
} from '../model/model.service.js';
import {
  MAX_HISTORY_CANDIDATES,
  historyTokenBudget,
  textTokens,
} from '../model/context-window.js';
import { isReadAlias } from '../tool/read-gateway.js';
import { READ_SKILL, READ_RESOURCE } from './skill-session.js';
import {
  type AgentIdentity,
  type ToolPolicy,
  ToolError,
} from './tool-policy.js';
import { waitForOperation } from './wait-for-operation.js';
import { WRITE_TODOS } from './framework-todos.js';

// The read gateway's page tool is scoped to its own turn and never replayed.
const READ_TOOL_PAGE = 'read_tool_page';
const PAIR_OVERHEAD = 8;

type HistoryCall = {
  name: string;
  callId: string;
  args: Record<string, unknown>;
  result: string;
};
type HistoryTurn = {
  assistantId: string;
  question: string;
  answer: string;
  calls: readonly HistoryCall[];
};
export type RecordedCall = HistoryCall & {
  activityId?: string;
  id: string;
  bindingKey: string;
  status: 'ok' | 'invalid' | 'denied' | 'unavailable' | 'timeout';
} & (
    | { skill: { id: string; version: number }; source?: never }
    | { source: import('../mcp/catalog/index.js').CatalogSource; skill?: never }
  );
export type RestoredTurn = Omit<HistoryTurn, 'calls'> & {
  callIds: string[];
  parts?: MessagePart[];
};
export type AgentHistory = {
  restore(
    turns: readonly HistoryTurn[] | undefined,
    signal: AbortSignal,
  ): Promise<RestoredTurn[]>;
  refresh(signal: AbortSignal): Promise<void>;
  recordCall(call: RecordedCall, signal: AbortSignal): Promise<void>;
};

export type ConversationInput = AgentIdentity & {
  history: AgentHistory;
  previousAssistantId: string | null;
  question: string;
  loadHistory: () => Promise<readonly ModelMessage[]>;
  reference?: ModelReference;
};

type Batch = { request: AIMessage; results: ToolMessage[] };
type Turn = {
  question: HumanMessage;
  batches: Batch[];
  answer: AIMessage;
  text: string;
};

export function questionId(assistantId: string) {
  return 'question:' + assistantId;
}

// A completed turn is a question, zero or more complete tool batches and
// one final answer. Text streamed before a call also belongs to the answer.
export function readGraphTurn(messages: BaseMessage[], index: number) {
  const question = messages[index++];
  if (!HumanMessage.isInstance(question)) return;
  const batches: Batch[] = [];
  let text = '';
  while (index < messages.length) {
    const request = messages[index++];
    if (
      !request ||
      !AIMessage.isInstance(request) ||
      request.invalid_tool_calls?.length
    )
      return;
    text += request.text;
    const calls = request.tool_calls ?? [];
    if (!calls.length) {
      if (
        !request.text.trim() &&
        request.response_metadata.artifactOnly !== true
      )
        return;
      return { question, batches, answer: request, text, index };
    }
    const results: ToolMessage[] = [];
    for (const call of calls) {
      const result = messages[index++];
      if (
        !call.id ||
        !result ||
        !ToolMessage.isInstance(result) ||
        result.tool_call_id !== call.id ||
        result.name !== call.name ||
        result.status === 'error' ||
        typeof result.content !== 'string'
      )
        return;
      results.push(result);
    }
    batches.push({ request, results });
  }
  // Only restart recovery accepts a turn that ended between batches.
  return { question, batches, answer: undefined, text, index };
}

function completedTurns(messages: BaseMessage[]) {
  const turns: Turn[] = [];
  let index = 0;
  while (index < messages.length) {
    const turn = readGraphTurn(messages, index);
    if (!turn?.answer) return;
    const { question, batches, answer, text } = turn;
    turns.push({ question, batches, answer, text });
    index = turn.index;
  }
  return turns;
}

export type Graph = {
  getState(config: {
    configurable: { thread_id: string; checkpoint_id: string };
  }): Promise<{
    next: readonly string[];
    tasks: readonly unknown[];
    values: { messages?: BaseMessage[]; todos?: unknown };
  }>;
};

// MessagesValue is a DeltaChannel. Reading channel_values alone misses
// unsnapshotted writes. Reconstruct only the addressed branch, without
// invoking any unfinished node or applying pending writes.
export async function readAttempt(
  graph: Graph,
  saver: AttemptSaver,
  assistantId: string,
) {
  const saved = await saver.latest(assistantId);
  if (
    !saved ||
    saved.metadata?.source !== 'loop' ||
    saved.pendingWrites?.length
  )
    return;
  const configurable = {
    thread_id: saver.threadId,
    checkpoint_id: saved.checkpoint.id,
  };
  const { values, next, tasks } = await graph.getState({ configurable });
  const messages = values.messages;
  if (
    next.length ||
    tasks.length ||
    !Array.isArray(messages) ||
    new Set(messages.map((message) => message?.id)).size !== messages.length ||
    messages.some(
      (m) =>
        typeof m?.id !== 'string' || !m.id || typeof m.content !== 'string',
    )
  )
    return;
  const turns = completedTurns(messages);
  const last = turns?.at(-1);
  if (
    !turns ||
    !last ||
    last.question.id !== questionId(assistantId) ||
    last.answer.response_metadata.finish_reason !== 'stop'
  )
    return;
  return { configurable, turns, last, todos: values.todos };
}

function assistantOf(turn: Turn) {
  const id = turn.question.id!;
  return id.startsWith('question:') ? id.slice('question:'.length) : '';
}

function toHistoryTurn(turn: Turn): HistoryTurn {
  const calls: HistoryTurn['calls'][number][] = [];
  for (const { request, results } of turn.batches) {
    request.tool_calls!.forEach((call, index) => {
      if (isReadAlias(call.name))
        calls.push({
          name: call.name,
          callId: call.id!,
          args: call.args,
          result: results[index].content as string,
        });
    });
  }
  return {
    assistantId: assistantOf(turn),
    question: turn.question.text,
    answer: turn.text,
    calls,
  };
}

// A user-visible list may outlive a temporary file/skill result. Restore it
// separately from the positional summary, but only if ALL source turns were
// authorized and every native write and its final graph value agree.
function previousTodos(turns: Turn[], value: unknown, policy: ToolPolicy) {
  const todos = policy.validatedTodos(value);
  if (!todos) return;
  let latest: unknown;
  for (const turn of turns) {
    for (const { request, results } of turn.batches) {
      let written = false;
      for (const [index, call] of request.tool_calls!.entries()) {
        if (call.name !== WRITE_TODOS) continue;
        if (written || !policy.validTodoCall(call, results[index].content))
          return;
        written = true;
        latest = call.args.todos;
      }
    }
  }
  return isDeepStrictEqual(latest, todos) ? todos : undefined;
}

// The history service has checked the SQL branch, budgets and authorization
// and durably inherited all selected sources. Only its exact pairs can stay.
function prune(
  turns: Turn[],
  restored: RestoredTurn[],
  remaining: number,
  policy: ToolPolicy,
  todosApproved: boolean,
) {
  const allowed = new Map(restored.map((turn) => [turn.assistantId, turn]));
  const changes: BaseMessage[] = [];
  let safe = true;
  const remove = (message: BaseMessage) => {
    safe = false;
    changes.push(new RemoveMessage({ id: message.id! }));
  };
  for (const turn of turns.toReversed()) {
    const selected = allowed.get(assistantOf(turn));
    if (!selected) {
      remove(turn.question);
      remove(turn.answer);
    } else {
      if (
        selected.question !== turn.question.text ||
        selected.answer !== turn.text
      )
        throw new ToolError('tool-denied');
      if (turn.text !== turn.answer.text) {
        safe = false;
        changes.push(new AIMessage({ id: turn.answer.id, content: turn.text }));
      }
    }
    for (const { request, results } of turn.batches.toReversed()) {
      const calls = request.tool_calls!.flatMap((call, index) => {
        const result = results[index];
        const approved =
          selected &&
          call.name !== READ_SKILL &&
          call.name !== READ_RESOURCE &&
          call.name !== READ_TOOL_PAGE &&
          (call.name === WRITE_TODOS
            ? todosApproved
            : isReadAlias(call.name)
              ? selected.callIds.includes(call.id!)
              : policy.canReuse(call));
        const clean = {
          name: call.name,
          id: call.id!,
          args: call.args,
          type: 'tool_call' as const,
        };
        const cost =
          textTokens(JSON.stringify(clean)) + textTokens(result.text);
        if (!approved || cost > remaining) {
          remove(result);
          return [];
        }
        remaining -= cost;
        return [clean];
      });
      if (!calls.length) remove(request);
      else
        changes.push(
          new AIMessage({ id: request.id, content: '', tool_calls: calls }),
        );
    }
  }
  return { changes, safe };
}

export async function prepareInput(
  graph: Graph,
  saver: AttemptSaver,
  input: ConversationInput,
  policy: ToolPolicy,
  signal: AbortSignal,
  authorized?: Map<string, RestoredTurn>,
) {
  const { previousAssistantId, question, assistantId } = input;
  const budget = historyTokenBudget(input.reference);
  const questionCost = textTokens(question);
  if (questionCost > budget) throw new ToolError('context-limit');
  if (!question.trim() || previousAssistantId === assistantId)
    throw new ModelError('upstream');
  const saved = previousAssistantId
    ? await readAttempt(graph, saver, previousAssistantId)
    : undefined;
  // Pre-upgrade bootstrap questions had random IDs. Never continue such a
  // branch or replay any of its nodes. Restart from the authorized SQL text.
  const parent = saved?.turns.every((turn) => assistantOf(turn))
    ? saved
    : undefined;
  let messages: BaseMessage[] = [];
  let frameworkHistorySafe = false;
  let todos;
  if (previousAssistantId) {
    const candidates = parent?.turns.map(toHistoryTurn);
    let restored: RestoredTurn[];
    try {
      restored = await waitForOperation(signal, () =>
        input.history.restore(candidates, signal),
      );
    } catch {
      throw new ToolError('tool-denied');
    }
    const seen = new Set<string>();
    let remaining = budget - questionCost;
    for (const turn of restored) {
      if (
        !turn.assistantId ||
        seen.has(turn.assistantId) ||
        turn.assistantId === assistantId ||
        !turn.question.trim() ||
        (!turn.answer.trim() &&
          !turn.parts?.some(
            (part) =>
              part.type === 'visualization' ||
              ((part.type === 'file' || part.type === 'image') &&
                part.generated &&
                part.artifactId),
          )) ||
        restored.length > MAX_HISTORY_CANDIDATES
      )
        throw new ToolError('tool-denied');
      seen.add(turn.assistantId);
      remaining -=
        textTokens(turn.question) + textTokens(turn.answer) + PAIR_OVERHEAD;
      if (remaining < 0) throw new ToolError('tool-denied');
      authorized?.set(questionId(turn.assistantId), turn);
    }
    if (parent) {
      const complete =
        parent.turns.length === restored.length &&
        parent.turns.every(
          (turn, index) => assistantOf(turn) === restored[index].assistantId,
        );
      if (complete && parent.todos !== undefined)
        todos = previousTodos(parent.turns, parent.todos, policy);
      const pruned = prune(
        parent.turns,
        restored,
        remaining,
        policy,
        todos !== undefined,
      );
      messages = pruned.changes;
      frameworkHistorySafe = complete && pruned.safe;
    } else {
      messages = restored.flatMap((turn) => [
        new HumanMessage({
          id: questionId(turn.assistantId),
          content: turn.question,
        }),
        new AIMessage({
          content: turn.answer,
          ...(!turn.answer.trim() && {
            response_metadata: { artifactOnly: true },
          }),
        }),
      ]);
    }
  }
  messages.push(
    new HumanMessage({ id: questionId(assistantId), content: question }),
  );
  return {
    messages,
    todos,
    frameworkHistorySafe,
    configurable: parent?.configurable ?? { thread_id: saver.threadId },
  };
}

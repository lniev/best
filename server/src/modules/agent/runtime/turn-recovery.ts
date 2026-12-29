import { isDeepStrictEqual } from 'node:util';
import {
  AIMessage,
  type BaseMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { AttemptSaver } from '../checkpoint/checkpoint.service.js';
import type { ModelStepEvent } from '../model/model.service.js';
import { isReadAlias } from '../tool/read-gateway.js';
import {
  questionId,
  readGraphTurn,
  type Graph,
  type ConversationInput,
} from './conversation-state.js';
import { READ_SKILL, READ_RESOURCE } from './skill-session.js';
import {
  isFileTool,
  REDACTED_TOOL_RESULT,
  type ToolPolicy,
  ToolError,
} from './tool-policy.js';
import { waitForOperation } from './wait-for-operation.js';
import type { TurnFiles } from '../files/turn-files.js';
import { WRITE_TODOS } from './framework-todos.js';

// The read gateway's page tool is scoped to its own turn and never replayed.
const READ_TOOL_PAGE = 'read_tool_page';
const EXPIRED_PAGE = JSON.stringify({
  ok: false,
  reason: 'unavailable',
  hint: 'The page cache expired on restart. Use only the verified excerpts, explain the missing data and do not repeat the original request.',
});
const LOADED = JSON.stringify({ loaded: true });

export type RecoveryCall = {
  name: string;
  callId: string;
  args: Record<string, unknown>;
  result: string;
};

export type TurnRecovery = {
  resume?: {
    content: string;
    skillActivated?: boolean;
    calls: number;
    budget?: { tokens: number; bytes: number };
    verifyResumeCalls(
      this: void,
      calls: readonly RecoveryCall[],
      signal: AbortSignal,
    ): Promise<void>;
  };
  beforeTools(this: void): Promise<void>;
  beforeModel(
    this: void,
    calls: number,
    budget: { tokens: number; bytes: number },
  ): Promise<void>;
};

function deny(): never {
  throw new ToolError('tool-denied');
}

function savedMessages(messages: unknown): messages is BaseMessage[] {
  if (!Array.isArray(messages)) return false;
  const ids = new Set<unknown>();
  for (const message of messages) {
    if (
      typeof message?.id !== 'string' ||
      !message.id ||
      ids.has(message.id) ||
      typeof message.content !== 'string'
    )
      return false;
    ids.add(message.id);
  }
  return true;
}

export async function recoverTurn(
  graph: Graph,
  saver: AttemptSaver,
  input: ConversationInput,
  resume: NonNullable<TurnRecovery['resume']>,
  policy: ToolPolicy,
  signal: AbortSignal,
  files?: TurnFiles,
) {
  const saved = await saver.latest(input.assistantId);
  const metadata = saved?.metadata;
  if (
    saved &&
    (!metadata ||
      !('bestAssistantId' in metadata) ||
      metadata.bestAssistantId !== input.assistantId ||
      !('bestPreviousAssistantId' in metadata) ||
      metadata.bestPreviousAssistantId !== input.previousAssistantId)
  )
    deny();

  // Admission can be durable before the graph creates its first model node.
  // Start a fresh branch only if SQL also attests to zero work.
  if (!saved || metadata?.source === 'input') {
    if (resume.calls || resume.content || resume.skillActivated) deny();
    await resume.verifyResumeCalls([], signal);
    policy.budget.restore(0, resume.budget ?? { bytes: 0, tokens: 0 });
    return {
      messages: [],
      text: '',
      complete: false,
      steps: 0,
      paths: [],
      todos: undefined,
    };
  }
  if (metadata?.source !== 'loop') deny();
  signal.throwIfAborted();
  const configurable = {
    thread_id: saver.threadId,
    checkpoint_id: saved.checkpoint.id,
  };
  // Inspect the addressed checkpoint. Never invoke the abandoned graph's
  // pending nodes or replay a batch whose outcome is uncertain.
  const { values, next, tasks } = await graph.getState({ configurable });
  if (!savedMessages(values.messages)) deny();
  const id = questionId(input.assistantId);
  const index = values.messages.findIndex((message) => message.id === id);
  if (index < 0) deny();
  const turn = readGraphTurn(values.messages, index);
  if (
    !turn ||
    turn.index !== values.messages.length ||
    turn.question.content !== input.question
  )
    deny();
  const complete = !!turn.answer;
  if (complete) {
    if (
      next.length ||
      tasks.length ||
      saved.pendingWrites?.length ||
      turn.answer?.response_metadata.finish_reason !== 'stop' ||
      !turn.text.startsWith(resume.content)
    )
      deny();
  } else if (
    next.length !== 1 ||
    next[0] !== 'model_request' ||
    (!turn.text.startsWith(resume.content) &&
      !resume.content.startsWith(turn.text))
  )
    deny();

  const calls: RecoveryCall[] = [];
  const messages: BaseMessage[] = [];
  const paths: string[] = [];
  let bytes = 0;
  for (const { request, results } of turn.batches) {
    // Only copy public fields. Never carry provider metadata or reasoning
    // between runs, and never execute a result to reconstruct its text.
    if (request.response_metadata.finish_reason !== 'tool_calls') deny();
    const batchStart = calls.length;
    const restored = request.tool_calls!.map((call, i) => {
      const result = results[i].content as string;
      const { id, name, args } = call;
      if (
        !id ||
        !name ||
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        !result.trim()
      )
        deny();
      if (name === READ_TOOL_PAGE) {
        // Only the original tool call carries an independently verifiable
        // proof. Don't load a page body or trust any extra arguments.
        const source = calls
          .slice(0, batchStart)
          .find((c) => c.callId === args.callId);
        if (
          !source ||
          source.name === READ_TOOL_PAGE ||
          Object.keys(args).length !== 2 ||
          !Number.isSafeInteger(args.offset) ||
          Number(args.offset) < 0
        )
          deny();
      } else if (name === READ_RESOURCE || name === READ_SKILL) {
        if (!resume.skillActivated || result !== LOADED) deny();
        if (name === READ_RESOURCE) {
          if (typeof args.path !== 'string') deny();
          paths.push(args.path);
        }
      } else if (name === WRITE_TODOS) {
        if (
          !policy.validTodoCall(call, result) ||
          calls.slice(batchStart).some((prior) => prior.name === WRITE_TODOS)
        )
          deny();
      } else if (isFileTool(name)) {
        if (
          !files ||
          result !== REDACTED_TOOL_RESULT ||
          !policy.validateFileCall(call)
        )
          deny();
      } else if (!isReadAlias(name) && !policy.canReuse(call)) deny();
      calls.push({
        name,
        callId: id,
        args,
        result: name === READ_TOOL_PAGE ? EXPIRED_PAGE : result,
      });
      bytes +=
        Buffer.byteLength(JSON.stringify(args)) + Buffer.byteLength(result);
      return { name, id, args, type: 'tool_call' as const };
    });
    messages.push(
      new AIMessage({
        id: request.id,
        content: request.text,
        response_metadata: { finish_reason: 'tool_calls' },
        tool_calls: restored,
      }),
    );
    for (const [i, result] of results.entries()) {
      messages.push(
        new ToolMessage({
          id: result.id,
          content: calls[batchStart + i].result,
          name: result.name,
          tool_call_id: result.tool_call_id,
        }),
      );
    }
  }
  if (
    calls.length !== resume.calls ||
    (resume.budget && resume.budget.bytes < bytes)
  )
    deny();
  signal.throwIfAborted();
  await resume.verifyResumeCalls(calls, signal).catch(deny);
  signal.throwIfAborted();
  policy.restoreCalls(calls.map((call) => call.callId));
  policy.budget.restore(calls.length, resume.budget ?? { bytes, tokens: 0 });
  for (const { request, results } of turn.batches) {
    policy.budget.beginModelStep();
    request.tool_calls!.forEach((call, i) =>
      policy.budget.recordResult(
        call.name,
        call.args,
        results[i].content as string,
      ),
    );
  }
  const fileCalls = calls.filter((call) => isFileTool(call.name));
  if (fileCalls.length) {
    if (!files) deny();
    await waitForOperation(signal, () => files.restore(fileCalls, signal));
    signal.throwIfAborted();
  }
  const latest = calls.findLast((call) => call.name === WRITE_TODOS);
  const todos = latest ? policy.validatedTodos(values.todos) : undefined;
  if (latest && (!todos || !isDeepStrictEqual(todos, latest.args.todos)))
    deny();
  return {
    messages,
    todos,
    text: turn.text,
    complete,
    steps: turn.batches.length,
    paths,
  };
}

// A resumed model may repeat the saved answer prefix in new deltas.
export async function* resumeDeltas(
  stream: AsyncIterable<ModelStepEvent>,
  prefix: string,
): AsyncGenerator<ModelStepEvent, void, void> {
  if (!prefix.length) {
    yield* stream;
    return;
  }
  let offset = 0;
  let done = false;
  for await (const event of stream) {
    if (done || event.type !== 'text-delta') {
      if (!done && offset)
        yield { type: 'text-delta', delta: prefix.slice(0, offset) };
      done = true;
      yield event;
      continue;
    }
    const delta = event.delta;
    const head = delta.slice(0, prefix.length - offset);
    if (head !== prefix.slice(offset, offset + head.length)) {
      done = true;
      if (offset) yield { type: 'text-delta', delta: prefix.slice(0, offset) };
      yield event;
      continue;
    }
    offset += head.length;
    if (offset === prefix.length) done = true;
    if (head.length < delta.length)
      yield { type: 'text-delta', delta: delta.slice(head.length) };
  }
  if (!done && offset)
    yield { type: 'text-delta', delta: prefix.slice(0, offset) };
}

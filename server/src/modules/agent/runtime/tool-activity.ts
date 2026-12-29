import { randomUUID } from 'node:crypto';
import {
  canUpdateChatActivity,
  chatActivityPartSchema,
  TODO_ACTIVITY,
  type ChatTodoList,
  type ChatActivityPart,
  type ChatActivity,
} from '@best/contracts';
import { waitForOperation } from './wait-for-operation.js';

export const SKILL_ACTIVITY = '读取技能';
export const RESOURCE_ACTIVITY = '读取技能参考资料';
export type RefreshActivity = (signal: AbortSignal) => Promise<void>;
export type ActivityEvent = {
  type: 'activity';
  part: ChatActivityPart;
  refresh: RefreshActivity;
  signal: AbortSignal;
};
type Details = (
  | { kind: 'tool'; name: string }
  | { kind: 'todo-list'; name: typeof TODO_ACTIVITY }
  | {
      kind: 'subagent';
      name: '子智能体';
      agent: 'analyst' | 'reviewer';
      task?: string;
    }
  | {
      kind: 'mcp';
      name: string;
      service: string;
      connection: 'remote' | 'local';
    }
) & { inputCount?: number };
type End =
  | {
      status: 'completed';
      resultBytes?: number;
      executionImageIds?: string[];
      todos?: ChatTodoList;
      result?: string;
    }
  | {
      status: 'failed';
      error: 'invalid' | 'unavailable' | 'timeout' | 'execution';
    }
  | { status: 'denied' | 'cancelled' };
export type ToolActivity = {
  readonly id: string;
  running(): Promise<void>;
  finish(end: End): Promise<void>;
};
export type StartActivity = (
  details: Details,
  refresh: RefreshActivity,
  initial?: 'pending' | 'running',
) => Promise<ToolActivity>;

type Writer = ((chunk: unknown) => void) | null | undefined;
type Pending = { event: ActivityEvent; acknowledge: () => void };

// Custom chunks share the graph's message order. Only a one-use ticket is
// written to the graph. Never accept public data or callbacks from a chunk.
export function createActivitySource() {
  const pending = new Map<string, Pending>();
  function bind(writer: Writer, signal: AbortSignal): StartActivity {
    return async (details, refresh, initial = 'running') => {
      if (
        !writer ||
        (details.kind !== 'tool' &&
          details.kind !== 'mcp' &&
          details.kind !== 'todo-list' &&
          details.kind !== 'subagent') ||
        (details.kind === 'todo-list') !== (details.name === TODO_ACTIVITY) ||
        (details.kind === 'subagent' && details.name !== '子智能体')
      )
        throw new Error('Activity stream unavailable');
      const send = writer;
      const id = randomUUID();
      const started = performance.now();
      const fields = { ...details };
      let previous: ChatActivity | undefined;
      async function publish(update: End | { status: 'running' | 'pending' }) {
        signal.throwIfAborted();
        const part = chatActivityPartSchema.safeParse({
          type: 'data-activity',
          id,
          data: {
            ...fields,
            ...update,
            ...(update.status !== 'running' &&
              update.status !== 'pending' && {
                durationMs: Math.round(performance.now() - started),
              }),
          },
        }).data;
        if (
          !part ||
          part.data.kind !== fields.kind ||
          !canUpdateChatActivity(previous, part.data)
        )
          throw new Error('Invalid tool activity');
        previous = part.data;
        const ticket = randomUUID();
        try {
          await waitForOperation(
            signal,
            () =>
              new Promise<void>((acknowledge) => {
                pending.set(ticket, {
                  event: { type: 'activity', part, refresh, signal },
                  acknowledge,
                });
                send({ type: 'activity', ticket });
              }),
          );
        } finally {
          pending.delete(ticket);
        }
      }
      await publish({ status: initial });
      return Object.freeze({
        id,
        running: () => publish({ status: 'running' }),
        finish: (end: End) => publish(end),
      });
    };
  }
  return {
    bind,
    take(data: unknown) {
      if (
        !data ||
        typeof data !== 'object' ||
        !('type' in data) ||
        data.type !== 'activity' ||
        !('ticket' in data) ||
        typeof data.ticket !== 'string'
      )
        return;
      const entry = pending.get(data.ticket);
      pending.delete(data.ticket);
      return entry;
    },
  };
}

export type ActivitySource = ReturnType<typeof createActivitySource>;

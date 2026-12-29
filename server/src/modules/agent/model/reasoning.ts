import type { CloudReasoningEffort } from '@best/contracts';

const supported = new Set(['deepseek-flash', 'deepseek-v4-pro']);

export function supportedEfforts(model: {
  providerId: string;
  modelKey: string;
}): CloudReasoningEffort[] | undefined {
  if (model.providerId === 'deepseek' && supported.has(model.modelKey)) {
    return ['none', 'low', 'high', 'max'];
  }
  return undefined;
}

// Hard ceiling of 4 MiB for all raw reasoning accumulated across one turn.
const MAX_TURN_REASONING_BYTES = 4 * 1024 * 1024;

type Message = Record<string, unknown>;

function toolCallIds(calls: unknown): string[] | undefined {
  if (!Array.isArray(calls) || !calls.length) return undefined;
  const ids = calls.map((call) =>
    call && typeof call === 'object'
      ? (call as { id?: unknown }).id
      : undefined,
  );
  return ids.every((id): id is string => typeof id === 'string')
    ? ids
    : undefined;
}

/**
 * Per-turn bridge for raw DeepSeek `reasoning_content` that must travel back
 * to the upstream in the matching assistant.tool_calls record. The value stays
 * in memory only and is never exposed to the graph, UI or checkpoints.
 */
export class TurnReasoning {
  #buffer = '';
  #bytes = 0;
  readonly #byToolCalls = new Map<string, string>();

  collect(value: string): void {
    if (!value.length) return;
    const next = this.#bytes + Buffer.byteLength(value, 'utf8');
    if (next > MAX_TURN_REASONING_BYTES) {
      throw new Error('Reasoning budget exhausted');
    }
    this.#bytes = next;
    this.#buffer += value;
  }

  /** Remember the raw reasoning keyed by this step's complete ordered IDs. */
  commit(toolCallIds: readonly string[]): void {
    const reasoning = this.#buffer;
    this.#buffer = '';
    if (!reasoning || !toolCallIds.length) return;
    const key = JSON.stringify(toolCallIds);
    this.#byToolCalls.set(key, reasoning);
  }

  /**
   * Return a wire-request body whose assistant messages carry the matching
   * reasoning_content. Original message objects are never mutated; unmatched
   * assistant messages get reasoning_content: ''. When a complete ordered ID
   * list repeats in history, only its latest occurrence is filled.
   */
  transformMessages(body: Record<string, unknown>): Record<string, unknown> {
    const { tools, messages } = body;
    if (!Array.isArray(tools) || !tools.length || !Array.isArray(messages)) {
      return body;
    }
    const latest = new Map<string, number>();
    const keys = messages.map((message, messageIndex) => {
      if (!message || typeof message !== 'object') return undefined;
      const m = message as Message;
      if (m.role !== 'assistant') return undefined;
      const ids = toolCallIds(m.tool_calls);
      if (!ids) return undefined;
      const key = JSON.stringify(ids);
      latest.set(key, messageIndex);
      return key;
    });
    return {
      ...body,
      messages: messages.map((message, index) => {
        const key = keys[index];
        if (key === undefined) {
          return message?.role === 'assistant'
            ? { ...message, reasoning_content: '' }
            : message;
        }
        const matched =
          latest.get(key) === index ? this.#byToolCalls.get(key) : undefined;
        return { ...(message as Message), reasoning_content: matched ?? '' };
      }),
    };
  }
}

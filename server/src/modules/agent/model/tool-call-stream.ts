import { z } from 'zod';
import type { ModelStepEvent } from './model.service.js';
import { MAX_FILE_INPUT_BYTES } from '../runtime/turn-budget.js';

type ToolCall = Extract<ModelStepEvent, { type: 'tool-call' }>;

// The compatibility adapter can synthesize missing/repeated IDs and the SDK
// treats blank arguments as {}. Check the wire evidence before trusting either.
const toolDelta = z.object({
  index: z.int().nonnegative().nullish(),
  id: z.string().min(1).nullish(),
  type: z.literal('function').nullish(),
  function: z.object({
    name: z.string().nullish(),
    arguments: z.string().nullish(),
  }),
});
const choiceSchema = z.object({
  index: z.literal(0).optional(),
  finish_reason: z.enum(['stop', 'tool_calls']).nullish(),
  delta: z
    .object({
      function_call: z.never().nullish(),
      refusal: z.literal('').nullish(),
      tool_calls: z.array(toolDelta).nullish(),
    })
    .nullish(),
});
const chunk = z.object({ choices: z.array(choiceSchema).max(1) });

type PendingCall = { id: string; name?: string; hasInput: boolean };

const TOOL_STREAM_LIMIT = 64 * 1024;
const CHAT_FILE_TOOL = 'create_chat_file';

export class ToolCallStream {
  private readonly pending = new Map<number, PendingCall>();
  private readonly calls: ToolCall[] = [];
  private finished = false;
  // Bound raw input (including whitespace) independently of the run's
  // smaller budget for validated, serialized arguments and results.
  private remaining = TOOL_STREAM_LIMIT;
  // Extra raw argument budget for create_chat_file only; every tool call
  // stays bounded by the fixed 64 KiB total plus this shared 128 KiB.
  private fileBudget = MAX_FILE_INPUT_BYTES;

  get started() {
    return this.pending.size > 0;
  }

  read(value: unknown) {
    const [choice] = chunk.parse(value).choices;
    if (!choice) return; // optional usage information
    if (this.finished) throw new Error('Unexpected data after finish');
    this.finished = choice.finish_reason != null;
    for (const delta of choice.delta?.tool_calls ?? []) {
      const index = delta.index ?? 0;
      const { name, arguments: input } = delta.function;
      const previous = this.pending.get(index);
      const id = previous?.id ?? delta.id;
      if (
        (delta.index == null && this.pending.size > 1) ||
        !id?.trim() ||
        (delta.id != null && delta.id !== id) ||
        (previous?.name && name && previous.name !== name)
      ) {
        throw new Error('Inconsistent tool call');
      }
      const resolvedName = previous?.name || name || undefined;
      const payload = Buffer.byteLength(input ?? '');
      if (resolvedName === CHAT_FILE_TOOL) this.fileBudget -= payload;
      else this.remaining -= payload;
      this.remaining -=
        1 + Buffer.byteLength(delta.id ?? '') + Buffer.byteLength(name ?? '');
      if (this.fileBudget < 0 || this.remaining < 0) {
        throw new Error('Tool stream too large');
      }
      this.pending.set(index, {
        id,
        name: resolvedName,
        hasInput: !!previous?.hasInput || !!input?.trim(),
      });
    }
  }

  add({ toolCallId, toolName, input }: ToolCall) {
    const wire = this.pending.get(this.calls.length);
    if (
      !wire?.hasInput ||
      wire.id !== toolCallId ||
      wire.name !== toolName ||
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input)
    ) {
      throw new Error('Invalid tool call');
    }
    this.calls.push({ type: 'tool-call', toolCallId, toolName, input });
  }

  complete() {
    if (
      !this.finished ||
      !this.started ||
      this.pending.size !== this.calls.length
    ) {
      throw new Error('Incomplete tool calls');
    }
    return this.calls;
  }
}

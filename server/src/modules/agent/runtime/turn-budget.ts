import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { CLOUD_TOOL_LIMITS } from '@best/contracts';

export const MAX_TOOL_CALLS = CLOUD_TOOL_LIMITS.calls;
export const MAX_TOOL_BYTES = CLOUD_TOOL_LIMITS.bytes;
export const MAX_RESULT_BYTES = 16 * 1024;
export const MAX_INPUT_BYTES = 4096;
export const MAX_FILE_INPUT_BYTES = 128 * 1024;
export const GRAPH_RECURSION_LIMIT = (MAX_TOOL_CALLS + 2) * 8;

const MAX_MODEL_TOKENS = 512 * 1024;
const WORST_TOOL_BYTES = MAX_INPUT_BYTES + MAX_RESULT_BYTES;
const MAX_REPEATS = 3;

interface LastResult {
  name: string;
  args: Record<string, unknown>;
  resultHash: string;
}

export class TurnBudget {
  private toolCalls = 0;
  private toolBytes: number = MAX_TOOL_BYTES;
  private modelTokens = 0;
  private repeatCount = 0;
  private last: LastResult[] = [];
  private batch: LastResult[] = [];

  get usage(): { bytes: number; tokens: number } {
    return { bytes: MAX_TOOL_BYTES - this.toolBytes, tokens: this.modelTokens };
  }

  get calls(): number {
    return this.toolCalls;
  }

  restore(calls: number, usage: { bytes: number; tokens: number }): void {
    const { bytes, tokens } = usage;
    if (
      this.toolCalls !== 0 ||
      this.toolBytes !== MAX_TOOL_BYTES ||
      this.modelTokens !== 0
    ) {
      throw new Error('TurnBudget already consumed');
    }
    if (
      !Number.isSafeInteger(calls) ||
      !Number.isSafeInteger(bytes) ||
      !Number.isSafeInteger(tokens) ||
      calls < 0 ||
      calls > MAX_TOOL_CALLS ||
      bytes < 0 ||
      bytes > MAX_TOOL_BYTES ||
      tokens < 0
    ) {
      throw new Error('Invalid TurnBudget state');
    }
    this.toolCalls = calls;
    this.toolBytes = MAX_TOOL_BYTES - bytes;
    this.modelTokens = tokens;
  }

  recordModelUsage(total: number | undefined): void {
    if (total === undefined) return;
    this.modelTokens += total;
  }

  charge(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.toolBytes) {
      return false;
    }
    this.toolBytes -= bytes;
    return true;
  }

  reserveTool(): boolean {
    if (this.toolCalls >= MAX_TOOL_CALLS) return false;
    this.toolCalls += 1;
    return true;
  }

  recordResult(
    name: string,
    args: Record<string, unknown>,
    result: string,
  ): void {
    const resultHash = createHash('sha256').update(result).digest('hex');
    this.batch.push({ name, args, resultHash });
  }

  beginModelStep(): boolean {
    // The same batch can finish in a different order. Within a batch,
    // ToolPolicy has already rejected identical name/argument pairs.
    if (this.batch.length) {
      const repeated =
        this.last.length === this.batch.length &&
        this.batch.every((current) =>
          this.last.some((previous) => isDeepStrictEqual(current, previous)),
        );
      this.repeatCount = repeated ? this.repeatCount + 1 : 1;
      this.last = this.batch;
      this.batch = [];
    }
    return (
      this.toolCalls >= MAX_TOOL_CALLS ||
      this.toolBytes < WORST_TOOL_BYTES ||
      this.modelTokens >= MAX_MODEL_TOKENS ||
      this.repeatCount >= MAX_REPEATS
    );
  }
}

const MAX_PARALLEL = 4;

// An exclusive call waits for the previous group and blocks the following
// group. Promise rejection also prevents queued calls from starting.
export class ReadQueue {
  private barrier: Promise<unknown> = Promise.resolve();
  private group: Promise<unknown>[] = [];
  private readonly keys = new Set<string>();

  schedule<T>(key: string | undefined, work: () => Promise<T>): Promise<T> {
    if (
      this.group.length &&
      (!key || this.keys.has(key) || this.group.length >= MAX_PARALLEL)
    ) {
      this.barrier = Promise.all(this.group);
      this.group = [];
      this.keys.clear();
    }
    const result = this.barrier.then(work);
    if (key) {
      this.keys.add(key);
      this.group.push(result);
    } else {
      this.barrier = result;
    }
    return result;
  }
}

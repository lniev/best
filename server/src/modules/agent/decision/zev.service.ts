import { Injectable } from '@nestjs/common';
import { createZevClient, type MatchSummary } from './zev-client.js';

const SHORTLIST_SIZE = 10;
const BATCH_SIZE = 16;
const TOTAL_TIMEOUT_MS = 8_000;

@Injectable()
export class ZevService {
  readonly #client = createZevClient();

  // The caller supplies every eligible summary in a deterministic order.
  // Keep original references local. Only the chat model may select a skill.
  async shortlist<T extends MatchSummary>(
    summaries: readonly T[],
    content: string,
    signal: AbortSignal,
  ): Promise<T[]> {
    signal.throwIfAborted();
    if (summaries.length <= SHORTLIST_SIZE) return [...summaries];
    if (!this.#client) return [];

    const deadline = new AbortController();
    const combined = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), TOTAL_TIMEOUT_MS);
    try {
      const state = this.#client.state(content);
      if (!state) return [];
      const scores: number[] = [];
      // Serial batches share one deadline. Do not start another after failure.
      for (let i = 0; i < summaries.length; i += BATCH_SIZE) {
        combined.throwIfAborted();
        const batch = summaries.slice(i, i + BATCH_SIZE);
        scores.push(...(await this.#client.score(state, batch, i, combined)));
      }
      combined.throwIfAborted();
      return scores
        .map((score, index) => ({ score, index }))
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, SHORTLIST_SIZE)
        .map(({ index }) => summaries[index]);
    } catch {
      // Never return a partial ranking or propagate upstream error details.
      signal.throwIfAborted();
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}

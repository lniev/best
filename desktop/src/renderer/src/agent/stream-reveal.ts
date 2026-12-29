// Adapted from Orca src/shared/native-chat/transcript/row-content/native-chat-text-reveal.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.

/** One batch: `source.slice(from, to)` arrived at `at`, due at `deadline` (UTF-16 / ms). */
export type RevealArrival = {
  from: number;
  to: number;
  at: number;
  deadline: number;
};

export type Reveal = {
  source: string;
  /** How many UTF-16 units of `source` may be shown now. */
  shown: number;
  arrivals: RevealArrival[];
  lastAt?: number;
};

const FRAME_BATCH_MS = 24;
const MAX_MS = 72;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// IPC already batches deltas about once a frame. Do not pace fast arrivals a
// second time. Interpolate sparse bursts for at most one observed interval.
function spanMs(length: number, interval: number | undefined): number {
  if (length <= 2 || (interval !== undefined && interval <= FRAME_BATCH_MS)) return 0;
  if (interval === undefined && length <= 24) return 0;
  return Math.min(MAX_MS, interval ?? MAX_MS, 16 + 3 * length);
}

/** The reveal of a source shown completely at once. */
export function settled(source: string): Reveal {
  return { source, shown: source.length, arrivals: [] };
}

/** Append a batch (or finish the same text); returns `previous` when nothing changed. */
export function arrive(
  previous: Reveal,
  source: string,
  now: number,
  finished: boolean,
): Reveal {
  if (finished) return settled(source);
  if (source === previous.source) return previous;
  if (!source.startsWith(previous.source)) return settled(source);
  const from = previous.source.length;
  const interval = previous.lastAt === undefined ? undefined : now - previous.lastAt;
  const span = spanMs(source.length - from, interval);
  const deadline = Math.max(now + span, previous.arrivals.at(-1)?.deadline ?? now);
  const arrival = { from, to: source.length, at: now, deadline };
  // Several deltas can arrive before a busy frame. Merge due ranges without
  // postponing the earliest deadline or retaining a queue per token.
  const due = previous.arrivals[0]?.deadline ?? now;
  const arrivals = deadline === now
    ? [{ from: previous.shown, to: source.length, at: due, deadline: due }]
    : [...previous.arrivals, arrival];
  return {
    ...previous,
    source,
    arrivals,
    lastAt: now,
  };
}

/** Advance to `now` like Orca's advanceNativeChatText, keeping shown monotonic. */
export function advance(previous: Reveal, now: number): Reveal {
  const source = previous.source;
  if (previous.shown >= source.length && previous.arrivals.length === 0)
    return previous;
  let position = previous.arrivals[0]?.from ?? previous.shown;
  let due = previous.shown;
  for (const arrival of previous.arrivals) {
    const span = arrival.deadline - arrival.at;
    const fraction =
      span <= 0 ? 1 : Math.min(1, Math.max(0, (now - arrival.at) / span));
    position += (arrival.to - arrival.from) * fraction;
    if (fraction === 1) due = Math.max(due, arrival.to);
  }
  let shown = Math.min(
    source.length,
    Math.max(previous.shown, Math.floor(position), due),
  );
  if (shown > 0 && shown < source.length) {
    // Never cut inside a grapheme: extend to the end of the one containing shown - 1.
    const seg = segmenter.segment(source).containing(shown - 1);
    if (seg)
      shown = Math.max(
        shown,
        Math.min(source.length, seg.index + seg.segment.length),
      );
  }
  if (shown > 0 && shown === source.length) {
    // Hold a trailing lone high surrogate until its low half arrives.
    const last = source.charCodeAt(shown - 1);
    if (last >= 0xd800 && last <= 0xdbff) shown -= 1;
  }
  shown = Math.max(previous.shown, shown);
  const arrivals =
    shown >= source.length
      ? []
      : previous.arrivals.filter((a) => a.deadline > now && a.to > shown);
  return { ...previous, shown, arrivals };
}

/** The text to draw: exactly the shown prefix of the source. */
export function prefix(state: Reveal): string {
  return state.source.slice(0, state.shown);
}

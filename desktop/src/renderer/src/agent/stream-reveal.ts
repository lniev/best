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
  doneAt?: number;
};

const MAX_MS = 200;
const TINY_MS = 16;
const BACKLOG_CHARS = 500;
const BACKLOG_MS = 115;
const FINISH_MS = 96;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 1-2 chars take a frame; longer batches take 32 + 4 per char, capped at 200 ms. */
function spanMs(length: number): number {
  return length <= 2 ? TINY_MS : Math.min(MAX_MS, 32 + 4 * length);
}

/** Deadlines are fixed on arrival; finishing and large backlogs only pull them earlier. */
function capDeadlines(
  arrivals: RevealArrival[],
  capMs: number,
  now: number,
): RevealArrival[] {
  const cap = now + capMs;
  return arrivals.map((a) => (a.deadline > cap ? { ...a, deadline: cap } : a));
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
  if (source === previous.source) {
    if (finished && previous.arrivals.length === 0) return settled(source);
    if (!finished || previous.doneAt !== undefined) return previous;
    return {
      ...previous,
      arrivals: capDeadlines(previous.arrivals, FINISH_MS, now),
      doneAt: now,
    };
  }
  if (!source.startsWith(previous.source)) {
    return { ...settled(source), ...(finished ? { doneAt: now } : {}) };
  }
  const from = previous.source.length;
  let deadline = now + spanMs(source.length - from);
  deadline = Math.max(deadline, previous.arrivals.at(-1)?.deadline ?? now);
  if (finished) deadline = Math.min(deadline, now + FINISH_MS);
  let arrivals = [
    ...previous.arrivals,
    { from, to: source.length, at: now, deadline },
  ];
  if (source.length - previous.shown > BACKLOG_CHARS) {
    arrivals = capDeadlines(arrivals, BACKLOG_MS, now);
  }
  if (finished) arrivals = capDeadlines(arrivals, FINISH_MS, now);
  return {
    ...previous,
    source,
    arrivals,
    ...(finished ? { doneAt: now } : {}),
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
  const complete = previous.doneAt !== undefined;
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
  if (shown > 0 && shown === source.length && !complete) {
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

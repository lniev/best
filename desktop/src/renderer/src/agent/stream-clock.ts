// Adapted from Orca src/shared/native-chat/transcript/row-content/native-chat-reveal-scheduler.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.
//
// Paces streaming reveals on the display's frames, within one share of the thread.
// Importing this module in plain Node never touches `window` or `navigator`.

/** The reveal's frame clock; the reveal steps once a frame. */
export type NativeChatTextRevealFrames = {
  now: () => number;
  request: (step: () => void) => number;
  cancel: (frame: number) => void;
  /** How long the last step took to render, timed by the surface around that render alone. */
  stepCost: (ms: number) => void;
};

/** A key or click already waiting for the main thread, where the browser can tell (Chromium). */
export function documentInputPending(): boolean {
  if (typeof navigator === "undefined" || !("scheduling" in navigator)) {
    return false;
  }
  const { scheduling } = navigator;
  return (
    typeof scheduling === "object" &&
    scheduling !== null &&
    "isInputPending" in scheduling &&
    typeof scheduling.isInputPending === "function" &&
    scheduling.isInputPending() === true
  );
}

function clockNow(): number {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    return performance.now();
  }
  return Date.now();
}

function hasWindow(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.requestAnimationFrame === "function"
  );
}

/** Until the display's own frames are measured, assume 60 Hz. */
const FRAME_MS = 1000 / 60;
const MIN_FRAME_MS = 1000 / 240;
const MAX_FRAME_MS = 1000 / 30;
/** Recent frame gaps the display period is read from. */
const FRAME_GAP_SAMPLES = 15;

/** The display's frame period: the lower quartile of recent gaps, so steps and long frames don't
 *  raise it and a lone fast double-frame doesn't lower it. */
function displayFramePeriod(gaps: readonly number[]): number {
  if (gaps.length < 3) {
    return FRAME_MS;
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const quartile = sorted[Math.floor(sorted.length / 4)]!;
  return Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, quartile));
}

/** Recent steps whose render cost sets the spacing; their median, so one slow step doesn't. */
const STEP_COST_SAMPLES = 3;

function medianStepCost(costs: readonly number[]): number {
  const sorted = [...costs].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

// Allow an expensive frame or pending input to defer work, but keep up with
// the stream as soon as the browser can paint again.
const MAX_WAIT_MS = 32;
const HIDDEN_STEP_MS = 100;

type RevealRow = {
  stepCosts: number[];
  steppedAt: number;
  waiting?: { id: number; step: () => void; since: number };
};

/** Share a frame between cheap visible replies. Give older requests the
 *  first chance to render if the last frame ran out of budget. */
export function createNativeChatRevealScheduler(
  stepMs: number,
  busyShare = 1,
  inputPending: () => boolean = () => false,
): () => NativeChatTextRevealFrames {
  const waiting = new Set<RevealRow>();
  const gaps: number[] = [];
  let lastFrame: number | undefined;
  let period = FRAME_MS;
  let nextId = 0;
  let frame: number | undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;

  function clear() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    clearTimeout(fallback);
    frame = undefined;
    fallback = undefined;
  }

  function schedule() {
    if (!waiting.size || fallback !== undefined) return;
    if (hasWindow()) frame = window.requestAnimationFrame(tick);
    // Some embedded windows stop receiving frames before visibility changes.
    fallback = setTimeout(() => tick(clockNow()), HIDDEN_STEP_MS);
  }

  function tick(at: number) {
    clear();
    if (lastFrame !== undefined && at > lastFrame && at - lastFrame <= 2 * MAX_FRAME_MS) {
      gaps.push(at - lastFrame);
      if (gaps.length > FRAME_GAP_SAMPLES) gaps.shift();
      period = displayFramePeriod(gaps);
    }
    lastFrame = at;
    const pending = inputPending();
    let budget = period * busyShare;
    let painted = false;
    // A step may enqueue its next frame. Never execute that callback here.
    const limit = nextId;
    for (const row of [...waiting]) {
      const request = row.waiting;
      if (!request || request.id > limit) continue;
      const cost = medianStepCost(row.stepCosts);
      if (at - request.since < MAX_WAIT_MS) {
        const gap = Math.max(stepMs, Math.min(MAX_WAIT_MS, cost / busyShare));
        if (pending || at < row.steppedAt + gap || (painted && cost > budget)) continue;
      }
      waiting.delete(row);
      row.waiting = undefined;
      row.steppedAt = at;
      budget -= cost;
      painted = true;
      request.step();
    }
    schedule();
  }

  return () => {
    const row: RevealRow = { stepCosts: [], steppedAt: -Infinity };
    return {
      now: clockNow,
      stepCost: (ms) => {
        row.stepCosts.push(Math.max(0, ms));
        if (row.stepCosts.length > STEP_COST_SAMPLES) row.stepCosts.shift();
      },
      request: (step) => {
        const id = ++nextId;
        row.waiting = { id, step, since: clockNow() };
        waiting.add(row);
        schedule();
        return id;
      },
      cancel: (id) => {
        if (row.waiting?.id !== id) return;
        row.waiting = undefined;
        waiting.delete(row);
        if (!waiting.size) clear();
      },
    };
  };
}

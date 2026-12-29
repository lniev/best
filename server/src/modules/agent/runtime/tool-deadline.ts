import { CLOUD_TOOL_LIMITS, type McpApproval } from '@best/contracts';

export type Waiting = (phase: McpApproval['phase'], active: boolean) => void;

export const COMPUTER_USE_TIMEOUT_MS = 90_000;

// One clock covers execution, validation, activity checkpoints and proof writes.
// Only a trusted approval channel may suspend it, once for each phase.
export function toolDeadline(
  parent: AbortSignal,
  mcp: boolean,
  timeoutMs: number = CLOUD_TOOL_LIMITS.timeoutMs,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([parent, stop.signal]);
  let remaining: number = timeoutMs;
  const total = performance.now() + remaining + (mcp ? 60_000 : 0);
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout>;
  let phase: McpApproval['phase'] | undefined;
  let next: McpApproval['phase'] | undefined = 'invoke';
  function arm(ms: number) {
    clearTimeout(timer);
    const now = performance.now();
    deadline = Math.min(total, now + ms);
    timer = setTimeout(() => stop.abort(), Math.ceil(deadline - now));
  }
  function check() {
    if (performance.now() >= deadline) stop.abort();
    signal.throwIfAborted();
  }
  arm(remaining);
  const waiting: Waiting = (name, active) => {
    check();
    if (!mcp || (active ? !!phase || name !== next : phase !== name)) {
      stop.abort();
      signal.throwIfAborted();
    }
    if (active) {
      remaining = deadline - performance.now();
      phase = name;
      next = name === 'invoke' ? 'release' : undefined;
      arm(30_000);
    } else {
      phase = undefined;
      arm(remaining);
    }
  };
  return {
    signal,
    waiting,
    check() {
      if (phase) stop.abort();
      check();
    },
    close() {
      clearTimeout(timer);
      if (mcp) stop.abort();
    },
  };
}

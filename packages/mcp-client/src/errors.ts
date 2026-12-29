import type { McpFailure } from '@best/contracts';

export class McpClientError extends Error {
  constructor(readonly reason: McpFailure['reason']) {
    super(reason);
  }
}

export function fail(reason: McpFailure['reason'] = 'unavailable'): never {
  throw new McpClientError(reason);
}

// A broken adapter must not keep a user-visible operation pending. The
// adapter also receives the signal to stop the underlying I/O.
export async function bounded<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await Promise.race([aborted, operation()]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

const MAX_RETRY_AFTER_MS = 3_000;
const RETRYABLE_STATUS = new Set([429, 503]);
const RETRYABLE_CAUSES = new Set(['EAI_AGAIN', 'ECONNREFUSED']);

// Retry-After: integer seconds or http-date, never more than 3 seconds.
function retryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return seconds <= 3 ? seconds * 1_000 : undefined;
  }
  // Date.parse also accepts bare numbers; require the fixed HTTP-date shape.
  if (!/GMT$|^\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value))
    return undefined;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return undefined;
  const wait = time - Date.now();
  return wait <= MAX_RETRY_AFTER_MS ? Math.max(0, wait) : undefined;
}

// Only failures that happen before a connection is received can be replayed.
// Node's undici reports them as TypeError('fetch failed') with a plain system
// Error cause carrying the code; a dropped or uncertain connection carries a
// different cause code or shape, so it does not match.
function isPreConnectFailure(error: unknown): boolean {
  if (!(error instanceof TypeError) || error.message !== 'fetch failed')
    return false;
  const cause = (error as { cause?: unknown }).cause as
    | { name?: unknown; code?: unknown }
    | undefined;
  return (
    cause !== null &&
    cause !== undefined &&
    typeof cause === 'object' &&
    cause.name === 'Error' &&
    typeof cause.code === 'string' &&
    RETRYABLE_CAUSES.has(cause.code)
  );
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export async function sendModelRequest(
  send: typeof fetch,
  target: RequestInfo | URL,
  request: RequestInit,
  retryAllowed: boolean,
): Promise<Response> {
  if (!retryAllowed) return send(target, request);

  const reusable =
    request.method?.toUpperCase() === 'POST' && typeof request.body === 'string';
  if (!reusable) return send(target, request);

  const signal = request.signal ?? undefined;
  signal?.throwIfAborted();

  let response: Response;
  try {
    response = await send(target, request);
  } catch (error) {
    if (!isPreConnectFailure(error)) throw error;
    signal?.throwIfAborted();
    return send(target, request);
  }

  if (!RETRYABLE_STATUS.has(response.status)) return response;
  const delay = retryAfterMs(response.headers.get('retry-after'));
  if (delay === undefined) return response;

  signal?.throwIfAborted();
  try {
    await response.body?.cancel();
  } catch {
    // The discarded response body is not going to be read.
  }
  await wait(delay, signal);
  signal?.throwIfAborted();
  return send(target, request);
}

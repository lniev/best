import { ErrorCode, type LoginResponse } from '@best/contracts';
import { isInvalid, SessionError, unauthorizedCode } from './session-api.js';
import { pluginRequest } from './plugin-session.js';

const RENEW_BEFORE_MS = 60_000;

export type Session = LoginResponse & { expiresAt: number };
export type AuthFetch = (
  input: RequestInfo | URL,
  init?: RequestInit & { auth?: boolean; replay?: false },
) => Promise<Response>;

type SessionAccess = {
  sendPlugin: (request: Request, original?: AbortSignal) => Promise<Response>;
  current: () => { session: Session | null; signal: AbortSignal };
  renew: () => Promise<void>;
  invalidate: () => void;
};

function businessUrl(url: URL) {
  if (url.origin !== window.location.origin || !/^\/api(?:\/|$)/.test(url.pathname)) {
    return false;
  }
  // Reject ambiguous separators and encoded routing segments. The proxy
  // and application need to agree on the first component after /api.
  const route = url.pathname.slice(5).replace(/^\/+/, '').split('/')[0];
  return (
    !route.includes('%') && route.toLowerCase() !== 'auth' && !/%(?:2f|5c|25)/i.test(url.pathname)
  );
}

// Cancelling a caller must not cancel a rotation shared with other requests.
function waitForRenewal(renew: SessionAccess['renew'], signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    renew()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
}

export function sendBusinessRequest(
  source: Request,
  identity: LoginResponse | null,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const headers = new Headers(source.headers);
  if (identity) headers.set('Authorization', 'Bearer ' + identity.accessToken);
  return fetch(source, {
    headers,
    signal,
    cache: identity ? 'no-store' : source.cache,
    redirect: 'error',
    mode: 'same-origin',
  });
}

export function createBusinessFetch(access: SessionAccess): AuthFetch {
  return async (input, { auth, replay: allowReplay, ...init } = {}) => {
    const browser = typeof window !== 'undefined';
    const request = new Request(
      input instanceof Request ? input : new URL(input, browser ? window.location.href : undefined),
      init,
    );
    const url = new URL(request.url);
    if (pluginRequest(request, url, auth)) {
      // An init signal must not replace an existing request's cancellation.
      return access.sendPlugin(request, input instanceof Request ? input.signal : undefined);
    }
    if (!browser || auth === false || !businessUrl(url)) return fetch(request);
    // Only the login-bound host may send this operation, never the rotating adapter.
    if (/^\/api\/agent\/plugins\/[^/]+\/task-lease\/?$/i.test(url.pathname)) {
      throw new SessionError('此操作仅适用于受信任务宿主');
    }

    const { session: initial, signal: scope } = access.current();
    const signal = AbortSignal.any([scope, request.signal]);
    // Reading the marker before checking the signal also handles a delayed
    // storage event, e.g. when returning from the back-forward cache.
    function current() {
      const state = access.current();
      signal.throwIfAborted();
      return state.session;
    }

    async function send(source: Request, identity: LoginResponse | null) {
      const response = await sendBusinessRequest(source, identity, signal);
      current();
      return response;
    }

    let session = initial;
    if (session && session.expiresAt - Date.now() <= RENEW_BEFORE_MS) {
      await waitForRenewal(access.renew, signal);
      session = current();
    }

    // Streaming and side-effecting calls own the first response, including a 401.
    if (allowReplay === false) return send(request, session);

    // An existing Request can hide a one-shot stream. Only clone bodies
    // known to be repeatable, before fetch consumes the original.
    const body = init.body;
    const repeatable =
      !request.body ||
      typeof body === 'string' ||
      body instanceof Blob ||
      body instanceof FormData ||
      body instanceof URLSearchParams ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body);
    const retry = session && repeatable ? request.clone() : null;
    const response = await send(request, session);
    if (!session || response.status !== 401) return response;

    const code = await unauthorizedCode(response.clone());
    const latest = current();
    if (code !== ErrorCode.TOKEN_EXPIRED) {
      if (isInvalid(code) && latest === session) access.invalidate();
      return response;
    }

    // A late 401 may belong to a token that a sibling request already renewed.
    if (latest === session) await waitForRenewal(access.renew, signal);
    const renewed = current();
    if (!retry || !renewed) return response;
    const replay = await send(retry, renewed);
    if (replay.status === 401) {
      const replayCode = await unauthorizedCode(replay.clone());
      if (current() === renewed && isInvalid(replayCode)) access.invalidate();
    }
    return replay;
  };
}

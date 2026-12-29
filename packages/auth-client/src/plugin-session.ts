import { conversationParamsSchema, pluginParamsSchema } from '@best/contracts';
import type { Session } from './business-fetch.js';
import { sessionClaims } from './session-scope.js';
import { SessionError } from './session-api.js';

function invalid(): never {
  throw new SessionError('插件请求无效');
}

const approvals = '/api/agent/mcp/v2/approvals';

// Reserve malformed variants too, before the ordinary adapter can restore or rotate.
export function pluginRequest(request: Request, url: URL, auth?: boolean) {
  if (request.headers.has('X-Best-App-Step') || request.headers.has('X-Best-App-Request')) {
    invalid();
  }
  const path = url.pathname;
  const route = path
    .replace(/%([a-f\d]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, '/');
  if (/^\/api\/auth\/plugin-app(?:\/|$)/i.test(route)) invalid();
  if (
    !/^\/api\/agent\/(?:plugins\/v2\/(?:[^/]+\/)?read|conversations\/(?:[^/]+\/)?plugin-messages|mcp\/v2\/approvals)(?:\/|$)/i.test(
      route,
    )
  )
    return false;

  if (
    auth === false ||
    typeof window === 'undefined' ||
    url.origin !== window.location.origin ||
    request.url !== url.origin + path
  )
    invalid();
  const read = /^\/api\/agent\/plugins\/v2\/([^/]+)\/read\/(options|bind|unbind)$/.exec(path);
  const chat = /^\/api\/agent\/conversations\/([^/]+)\/plugin-messages$/.exec(path);
  if (read) {
    if (!pluginParamsSchema.safeParse({ installationId: read[1] }).success) invalid();
  } else if (chat) {
    if (!conversationParamsSchema.safeParse({ id: chat[1] }).success) invalid();
  } else if (path !== approvals && path !== approvals + '/decision') invalid();

  if (path === approvals) {
    if (request.method !== 'GET' || request.body) invalid();
  } else if (
    request.method !== 'POST' ||
    !request.body ||
    request.headers.get('Content-Type') !== 'application/json'
  )
    invalid();
  return true;
}

type State = { session: Session; signal: AbortSignal };
export type PluginSession = Readonly<{
  userId: number;
  expiresAt: number;
  signal: AbortSignal;
  current(): boolean;
  send(source: Request | URL, init: RequestInit & { signal: AbortSignal }): Promise<Response>;
}>;

function changed() {
  return new DOMException('会话已变更', 'AbortError');
}

// A credential generation is shorter than a login. A sibling refresh may
// replace the bearer without changing the user, sid or AuthSnapshot.
export function createPluginSession(read: () => State | null) {
  let generation: AbortController | undefined;
  function invalidate() {
    const old = generation;
    generation = undefined;
    old?.abort();
  }

  function active() {
    try {
      return read();
    } catch {
      // A blocked marker read cannot establish continuity across tabs.
      invalidate();
      return null;
    }
  }

  function capture(): PluginSession | null {
    if (typeof window === 'undefined' || !window.isSecureContext || window.top !== window)
      return null;
    const initial = active();
    if (!initial) return null;
    const { session } = initial;
    const userId = session.user.id;
    const claims = sessionClaims(session);
    const origin = window.location.origin;
    if (!claims || userId <= 0 || !Number.isSafeInteger(userId)) return null;
    const expiresAt = Math.min(session.expiresAt, claims.exp * 1000);
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return null;
    const signal = AbortSignal.any([
      initial.signal,
      (generation ??= new AbortController()).signal,
      AbortSignal.timeout(remaining),
    ]);
    function current() {
      return (
        !signal.aborted &&
        window.isSecureContext &&
        window.top === window &&
        window.location.origin === origin &&
        expiresAt > Date.now() &&
        active()?.session === session
      );
    }
    async function send(source: Request | URL, init: RequestInit & { signal: AbortSignal }) {
      const combined = AbortSignal.any([init.signal, signal]);
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + session.accessToken);
      combined.throwIfAborted();
      if (!current()) throw changed();
      const response = await fetch(source, {
        ...init,
        headers,
        signal: combined,
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        referrer: '',
        referrerPolicy: 'no-referrer',
      });
      if (combined.aborted || !current()) {
        void response.body?.cancel().catch(() => {});
        combined.throwIfAborted();
        throw changed();
      }
      return response;
    }
    return { userId, expiresAt, signal, current, send };
  }
  return {
    invalidate,
    capture,
    send: (request: Request, parent?: AbortSignal) => {
      const original = capture();
      if (!original) throw changed();
      return original.send(request, {
        signal: parent ? AbortSignal.any([parent, request.signal]) : request.signal,
        credentials: 'omit',
        keepalive: false,
        headers: request.body ? { 'Content-Type': 'application/json' } : {},
      });
    },
  };
}

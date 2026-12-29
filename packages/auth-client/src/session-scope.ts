import {
  pluginParamsSchema,
  renewPluginTaskLeaseSchema,
  type PluginTaskLease,
} from '@best/contracts';
import type { Session } from './business-fetch.js';
import { z } from 'zod';

const claims = z.object({
  sub: z.string(),
  sid: z.uuidv4().refine((id) => id === id.toLowerCase()),
  exp: z
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
});

// Only inspect a login/refresh response already accepted by the same-origin
// session API. This is a partition key, never proof of current authorization.
export function sessionClaims(session: Session) {
  try {
    const parts = session.accessToken.split('.');
    if (parts.length !== 3 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) return;
    const payload = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
    const value = claims.parse(JSON.parse(payload));
    if (value.sub === String(session.user.id)) return value;
  } catch {
    // Older tokens remain usable by the ordinary API, never by local storage.
  }
}

type LeaseTarget = Readonly<
  Pick<PluginTaskLease, 'userId' | 'installationId' | 'version' | 'revisionId'>
>;

export type SessionScope = Readonly<{
  userId: number;
  loginScope: string;
  key: CryptoKey;
  current(): boolean;
  ended(): boolean;
  signal: AbortSignal;
  /** Trusted writer only. Capture once at admission, never extend on renewal. */
  taskLeaseExpiresAt?(): number;
  fetchPluginTaskLease?(target: LeaseTarget, signal: AbortSignal): Promise<Response>;
}>;

type SessionState = { session: Session; signal: AbortSignal };

export function createSessionScope(read: () => SessionState | null) {
  let active: ReturnType<typeof bind> | undefined;

  function bind(session: Session, id: string) {
    const lifetime = new AbortController();
    const userId = session.user.id;
    const origin = window.location.origin;
    let ended = false;
    let timer: ReturnType<typeof setTimeout>;

    function invalidate(end: boolean) {
      if (lifetime.signal.aborted) return;
      if (active?.invalidate === invalidate) active = undefined;
      clearTimeout(timer);
      ended = end;
      lifetime.abort();
    }

    function current() {
      if (lifetime.signal.aborted) return;
      try {
        const state = read();
        if (!state || state.signal.aborted || window.location.origin !== origin) return;
        const value = sessionClaims(state.session);
        if (state.session.user.id === userId && value?.sid === id) {
          const expiresAt = Math.min(state.session.expiresAt, value.exp * 1000);
          if (expiresAt > Date.now()) return { ...state, expiresAt };
        }
      } catch {
        // Storage and tab synchronization must still be available.
      }
    }

    async function fetchPluginTaskLease(target: LeaseTarget, parent: AbortSignal) {
      parent.throwIfAborted();
      const { installationId, revisionId, version, userId: owner } = target;
      pluginParamsSchema.parse({ installationId });
      const body = renewPluginTaskLeaseSchema.parse({ expectedVersion: version, revisionId });
      const initial = current();
      const remaining = (initial?.expiresAt ?? 0) - Date.now();
      if (
        !initial ||
        remaining <= 0 ||
        owner !== userId ||
        !window.isSecureContext ||
        window.top !== window
      ) {
        throw new DOMException('会话已变更', 'AbortError');
      }
      // Never join a concurrent rotation or inherit its replacement token.
      const signal = AbortSignal.any([
        parent,
        lifetime.signal,
        initial.signal,
        AbortSignal.timeout(remaining),
      ]);
      // Passing another init to fetch(Request, init) resets the request's
      // referrer policy. Set it on the final call, alongside the bearer.
      const response = await fetch(
        new URL('/api/agent/plugins/' + installationId + '/task-lease', origin),
        {
          method: 'POST',
          signal,
          mode: 'same-origin',
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'origin',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + initial.session.accessToken,
          },
          body: JSON.stringify(body),
        },
      );
      signal.throwIfAborted();
      if (current()?.session !== initial.session) {
        void response.body?.cancel().catch(() => {});
        throw new DOMException('会话已变更', 'AbortError');
      }
      return response;
    }

    function expire() {
      const remaining = (current()?.expiresAt ?? 0) - Date.now();
      if (remaining > 0) timer = setTimeout(expire, Math.min(remaining, 2_147_483_647));
      else invalidate(false);
    }

    async function derive() {
      const encode = (value: string) => new TextEncoder().encode(value);
      const label = JSON.stringify(['best:web:session:v1', origin, userId]);
      const secret = await crypto.subtle.importKey('raw', encode(id), 'HKDF', false, [
        'deriveBits',
      ]);
      const bits = async (purpose: string) =>
        crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: encode(label), info: encode(purpose) },
          secret,
          256,
        );
      const [partition, material] = await Promise.all([bits('partition'), bits('local-data')]);
      const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']);
      new Uint8Array(material).fill(0);
      const loginScope = Array.from(new Uint8Array(partition), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      return Object.freeze({
        userId,
        loginScope,
        key,
        signal: lifetime.signal,
        current: () => !!current(),
        ended: () => ended,
        taskLeaseExpiresAt: () => current()?.expiresAt ?? 0,
        fetchPluginTaskLease,
      });
    }

    expire();
    return { invalidate, promise: derive() };
  }

  return {
    invalidate(end: boolean) {
      active?.invalidate(end);
    },
    async get(): Promise<SessionScope | null> {
      try {
        const session = read()?.session;
        const value = session && sessionClaims(session);
        if (!session || !value || Math.min(value.exp * 1000, session.expiresAt) <= Date.now())
          return null;
        const result = await (active ??= bind(session, value.sid)).promise;
        return result.current() ? result : null;
      } catch {
        return null;
      }
    },
  };
}

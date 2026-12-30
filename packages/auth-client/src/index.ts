import { loginSchema, type LoginDto, type LoginResponse } from '@best/contracts';
import { createBusinessFetch, type AuthFetch, type Session } from './business-fetch.js';
import { refresh, SessionError, signIn, signOut } from './session-api.js';
import { createSessionScope, sessionClaims, type SessionScope } from './session-scope.js';
import { createTabSync } from './tabs.js';
import { createPluginSession } from './plugin-session.js';
import { createPluginAppAccess, type AppTarget } from './plugin-app.js';

export { SessionError };

export type AuthSnapshot =
  | { status: 'authenticated'; user: LoginResponse['user'] }
  | { status: 'loading' | 'anonymous' | 'error'; user: null };

export type AuthClientOptions = {
  app: 'web' | 'admin';
  onSessionChange: () => void;
  /** A host without a saved session can start locally. Login still requires the normal exchange. */
  startAnonymous?: boolean;
};

export type AuthClient = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AuthSnapshot;
  restore: () => Promise<void>;
  login: (input: LoginDto) => Promise<void>;
  logout: () => Promise<void>;
  /** Trusted Web host only. Never publish this capability in AuthSnapshot. */
  getSessionScope?: () => Promise<SessionScope | null>;
  /** First-party Web view only. One access per explicit open. */
  createPluginAppAccess?: (target: AppTarget) => ReturnType<typeof createPluginAppAccess>;
  fetch: AuthFetch;
  dispose: () => void;
};

export function createAuthClient({ app, onSessionChange, startAnonymous }: AuthClientOptions): AuthClient {
  const listeners = new Set<() => void>();
  let snapshot: AuthSnapshot = { status: startAnonymous ? 'anonymous' : 'loading', user: null };
  let session: Session | null = null;
  let scope = new AbortController();
  let refreshing: Promise<void> | undefined;
  let changing = false;
  let disposed = false;

  function update(next: AuthSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function cancelRequests() {
    scope.abort();
    scope = new AbortController();
    refreshing = undefined;
  }

  function readLogin() {
    if (app !== 'web' || disposed || changing || !session || scope.signal.aborted) return null;
    // Fence the old host now. Only normal tab synchronization may start restore().
    const change = tabs.pendingChange();
    if (change) {
      clear(change === 'logout' ? 'anonymous' : 'loading', true);
      return null;
    }
    return { session, signal: scope.signal };
  }
  const local = createSessionScope(readLogin);
  const plugin = createPluginSession(() => {
    const login = readLogin();
    return login && snapshot.user?.id === login.session.user.id ? login : null;
  });

  function clear(status: 'loading' | 'anonymous', ended = false) {
    cancelRequests();
    const previous = session;
    session = null;
    local.invalidate(ended);
    if (previous || (status === 'loading' && snapshot.status === 'anonymous')) onSessionChange();
    update({ status, user: null });
  }

  const tabs = createTabSync(app, (change) => {
    if (disposed) return;
    changing = false;
    // Markers can terminate a lease but can never grant access to a new one.
    clear(change === 'logout' ? 'anonymous' : 'loading', true);
    if (change === 'login') void restore();
  });

  function accept(next: LoginResponse, newLogin = false) {
    const previous = session;
    session = { ...next, expiresAt: Date.now() + next.expiresIn * 1000 };
    const replaced =
      previous &&
      (previous.user.id !== next.user.id ||
        (app === 'web' && sessionClaims(previous)?.sid !== sessionClaims(session)?.sid));
    plugin.invalidate();
    if (newLogin || replaced || !previous) {
      local.invalidate(true);
      cancelRequests();
      if (previous || snapshot.status === 'anonymous') onSessionChange();
    }
    if (
      newLogin ||
      replaced ||
      snapshot.user?.id !== next.user.id ||
      snapshot.user.username !== next.user.username
    ) {
      update({ status: 'authenticated', user: { ...next.user } });
    }
    return replaced;
  }

  function renew() {
    if (refreshing) return refreshing;
    const { signal } = scope;
    const pending = tabs
      .exclusive(async () => {
        signal.throwIfAborted();
        const next = await refresh();
        if (signal.aborted) return;
        // A refused rotation only invalidates this instance. Another context
        // could have already received the replacement cookie.
        if (!next) return clear('anonymous');
        if (accept(next)) tabs.publish('login');
      })
      .catch(() => {
        if (!signal.aborted) throw new SessionError('暂时无法续期，请稍后重试');
      })
      .finally(() => {
        if (refreshing === pending) refreshing = undefined;
      });
    refreshing = pending;
    return pending;
  }

  async function restore() {
    if (disposed || typeof window === 'undefined') return;
    try {
      tabs.sync();
      if (session || changing) return;
      if (snapshot.status !== 'loading') update({ status: 'loading', user: null });
      await renew();
    } catch {
      if (!disposed && !session && !changing) update({ status: 'error', user: null });
    }
  }

  async function change(input?: LoginDto) {
    if (disposed) throw new SessionError('会话已关闭');
    try {
      const previous = scope.signal;
      tabs.sync();
      previous.throwIfAborted();
      cancelRequests();
      changing = true;
      const { signal } = scope;
      try {
        await tabs.exclusive(async () => {
          signal.throwIfAborted();
          const next = input ? await signIn(input) : await signOut();
          // Finish cookie mutations under the lock even if another operation
          // supersedes us. Aborting fetch cannot undo a server-side rotation.
          const superseded = signal.aborted;
          if (!superseded) {
            // The server has already committed. Drop old local credentials
            // even if writing the cross-tab marker fails (e.g. storage quota).
            changing = false;
            // Even the same account has a new server session after explicit login.
            if (next) accept(next, true);
            else clear('anonymous', true);
          } else if (!disposed) {
            // A later mutation still owns the queue. Never keep the old
            // identity if it fails after the cookie has already changed.
            local.invalidate(true);
            if (session) onSessionChange();
            session = null;
            update({ status: 'loading', user: null });
          }
          tabs.publish(input ? 'login' : 'logout');
          if (superseded) signal.throwIfAborted();
        });
      } finally {
        if (!signal.aborted) {
          changing = false;
          if (snapshot.status === 'loading') update({ status: 'error', user: null });
        }
      }
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new SessionError(input ? '登录失败，请稍后重试' : '退出失败，请稍后重试');
    }
  }

  return {
    getSessionScope: () => local.get(),
    createPluginAppAccess: (target) => createPluginAppAccess(plugin.capture(), target),
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    restore,
    async login(input) {
      const parsed = loginSchema.safeParse(input);
      if (!parsed.success) throw new SessionError('请输入用户名和密码');
      await change(parsed.data);
    },
    logout: () => change(),
    fetch: createBusinessFetch({
      sendPlugin: plugin.send,
      current() {
        if (disposed || changing) throw new DOMException('会话已变更', 'AbortError');
        const { signal } = scope;
        tabs.sync();
        signal.throwIfAborted();
        return { session, signal };
      },
      renew,
      invalidate: () => clear('anonymous', true),
    }),
    dispose() {
      disposed = true;
      local.invalidate(false);
      scope.abort();
      session = null;
      snapshot = { status: 'anonymous', user: null };
      listeners.clear();
      tabs.dispose();
    },
  };
}

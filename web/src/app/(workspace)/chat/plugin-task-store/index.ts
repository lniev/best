import type { AuthClient } from "@best/auth-client";
import type {
  TaskIdentity,
  TaskScope,
  TaskStore,
} from "@best/workspace/plugin-tasks";
import { channel, type CommandHost, type WebTaskCommand } from "./channel";
import { connect, erase, initialize } from "./database";
import { check, unavailable, type Login } from "./protection";
import { taskStore } from "./store";

export type { WebTaskCommand };
export type WebTaskLease = {
  identity: TaskIdentity;
  current(): TaskScope | null;
  close(): Promise<void>;
  watch(changed: () => void): () => void;
} & (
  | {
      role: "owner";
      store: TaskStore;
      serve(host: CommandHost): void;
    }
  | {
      role: "peer";
      acquire(signal: AbortSignal): Promise<WebTaskLease>;
      command(action: WebTaskCommand, signal: AbortSignal): Promise<void>;
    }
);

type Release = () => Promise<void>;

function elect(
  device: string,
  wait: AbortSignal | undefined,
): Promise<Release | null> {
  return new Promise((resolve, reject) => {
    const done = navigator.locks.request(
      "best:web:tasks:owner:" + device,
      wait ? { signal: wait } : { ifAvailable: true },
      (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((release) => {
          resolve(async () => {
            release();
            await done;
          });
        });
      },
    );
    void done.catch(reject);
  });
}

// A login can end after its host has handed back the lock. Keep a single
// cleanup listener per live auth scope, without retaining a host or its keys.
const cleanup = new WeakMap<AbortSignal, string>();
function onLogout(login: Login, device: string) {
  if (cleanup.get(login.signal) === device) return;
  cleanup.set(login.signal, device);
  const partition = login.loginScope;
  login.signal.addEventListener(
    "abort",
    () => {
      if (!login.ended()) return;
      void connect()
        .then(async (db) => {
          try {
            await erase(db, partition, device);
          } finally {
            db.close();
          }
        })
        .catch(() => {
          /* A subsequent verified login also sweeps the old partition. */
        });
    },
    { once: true },
  );
}

async function join(
  login: Login,
  external?: AbortSignal,
  wait?: AbortSignal,
): Promise<WebTaskLease> {
  const pending = AbortSignal.any([
    login.signal,
    ...(external ? [external] : []),
    ...(wait ? [wait] : []),
  ]);
  pending.throwIfAborted();
  const db = await connect();
  let release: Release | null = null;
  try {
    const { device, keys } = await initialize(db, login, pending);
    release = await elect(device, wait ? pending : undefined);
    pending.throwIfAborted();
    check(login.current());
    const scope = Object.freeze({
      userId: login.userId,
      loginScope: login.loginScope,
      deviceScope: device,
    });
    const lifetime = new AbortController();
    const identity = Object.freeze({ ...scope, signal: lifetime.signal });
    const current = () =>
      !identity.signal.aborted && login.current() ? scope : null;
    let host: CommandHost | undefined;
    const bus = channel(device, keys, identity.signal, current, () => host);
    const writer = release
      ? taskStore(db, scope, keys, current, bus.changed)
      : undefined;
    let closing: Promise<void> | undefined;

    async function finish() {
      try {
        try {
          await host?.settled();
        } finally {
          await writer?.finish();
          if (login.ended()) await erase(db, scope.loginScope, device);
          else if (!login.signal.aborted) onLogout(login, device);
        }
      } finally {
        db.close();
        await release?.();
      }
    }

    function close() {
      if (!closing) {
        closing = Promise.resolve().then(finish);
        external?.removeEventListener("abort", detach);
        login.signal.removeEventListener("abort", detach);
        window.removeEventListener("pagehide", detach);
        // Only this private controller can request preservation. Never relay
        // an external abort reason or dispose a host on ordinary handoff.
        if (login.ended()) lifetime.abort();
        else lifetime.abort("best:plugin-tasks:release");
      }
      return closing;
    }
    function detach() {
      void close().catch(() => {
        /* close() retains the failure for the caller. */
      });
    }
    external?.addEventListener("abort", detach, { once: true });
    login.signal.addEventListener("abort", detach, { once: true });
    window.addEventListener("pagehide", detach, { once: true });
    db.onversionchange = db.onclose = detach;
    const common = { identity, current, close, watch: bus.watch };
    if (writer)
      return {
        ...common,
        role: "owner",
        store: writer.store,
        serve(value) {
          check(current() && !host);
          host = value;
        },
      };
    return {
      ...common,
      role: "peer",
      command: bus.command,
      async acquire(signal) {
        check(current());
        const next = await join(
          login,
          external,
          AbortSignal.any([signal, identity.signal]),
        );
        await close();
        return next;
      },
    };
  } catch (error) {
    db.close();
    await release?.();
    throw error;
  }
}

export async function openWebTaskStore(
  auth: AuthClient,
  signal?: AbortSignal,
): Promise<WebTaskLease> {
  try {
    check(
      typeof window !== "undefined" &&
        window.isSecureContext &&
        window.top === window &&
        navigator.locks &&
        crypto.subtle &&
        typeof BroadcastChannel !== "undefined" &&
        typeof indexedDB !== "undefined",
    );
    const login = await auth.getSessionScope?.();
    check(login && login.current());
    return await join(login, signal);
  } catch {
    unavailable();
  }
}

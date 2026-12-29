import { createTaskHost, TaskError, type TaskStore } from "../plugin-tasks";
import { actions } from "./actions";
import { authority, permitted, requireLive } from "./authority";
import { taskLeases } from "./leases";
import type { PluginTaskHost, PluginTaskHostOptions } from "./types";
import { views } from "./views";

export type * from "./types";

// One instance per exclusive platform writer. The login owns the kernel;
// a page owns only its pending approvals, channel and subscriptions.
export async function createPluginTaskHost(
  options: PluginTaskHostOptions,
  store: TaskStore,
): Promise<PluginTaskHost> {
  const auth = authority(options, store.scope);
  if (!auth.owned()) throw new TaskError("STALE_CONTEXT");
  const pages = views(auth);
  const leases = taskLeases(auth, options.renew);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let generation = new AbortController();
  const active = (outer: AbortSignal) =>
    AbortSignal.any([outer, signal, generation.signal]);
  auth.refresh();
  const kernel = await createTaskHost(
    {
      identity: auth.identity,
      catalog: auth.catalog,
      verifiedAt: auth.verifiedAt,
      authorize: auth.authorize,
      verifyAnchor: (a, s) => permitted(s, () => options.verifyAnchor(a, s)),
      approveCall: async (target, call, s, instanceId) =>
        !!instanceId &&
        pages.approve({ kind: "call", target, call, instanceId }, s),
      approveCancel: async (target, taskId, s, instanceId) =>
        !!instanceId &&
        pages.approve({ kind: "cancel", target, taskId, instanceId }, s),
      acquire: leases.acquire,
      async hold(target, s) {
        if (!auth.page(target) || s.aborted)
          throw new TaskError("STALE_CONTEXT");
        const until = await options.hold(target, s);
        requireLive(s);
        if (!auth.page(target)) throw new TaskError("STALE_CONTEXT");
        if (!Number.isSafeInteger(until)) throw new TaskError("NOT_READY");
        return until;
      },
      squares: options.squares,
      promptTimeoutMs: options.promptTimeoutMs,
      stopTimeoutMs: options.stopTimeoutMs,
    },
    store,
  );

  // K alone interprets the platform identity signal (including a normal
  // writer release). Never turn a release into a logout by calling dispose.
  function detach() {
    if (signal.aborted) return;
    auth.suspend();
    lifetime.abort();
    leases.clear();
  }
  function dispose() {
    detach();
    kernel.dispose();
  }
  function suspend() {
    if (signal.aborted) return;
    auth.suspend();
    generation.abort();
    generation = new AbortController();
    kernel.suspend();
    leases.clear();
  }

  if (auth.identity.signal.aborted) {
    detach();
    await kernel.settled();
    throw new TaskError("DISCONNECTED");
  }
  auth.identity.signal.addEventListener("abort", detach, {
    once: true,
    signal,
  });
  auth.expire(suspend);
  return {
    ...actions(kernel, auth, active),
    prepare: pages.prepareView(kernel, active),
    dispose,
    suspend,
    settled: kernel.settled,
    async refresh() {
      requireLive(signal);
      if (!auth.refresh()) return suspend();
      pages.invalidate();
      leases.refresh();
      auth.expire(suspend);
      await kernel.refresh();
    },
    revoke(id) {
      if (!id || signal.aborted) return;
      auth.revoke(id);
      pages.invalidate(id);
      kernel.revoke(id);
      leases.clear(id);
    },
    async beginUpgrade(id, outer) {
      const life = active(outer);
      requireLive(life);
      if (!auth.catalog() || pages.upgrading.has(id))
        throw new TaskError("CONFLICT");
      pages.upgrading.add(id);
      const unlock = () => pages.upgrading.delete(id);
      life.addEventListener("abort", unlock, { once: true });
      try {
        const ready = kernel.beginUpgrade(id, life);
        pages.invalidate(id);
        const release = await ready;
        if (life.aborted || !auth.catalog()) {
          release();
          throw new TaskError("STALE_CONTEXT");
        }
        let released = false;
        return () => {
          if (released) return;
          released = true;
          life.removeEventListener("abort", unlock);
          if (!life.aborted) unlock();
          release();
        };
      } catch (error) {
        life.removeEventListener("abort", unlock);
        if (!life.aborted) unlock();
        throw error;
      }
    },
  };
}

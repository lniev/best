import {
  PLUGIN_SQUARES_TARGET,
  pluginCatalogSnapshotSchema,
  type PluginCatalogSnapshot,
} from "@best/contracts";
import type { AuthClient } from "@best/auth-client";
import type {
  PackageTarget,
  PluginHost,
  PluginTaskRow,
  WorkspaceTaskBinding,
  WorkspaceTasks,
} from "@best/workspace";
import {
  createPluginTaskHost,
  type PluginTaskHost,
} from "@best/workspace/plugin-task-host";
import { TaskError, type Squares } from "@best/workspace/plugin-tasks";
import { getBrowserClients } from "@/lib/clients";
import { openWebTaskStore, type WebTaskLease } from "./plugin-task-store";
import { webTaskLeaseAccess, writerCatalog } from "./web-plugin-task-lease";
import {
  chatVerifier,
  permitted,
  taskPrompt,
  validPage,
} from "./web-plugin-tasks-policy";
import { openTaskView } from "./web-plugin-view";

const empty: readonly PluginTaskRow[] = Object.freeze([]);
const unavailable = () => new TaskError("NOT_READY");

// A binding owns UI subscriptions. The application owns the exclusive writer
// across panel changes, React remounts and conversation navigation.
export function createWebTaskBinding(
  squares?: Squares,
): NonNullable<PluginHost["bindTasks"]> {
  let application: ReturnType<typeof createApplication> | undefined;
  return (binding) => {
    const auth = getBrowserClients()?.auth;
    if (!auth || binding.signal.aborted) throw unavailable();
    if (!application?.current()) application = createApplication(auth, squares);
    return application.bind(binding);
  };
}

function createApplication(auth: AuthClient, squares?: Squares) {
  const session = auth.getSnapshot();
  if (session.status !== "authenticated") throw unavailable();
  const userId = session.user.id;
  const app = new AbortController();
  const current = () => !app.signal.aborted && auth.getSnapshot() === session;
  let binding: WorkspaceTaskBinding | undefined;
  let lease: WebTaskLease | undefined;
  let starting: Promise<void> | undefined;
  let host: PluginTaskHost | undefined;
  let data: PluginCatalogSnapshot | null = null;
  let verifiedAt = 0;
  let suspended = true;
  const instances = new Map<string, HTMLElement>();
  // A linked static destination has no SDK ticket. Keep the original
  // installation binding until its container closes or loses authorization.
  const views = new Map<PackageTarget, () => void>();
  function checkViews(id?: string) {
    for (const [target, expire] of views)
      if (id === target.installationId || !validPage(catalog(), target, true))
        expire();
  }
  const watchers = new Set<() => void>();
  const active = () => current() && lease?.current()?.userId === userId;
  function catalog() {
    const age = Date.now() - verifiedAt;
    return active() &&
      !suspended &&
      !document.hidden &&
      navigator.onLine &&
      age >= 0 &&
      age < 15000
      ? data
      : null;
  }
  const list = () => (catalog() && host ? host.list() : empty);
  let previous = empty;
  function changed() {
    checkViews();
    const next = list();
    if (next === previous) return;
    previous = next;
    for (const notify of [...watchers]) notify();
  }
  function accept(snapshot: unknown, started: number) {
    const parsed = pluginCatalogSnapshotSchema.safeParse(snapshot);
    const age = Date.now() - started;
    if (
      !parsed.success ||
      parsed.data.userId !== userId ||
      !Number.isSafeInteger(started) ||
      age < 0 ||
      age >= 15000 ||
      started < verifiedAt ||
      (data &&
        (parsed.data.catalogVersion < data.catalogVersion ||
          (parsed.data.catalogVersion === data.catalogVersion &&
            JSON.stringify(parsed.data) !== JSON.stringify(data))))
    ) {
      suspend();
      throw unavailable();
    }
    data = parsed.data;
    verifiedAt = started;
    suspended = false;
  }
  const readCatalog = writerCatalog(auth);
  let renewal: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancelRenewal() {
    clearTimeout(timer);
    renewal?.abort();
    renewal = undefined;
  }

  // The workspace normally refreshes the catalog. Bridge a longer React
  // unmount only while a local execution is still waiting or running.
  function renewDetached() {
    if (
      binding ||
      !host ||
      !catalog() ||
      !list().some(
        (r) =>
          r.state === "queued" ||
          r.state === "running" ||
          r.state === "waiting_user" ||
          r.state === "cancelling",
      )
    )
      return;
    timer = setTimeout(
      async () => {
        if (binding || !host || !catalog()) return;
        const request = new AbortController();
        renewal = request;
        const started = Date.now();
        try {
          const snapshot = await readCatalog(request.signal);
          if (request.signal.aborted || binding || !active()) return;
          accept(snapshot, started);
          await host.refresh();
          if (!request.signal.aborted) renewDetached();
        } catch {
          if (!request.signal.aborted) suspend();
        }
      },
      Math.max(0, verifiedAt + 5000 - Date.now()),
    );
  }
  function suspend() {
    cancelRenewal();
    suspended = true;
    host?.suspend();
    changed();
  }
  function release() {
    cancelRenewal();
    const old = lease;
    host = undefined;
    lease = undefined;
    instances.clear();
    changed();
    // W aborts identity synchronously, waits for settled(), then releases
    // the lock. Only W knows whether the login actually ended.
    void old?.close().catch(() => {});
  }
  const unsubscribe = auth.subscribe(() => {
    if (current()) return;
    app.abort();
    unsubscribe();
    release();
    binding = undefined;
    data = null;
    watchers.clear();
  });
  window.addEventListener(
    "pagehide",
    () => {
      suspend();
      pending.abort();
      pending = new AbortController();
      release();
    },
    { signal: app.signal },
  );
  window.addEventListener("offline", suspend, { signal: app.signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) suspend();
    },
    { signal: app.signal },
  );

  async function install(owner: WebTaskLease, takeover = false) {
    if (
      !current() ||
      owner.role !== "owner" ||
      owner.current()?.userId !== userId
    ) {
      await owner.close();
      throw unavailable();
    }
    lease = owner;
    try {
      // The previous writer may have held the lock across a catalog change.
      // Never publish recovered rows on the strength of a peer notification.
      if (takeover && !suspended && !document.hidden && navigator.onLine) {
        const started = Date.now();
        const snapshot = await readCatalog(owner.identity.signal);
        if (lease !== owner || !active()) throw unavailable();
        if (!suspended && started >= verifiedAt) accept(snapshot, started);
      }
      const login = await auth.getSessionScope?.();
      if (
        !login ||
        login.loginScope !== owner.identity.loginScope ||
        login.userId !== userId ||
        lease !== owner ||
        !active()
      )
        throw unavailable();
      const tasks = await createPluginTaskHost(
        {
          identity: owner.identity,
          current: owner.current,
          catalog,
          verifiedAt: () => verifiedAt,
          squares,
          authorize: (t, c) => permitted(catalog(), t, c, !!squares),
          verifyAnchor: chatVerifier(
            auth,
            () => binding,
            () => !!catalog(),
          ),
          ...webTaskLeaseAccess(
            login,
            owner.identity,
            (target) =>
              lease === owner &&
              permitted(
                catalog(),
                target,
                { action: "services.call", target: PLUGIN_SQUARES_TARGET },
                !!squares,
              ),
          ),
          async approve(action, outer) {
            const ui = binding;
            if (!ui || !catalog() || !document.hasFocus()) return false;
            if ("instanceId" in action) {
              const node = instances.get(action.instanceId);
              if (!node?.isConnected || node.dataset.obscured !== "false")
                return false;
            }
            const prompt = taskPrompt(action, list());
            const signal = AbortSignal.any([outer, ui.signal]);
            if (!prompt || signal.aborted) return false;
            // D checks the live native click in the matching trusted prompt.
            const approved = await ui.approve(prompt, signal);
            return (
              approved === true &&
              !signal.aborted &&
              binding === ui &&
              !!catalog() &&
              document.hasFocus()
            );
          },
        },
        owner.store,
      );
      if (lease !== owner || !active()) throw unavailable();
      owner.serve(tasks);
      host = tasks;
      owner.identity.signal.addEventListener(
        "abort",
        () => {
          if (lease === owner) release();
        },
        { once: true },
      );
      tasks.watch(changed);
      await tasks.refresh();
      changed();
    } catch (error) {
      if (lease === owner) release();
      else await owner.close();
      throw error;
    }
  }
  let pending = new AbortController();
  async function join() {
    const signal = AbortSignal.any([app.signal, pending.signal]);
    const next = await openWebTaskStore(auth, signal);
    if (next.role === "owner") return install(next);
    lease = next;
    // Waiting is cancellable and never steals a live writer's lock.
    void next
      .acquire(signal)
      .then(async (owner) => {
        if (lease !== next) return owner.close();
        await install(owner, true);
      })
      .catch(() => {
        if (lease === next) release();
      });
  }

  function bind(ui: WorkspaceTaskBinding): WorkspaceTasks {
    cancelRenewal();
    binding = ui;
    const bound = () => current() && binding === ui && !ui.signal.aborted;
    const live = (s: AbortSignal) => AbortSignal.any([ui.signal, s]);
    ui.signal.addEventListener(
      "abort",
      () => {
        if (binding === ui) {
          binding = undefined;
          renewDetached();
        }
      },
      { once: true },
    );
    function writer() {
      if (!bound() || !catalog() || !host) throw unavailable();
      return host;
    }
    return {
      hostedTargets: squares ? [PLUGIN_SQUARES_TARGET] : [],
      async verified(snapshot, started) {
        if (!bound()) throw unavailable();
        accept(snapshot, started);
        if (!lease && !starting)
          starting = join().finally(() => {
            starting = undefined;
          });
        if (starting) await starting;
        if (!bound() || !catalog()) throw unavailable();
        await host?.refresh();
        changed();
      },
      suspend() {
        if (bound()) suspend();
      },
      revoke(id) {
        if (!bound()) return;
        host?.revoke(id);
        checkViews(id);
      },
      async beginUpgrade(id, s) {
        const active = writer();
        checkViews(id);
        return active.beginUpgrade(id, live(s));
      },
      list: () => (bound() ? list() : empty),
      watch(fn) {
        if (!bound()) return () => {};
        const notify = () => {
          if (bound()) fn();
        };
        watchers.add(notify);
        const detach = () => {
          watchers.delete(notify);
          ui.signal.removeEventListener("abort", detach);
        };
        ui.signal.addEventListener("abort", detach, { once: true });
        return detach;
      },
      async cards(a, s) {
        return writer().cards(a, live(s));
      },
      async readResult(q, s) {
        return writer().readResult(q, live(s));
      },
      async command(action, s) {
        if (bound() && catalog() && lease?.role === "peer")
          return lease.command(action, live(s));
        return writer().command(action, live(s));
      },
      open(options) {
        if (!bound() || !catalog() || !host) {
          options.onStatus("unsupported");
          return { close() {}, focus() {} };
        }
        return openTaskView(
          { ...options, signal: live(options.signal) },
          host,
          (t, sdk) => bound() && validPage(catalog(), t, sdk),
          instances,
          (target, expire, signal) => {
            views.set(target, expire);
            signal.addEventListener("abort", () => views.delete(target), {
              once: true,
            });
          },
        );
      },
    };
  }
  return { current, bind };
}

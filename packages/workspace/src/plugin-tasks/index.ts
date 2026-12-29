import {
  PLUGIN_SDK_LIMITS,
  PLUGIN_SQUARES_TARGET as operation,
  pluginSdkIdSchema,
  pluginServiceCallSchema,
  pluginTaskCancelResultSchema,
} from "@best/contracts";
import {
  access,
  checkedTarget,
  currentItem,
  samePackage,
  sameScope,
  type Action,
} from "./access";
import { deliveryFor, type View } from "./delivery";
import { execution, token, type Running } from "./execution";
import {
  checkedAnchor,
  checkTag,
  freezeSnapshot,
  isTerminal,
  journal,
  receiptLimit,
} from "./journal";
import {
  TaskError,
  type Anchor,
  type BoundTasks,
  type Call,
  type HostDependencies,
  type PackageTarget,
  type TaskHost,
  type TaskLease,
  type TaskRecord,
  type TaskRow,
  type TaskStore,
  type VerifiedAnchor,
  type ViewBinding,
} from "./types";

export * from "./types";
export { createSquaresAdapter } from "./squares";

type Pending = {
  installationId: string;
  fingerprint: string;
  ready: Promise<TaskRecord>;
};
function validId(value: string) {
  if (!pluginSdkIdSchema.safeParse(value).success)
    throw new TaskError("INVALID_REQUEST");
  return value;
}

function live(signal: AbortSignal) {
  if (signal.aborted) throw new TaskError("DISCONNECTED");
}

// A dependency may be waiting for a native prompt. Stop waiting immediately
// on view loss even if that prompt does not settle until much later.
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new TaskError("DISCONNECTED"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function notify(listeners: Set<() => void>) {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      listeners.delete(fn);
    }
  }
}

export async function createTaskHost(
  deps: HostDependencies,
  store: TaskStore,
): Promise<TaskHost> {
  for (const ms of [deps.promptTimeoutMs, deps.stopTimeoutMs]) {
    if (
      ms !== undefined &&
      (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)
    )
      throw new TaskError("INVALID_REQUEST");
  }
  const lifetime = new AbortController();
  const identity = { ...deps.identity, signal: lifetime.signal };
  const views = new Map<string, View>();
  let issued = new WeakMap<VerifiedAnchor, AbortSignal>();
  const blocked = new Map<string, number>();
  const upgrades = new Map<string, AbortController>();
  const running = new Map<string, Running>();
  const pending = new Map<string, Pending>();
  const observers = new Set<() => void>();
  const delivery = deliveryFor(store, allowedTask);
  let suspended = false;
  let broken = false;
  let rows: readonly TaskRow[] = Object.freeze([]);
  const policy = access(
    deps,
    () =>
      broken ||
      identity.signal.aborted ||
      suspended ||
      !sameScope(identity, store.scope),
  );

  function changed() {
    notify(observers);
    delivery.notify();
  }
  function disconnectAll(installationId?: string) {
    for (const v of views.values())
      if (!installationId || v.target.installationId === installationId)
        v.disconnect();
  }
  function shutdown() {
    disconnectAll();
    for (const upgrade of upgrades.values()) upgrade.abort();
    for (const job of running.values()) job.finish();
    delivery.clear();
    rows = Object.freeze([]);
    changed();
    observers.clear();
  }
  const db = journal(store, identity, changed, () => {
    if (!broken) {
      broken = true;
      shutdown();
    }
  });

  function terminate(purge: boolean) {
    if (identity.signal.aborted) return;
    lifetime.abort();
    deps.identity.signal.removeEventListener("abort", endIdentity);
    shutdown();
    if (purge) db.remove();
    else {
      // The next exclusive writer will reconcile any interrupted tasks.
      db.tasks.clear();
      db.receipts.clear();
    }
  }
  function endIdentity() {
    terminate(deps.identity.signal.reason !== "best:plugin-tasks:release");
  }
  function dispose() {
    terminate(true);
  }
  live(deps.identity.signal);
  deps.identity.signal.addEventListener("abort", endIdentity, { once: true });
  try {
    await db.load();
    live(identity.signal);
  } catch {
    deps.identity.signal.removeEventListener("abort", endIdentity);
    throw new TaskError("NOT_READY");
  }

  function check(target: PackageTarget, action?: Action) {
    if (blocked.has(target.installationId))
      throw new TaskError("ACCESS_REVOKED");
    return policy.requireAccess(target, action);
  }
  function current(view: View, action?: Action) {
    live(view.signal);
    return check(view.target, action);
  }
  function allowedTask(view: View, id: string, action: Action) {
    current(view, action);
    const row = db.tasks.get(validId(id));
    if (
      !row ||
      !samePackage(row.target, view.target) ||
      (view.resumeTaskId && view.resumeTaskId !== id)
    )
      throw new TaskError("DENIED");
    return row;
  }
  async function anchor(source: Anchor, signal: AbortSignal) {
    if (!policy.catalog()) throw new TaskError("STALE_CONTEXT");
    const active = AbortSignal.any([signal, identity.signal]);
    live(active);
    const a = checkedAnchor(source) as VerifiedAnchor;
    if (
      (await abortable(deps.verifyAnchor(a, active), active)) !== true ||
      !policy.catalog()
    )
      throw new TaskError("DENIED");
    live(active);
    issued.set(a, active);
    return a;
  }

  function start(
    record: TaskRecord,
    count: number,
    deadline: number,
    lease?: TaskLease,
  ) {
    const { taskId } = record.snapshot;
    if (identity.signal.aborted || blocked.has(record.target.installationId))
      return false;
    const job = execution(
      deps,
      db,
      record,
      deadline,
      () => check(record.target, "services.call"),
      () => {
        changed();
      },
      () => {
        running.delete(taskId);
        changed();
      },
      lease,
    );
    running.set(taskId, job);
    // Never capture the initiating view, its abort signal or its subscription.
    queueMicrotask(() => void job.run(count));
    return true;
  }
  function pendingAllowed(v: View) {
    current(v, "services.call");
    if (upgrades.has(v.target.installationId)) throw new TaskError("NOT_READY");
  }

  async function accept(v: View, call: Call, key: string, fingerprint: string) {
    const { target, origin, instanceId } = v;
    const signal = AbortSignal.any([v.signal, AbortSignal.timeout(60_000)]);
    if (call.target !== operation) throw new TaskError("UNSUPPORTED");
    const count = call.input.count;
    let committing = false;
    let lease: TaskLease | undefined;
    let transferred = false;
    try {
      pendingAllowed(v);
      if (
        (await abortable(
          deps.approveCall(target, call, signal, instanceId),
          signal,
        )) !== true
      )
        throw new TaskError("DENIED");
      pendingAllowed(v);
      const deadline = await abortable(deps.hold(target, signal), signal);
      pendingAllowed(v);
      live(signal);
      lease = deps.acquire?.(target, deadline);
      const pendingSignal = lease
        ? AbortSignal.any([signal, lease.signal])
        : signal;
      if (lease) {
        await abortable(lease.ready, pendingSignal);
        lease.check();
        pendingAllowed(v);
      }
      if (
        origin &&
        (await abortable(
          deps.verifyAnchor(origin, pendingSignal),
          pendingSignal,
        )) !== true
      )
        throw new TaskError("DENIED");
      const task: TaskRecord = Object.freeze({
        key,
        fingerprint,
        target,
        createdAt: Date.now(),
        snapshot: freezeSnapshot({ taskId: token(), state: "queued", seq: 1 }),
        ...(origin && policy.card(target)
          ? { anchor: checkedAnchor(origin) }
          : {}),
      });
      await db.create(
        task,
        pendingSignal,
        () => {
          live(pendingSignal);
          pendingAllowed(v);
          lease?.check();
          if (
            !Number.isSafeInteger(deadline) ||
            deadline <= Date.now() ||
            running.size >= 8
          )
            throw new TaskError("NOT_READY");
          committing = true;
        },
        () => {
          transferred = start(task, count, deadline, lease);
        },
      );
      if (!transferred) lease?.release();
      return task;
    } catch (error) {
      if (!transferred) lease?.release();
      // A confirmed pre-commit refusal can be reported; no receipt or a
      // storage fault is never evidence that a lost request was rejected.
      if (
        (!committing ||
          (error instanceof TaskError && error.code === "CANCELLED")) &&
        !identity.signal.aborted &&
        !broken &&
        !db.receipts.has(key)
      ) {
        await db.create(
          Object.freeze({ key, fingerprint, status: "not_accepted" }),
          identity.signal,
          () => {},
          () => {},
        );
      }
      if (committing && broken) throw new TaskError("DISCONNECTED");
      throw error instanceof TaskError ? error : new TaskError("NOT_READY");
    }
  }

  async function tag(parts: unknown[]) {
    try {
      return checkTag(await store.tag(JSON.stringify(parts)));
    } catch {
      throw new TaskError("NOT_READY");
    }
  }
  function requestKey(t: PackageTarget, id: string) {
    return tag([
      "request",
      identity.userId,
      identity.deviceScope,
      t.installationId,
      t.revisionId,
      operation,
      id,
    ]);
  }

  async function submit(v: View, raw: Call) {
    const { requestId, ...params } = raw;
    const parsed = pluginServiceCallSchema.safeParse(params);
    if (!parsed.success) throw new TaskError("INVALID_REQUEST");
    validId(requestId);
    if (parsed.data.target !== operation || !deps.squares)
      throw new TaskError("UNSUPPORTED");
    const input = Object.freeze(parsed.data.input);
    const call = Object.freeze({ target: operation, input, requestId });
    current(v, "services.call");
    const [key, fingerprint] = await Promise.all([
      requestKey(v.target, requestId),
      tag(["input", operation, input.count]),
    ]);
    current(v, "services.call");
    const old = db.receipts.get(key);
    const inflight = pending.get(key);
    if (old || inflight) {
      current(v, "tasks.observe");
      if ((old ?? inflight)?.fingerprint !== fingerprint)
        throw new TaskError("CONFLICT");
      if (old && "status" in old)
        throw new TaskError(
          old.status === "revoked" ? "ACCESS_REVOKED" : "CANCELLED",
        );
      const r = old ?? (await abortable(inflight!.ready, v.signal));
      return allowedTask(v, r.snapshot.taskId, "tasks.observe").snapshot;
    }
    if (v.resumeTaskId) throw new TaskError("DENIED");
    pendingAllowed(v);
    if (v.accepting) throw new TaskError("CONFLICT");
    if (pending.size >= 16 || db.receipts.size + pending.size >= receiptLimit)
      throw new TaskError("NOT_READY");
    v.accepting = key;
    const ready = Promise.resolve().then(() =>
      accept(v, call, key, fingerprint),
    );
    pending.set(key, {
      fingerprint,
      ready,
      installationId: v.target.installationId,
    });
    try {
      const record = await ready;
      current(v, "services.call");
      return record.snapshot;
    } finally {
      pending.delete(key);
      delete v.accepting;
      changed();
    }
  }

  async function stopTask(id: string) {
    const r = db.tasks.get(id);
    if (!r) throw new TaskError("DENIED");
    if (isTerminal(r.snapshot) || r.snapshot.state === "cancelling")
      return pluginTaskCancelResultSchema.parse(r.snapshot);
    const job = running.get(id);
    if (!job) throw new TaskError("NOT_READY");
    return job.cancel();
  }

  function bind(binding: ViewBinding): BoundTasks {
    const { instanceId, signal, origin, resumeTaskId } = binding;
    const target = checkedTarget(binding.target);
    live(signal);
    check(target);
    if (
      !/^[a-f0-9]{32}$/.test(instanceId) ||
      views.has(instanceId) ||
      views.size >= 32
    )
      throw new TaskError("STALE_CONTEXT");
    if (origin && issued.get(origin)?.aborted !== false)
      throw new TaskError("DENIED");
    const controller = new AbortController();
    function disconnect() {
      if (controller.signal.aborted) return;
      views.delete(instanceId);
      signal.removeEventListener("abort", disconnect);
      controller.abort();
    }
    const v: View = {
      target,
      signal: controller.signal,
      instanceId,
      origin,
      resumeTaskId,
      disconnect,
    };
    if (resumeTaskId !== undefined) {
      const r = allowedTask(v, resumeTaskId, "tasks.observe");
      if (
        origin &&
        (origin.messageId !== r.anchor?.messageId ||
          origin.conversationId !== r.anchor.conversationId ||
          policy.card(r.target)?.viewId !== target.viewId)
      )
        throw new TaskError("DENIED");
    }
    if (origin) {
      if (!check(target).sdk?.chatPanels.includes(target.viewId))
        throw new TaskError("DENIED");
      issued.delete(origin);
    }
    const approvals = new Map<string, Promise<boolean>>();
    views.set(instanceId, v);
    signal.addEventListener("abort", disconnect, { once: true });
    return {
      disconnect,
      call: (p) => submit(v, p),
      async lookup({ target: op, requestId }) {
        if (op !== operation) throw new TaskError("UNSUPPORTED");
        current(v, "tasks.observe");
        const key = await requestKey(target, validId(requestId));
        current(v, "tasks.observe");
        const value = db.receipts.get(key);
        if (!value) return { status: "unknown" };
        if ("status" in value) {
          if (value.status === "revoked") throw new TaskError("ACCESS_REVOKED");
          return { status: "not_accepted" };
        }
        return {
          status: "accepted",
          task: allowedTask(v, value.snapshot.taskId, "tasks.observe").snapshot,
        };
      },
      async get({ taskId }) {
        return allowedTask(v, taskId, "tasks.observe").snapshot;
      },
      subscribe: ({ taskId, after }, emit) =>
        delivery.subscribe(v, taskId, after, emit),
      async cancel({ taskId }) {
        const r = allowedTask(v, taskId, "tasks.cancel");
        if (!isTerminal(r.snapshot) && r.snapshot.state !== "cancelling") {
          if (!deps.approveCancel) throw new TaskError("DENIED");
          let approval = approvals.get(taskId);
          if (!approval) {
            const signal = AbortSignal.any([
              v.signal,
              AbortSignal.timeout(60_000),
            ]);
            approval = abortable(
              deps.approveCancel(target, taskId, signal, instanceId),
              signal,
            ).finally(() => approvals.delete(taskId));
            approvals.set(taskId, approval);
          }
          if ((await approval) !== true) throw new TaskError("DENIED");
          allowedTask(v, taskId, "tasks.cancel");
        }
        const s = await stopTask(taskId);
        allowedTask(v, taskId, "tasks.cancel");
        return s;
      },
      readResult: ({
        taskId,
        cursor,
        limit = PLUGIN_SDK_LIMITS.defaultPageSize,
      }) => delivery.read(v, taskId, cursor, limit),
    };
  }

  function projection(record: TaskRecord): TaskRow | undefined {
    const { target, snapshot } = record;
    if (blocked.has(target.installationId)) return;
    const panel = record.anchor && policy.card(target);
    const open = panel ?? target;
    if (!policy.allowed(open, "tasks.observe")) return;
    const prompt = running.get(snapshot.taskId)?.prompt();
    return Object.freeze({
      snapshot,
      operation,
      target: open,
      canOpen: true,
      canCancel:
        !isTerminal(snapshot) &&
        snapshot.state !== "cancelling" &&
        policy.allowed(open, "tasks.cancel"),
      canRead:
        snapshot.state === "succeeded" &&
        snapshot.result === "available" &&
        policy.allowed(open, "tasks.readResult"),
      ...(panel ? { anchor: record.anchor } : {}),
      ...(prompt &&
      snapshot.state === "waiting_user" &&
      policy.allowed(target, "services.call")
        ? { prompt }
        : {}),
    });
  }

  function list() {
    const next: TaskRow[] = [];
    for (const r of Array.from(db.tasks.values()).reverse()) {
      const row = projection(r);
      if (row) next.push(row);
    }
    if (
      next.length !== rows.length ||
      next.some((n, i) => {
        const p = rows[i];
        return (
          n.snapshot !== p.snapshot ||
          n.anchor !== p.anchor ||
          n.target.viewId !== p.target.viewId ||
          n.canRead !== p.canRead ||
          n.canCancel !== p.canCancel ||
          n.prompt !== p.prompt
        );
      })
    )
      rows = Object.freeze(next);
    return rows;
  }

  function row(id: string) {
    const record = db.tasks.get(id);
    const row = record && projection(record);
    if (!row) throw new TaskError("DENIED");
    return row;
  }

  function retire(installationId: string, version: number) {
    blocked.set(installationId, version);
    upgrades.get(installationId)?.abort();
    disconnectAll(installationId);
    for (const [id, record] of db.tasks)
      if (record.target.installationId === installationId) {
        running.get(id)?.finish();
        delivery.clear(id);
      }
    db.remove(installationId);
    changed();
  }

  function revoke(installationId: string) {
    if (identity.signal.aborted || !installationId) return;
    const item = deps
      .catalog()
      ?.list.find((i) => i.installationId === installationId);
    const known = [...db.tasks.values(), ...views.values()].find(
      (r) => r.target.installationId === installationId,
    );
    retire(
      installationId,
      item?.version ??
        known?.target.version ??
        blocked.get(installationId) ??
        0,
    );
  }

  function suspend() {
    suspended = true;
    issued = new WeakMap();
    disconnectAll();
    for (const job of running.values()) job.suspend();
    for (const upgrade of upgrades.values()) upgrade.abort();
    delivery.clear();
    changed();
  }

  async function refresh() {
    suspended = false;
    const data = policy.catalog();
    if (!data) return suspend();
    for (const view of views.values())
      if (!currentItem(data, view.target)) view.disconnect();
    for (const task of db.tasks.values()) {
      if (!currentItem(data, task.target)) {
        retire(task.target.installationId, task.target.version);
      } else running.get(task.snapshot.taskId)?.refresh();
    }
    // A remote upgrade may already have switched to a higher version. Retire
    // the old execution without permanently blocking its replacement.
    for (const [id, version] of blocked) {
      const item = data.list.find((i) => i.installationId === id);
      if (item?.enabled && item.version > version) blocked.delete(id);
    }
    changed();
    await db.settled();
  }

  function beginUpgrade(id: string, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const item = policy.catalog()?.list.find((i) => i.installationId === id);
      if (
        !item ||
        "binding" in item ||
        item.removing ||
        signal.aborted ||
        blocked.has(id) ||
        upgrades.has(id)
      )
        throw new TaskError("CONFLICT");
      const token = new AbortController();
      upgrades.set(id, token);
      const abort = AbortSignal.any([signal, token.signal, identity.signal]);
      function release() {
        observers.delete(wake);
        abort.removeEventListener("abort", cancel);
        if (upgrades.get(id) === token) upgrades.delete(id);
      }
      function cancel() {
        release();
        reject(new TaskError("CANCELLED"));
      }
      function wake() {
        if (abort.aborted) return cancel();
        if ([...pending.values()].some((p) => p.installationId === id)) return;
        for (const task of db.tasks.values())
          if (
            task.target.installationId === id &&
            running.has(task.snapshot.taskId)
          )
            return;
        observers.delete(wake);
        resolve(release);
      }
      abort.addEventListener("abort", cancel, { once: true });
      observers.add(wake);
      disconnectAll(id);
      wake();
    });
  }

  await refresh();
  return {
    anchor,
    bind,
    list,
    refresh,
    revoke,
    suspend,
    beginUpgrade,
    dispose,
    settled: db.settled,
    watch(changed) {
      observers.add(changed);
      return () => {
        observers.delete(changed);
      };
    },
    async decide(taskId, promptId, allow) {
      const current = row(taskId);
      const job = running.get(taskId);
      if (!job || current.prompt?.id !== promptId || typeof allow !== "boolean")
        throw new TaskError("DENIED");
      job.decide(promptId, allow);
    },
    async stop(taskId) {
      check(row(taskId).target, "tasks.cancel");
      const stopped = await stopTask(taskId);
      check(row(taskId).target, "tasks.cancel");
      return stopped;
    },
    async clearResult(taskId) {
      const { target, snapshot } = row(taskId);
      check(target, "tasks.readResult");
      if (snapshot.state !== "succeeded") throw new TaskError("NOT_READY");
      if (snapshot.result === "expired") return;
      await db.advance(
        taskId,
        { state: "succeeded", result: "expired" },
        undefined,
        () => check(target, "tasks.readResult"),
      );
      delivery.clear(taskId);
    },
  };
}

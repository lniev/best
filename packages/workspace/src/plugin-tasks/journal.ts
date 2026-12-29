import {
  canUpdatePluginTask,
  pluginTaskSnapshotSchema,
  type PluginTaskResultPage,
  type PluginTaskSnapshot,
} from "@best/contracts";
import { checkedTarget, sameScope } from "./access";
import {
  TaskError,
  type Anchor,
  type CommitHooks,
  type StoredTask,
  type TaskChange,
  type TaskIdentity,
  type TaskLease,
  type TaskRecord,
  type TaskStore,
} from "./types";

export const receiptLimit = 512;
export function isTerminal(s: PluginTaskSnapshot) {
  return (
    s.state === "cancelled" ||
    s.state === "interrupted" ||
    s.state === "failed" ||
    s.state === "succeeded"
  );
}

export function freezeSnapshot(snapshot: PluginTaskSnapshot) {
  if (snapshot.progress) Object.freeze(snapshot.progress);
  if (snapshot.state === "failed") Object.freeze(snapshot.error);
  return Object.freeze(snapshot);
}

export function checkedAnchor(a: Anchor) {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if (!uuid.test(a.conversationId) || !uuid.test(a.messageId))
    throw new TaskError("INVALID_REQUEST");
  return Object.freeze({
    conversationId: a.conversationId,
    messageId: a.messageId,
  });
}

export function checkTag(tag: string) {
  if (!/^[a-f0-9]{64}$/.test(tag)) throw new TaskError("NOT_READY");
  return tag;
}

// Pin the exact record before joining the writer queue. In particular, never
// spread caller-supplied properties into a change or a published receipt.
function initialTask(record: TaskRecord): TaskRecord {
  const { key, fingerprint, createdAt, anchor } = record;
  const snapshot = pluginTaskSnapshotSchema.parse(record.snapshot);
  if (
    typeof key !== "string" ||
    typeof fingerprint !== "string" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0 ||
    snapshot.state !== "queued" ||
    snapshot.seq !== 1 ||
    (anchor !== undefined &&
      (typeof anchor.conversationId !== "string" ||
        typeof anchor.messageId !== "string" ||
        Reflect.ownKeys(anchor).length !== 2))
  )
    throw new TaskError("INVALID_REQUEST");
  const value = Object.freeze({
    key: checkTag(key),
    fingerprint: checkTag(fingerprint),
    createdAt,
    target: checkedTarget(record.target),
    snapshot: freezeSnapshot(snapshot),
    ...(anchor ? { anchor: checkedAnchor(anchor) } : {}),
  });
  if (Reflect.ownKeys(record).some((key) => !Object.hasOwn(value, key)))
    throw new TaskError("INVALID_REQUEST");
  return value;
}

type ChangeOf<S> = S extends PluginTaskSnapshot
  ? Omit<S, "taskId" | "seq">
  : never;
export type Step = ChangeOf<PluginTaskSnapshot>;
export type Items = PluginTaskResultPage["items"];

// One ordered writer per exclusive host. No UI prompts or adapter work under
// the writer. An ambiguous failure poisons the session until a verified reload.
export function journal(
  store: TaskStore,
  who: TaskIdentity,
  changed: () => void,
  fault: () => void,
) {
  const receipts = new Map<string, StoredTask>();
  const tasks = new Map<string, TaskRecord>();
  const admissions = new Map<AbortController, string>();
  const writer = { ...who };
  let tail = Promise.resolve();
  let failed = false;

  function block() {
    if (failed) return;
    failed = true;
    fault();
  }

  function serial<T>(action: () => Promise<T>) {
    const result = tail.then(action);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  async function write(change: TaskChange, signal: AbortSignal) {
    if (signal.aborted) throw new TaskError("CANCELLED");
    if (failed && change.kind !== "purge" && change.kind !== "revoke")
      throw new TaskError("NOT_READY");
    try {
      if (!sameScope(who, store.scope)) throw new TaskError("STALE_CONTEXT");
      await store.commit(change, signal);
    } catch (e) {
      if (
        signal.aborted &&
        e instanceof DOMException &&
        e.name === "AbortError"
      )
        throw new TaskError("CANCELLED");
      failed = true;
      fault();
      throw new TaskError("NOT_READY");
    }
  }

  function remember(value: StoredTask) {
    receipts.set(value.key, value);
    if ("snapshot" in value) tasks.set(value.snapshot.taskId, value);
  }

  function advance(
    taskId: string,
    step: Step,
    items?: Items,
    guard?: () => void,
    lease?: TaskLease,
  ) {
    return serial(async () => {
      const previous = tasks.get(taskId);
      if (!previous) throw new TaskError("ACCESS_REVOKED");
      guard?.();
      const { seq, progress } = previous.snapshot;
      const next = pluginTaskSnapshotSchema.safeParse({
        taskId,
        seq: seq + 1,
        ...(progress ? { progress } : {}),
        ...step,
      });
      if (!next.success || !canUpdatePluginTask(previous.snapshot, next.data))
        throw new TaskError("CONFLICT");
      const value = Object.freeze({
        ...previous,
        snapshot: freezeSnapshot(next.data),
      });
      await write(
        {
          kind: "update",
          value,
          expectedSeq: seq,
          ...(items ? { items } : {}),
        },
        lease ? AbortSignal.any([who.signal, lease.signal]) : who.signal,
      );
      // Revocation during I/O erases the in-memory row synchronously and
      // queues the persistent cleanup after this write.
      if (tasks.get(taskId) !== previous) throw new TaskError("ACCESS_REVOKED");
      // A durable success can win a race with abort. Respect that terminal
      // state, but retire its result before publishing if the proof was lost.
      if (lease && next.data.state === "succeeded") {
        try {
          lease.check();
        } catch {
          const expired = Object.freeze({
            ...value,
            snapshot: freezeSnapshot({
              ...next.data,
              result: "expired",
              seq: next.data.seq + 1,
            }),
          });
          await write(
            { kind: "update", value: expired, expectedSeq: next.data.seq },
            who.signal,
          );
          if (tasks.get(taskId) !== previous)
            throw new TaskError("ACCESS_REVOKED");
          remember(expired);
          changed();
          return expired.snapshot;
        }
      }
      remember(value);
      changed();
      return value.snapshot;
    });
  }

  async function load() {
    if (
      !sameScope(who, store.scope) ||
      !who.deviceScope ||
      !who.loginScope ||
      who.signal.aborted
    )
      throw new TaskError("STALE_CONTEXT");
    const values = await store.load();
    if (who.signal.aborted || values.length > receiptLimit)
      throw new TaskError("NOT_READY");
    const ordered = [...values].sort(
      (a, b) =>
        ("createdAt" in a ? a.createdAt : 0) -
        ("createdAt" in b ? b.createdAt : 0),
    );
    for (const value of ordered) {
      if (receipts.has(checkTag(value.key))) throw new TaskError("CONFLICT");
      checkTag(value.fingerprint);
      if ("status" in value) {
        if (value.status !== "revoked" && value.status !== "not_accepted")
          throw new TaskError("NOT_READY");
        remember(Object.freeze({ ...value }));
        continue;
      }
      const target = checkedTarget(value.target);
      const snapshot = pluginTaskSnapshotSchema.parse(value.snapshot);
      if (
        target.userId !== who.userId ||
        tasks.has(snapshot.taskId) ||
        !Number.isSafeInteger(value.createdAt) ||
        (snapshot.state === "succeeded" && !snapshot.progress)
      )
        throw new TaskError("NOT_READY");
      remember(
        Object.freeze({
          key: value.key,
          fingerprint: value.fingerprint,
          target,
          createdAt: value.createdAt,
          snapshot: freezeSnapshot(snapshot),
          ...(value.anchor ? { anchor: checkedAnchor(value.anchor) } : {}),
        }),
      );
    }
    // The platform has proved that no previous execution owner remains.
    for (const { snapshot } of tasks.values())
      if (!isTerminal(snapshot))
        await advance(snapshot.taskId, { state: "interrupted" });
  }

  function create(
    value: StoredTask,
    signal: AbortSignal,
    before: () => void,
    accepted: () => void,
  ) {
    return serial(async () => {
      before();
      if (receipts.size >= receiptLimit) throw new TaskError("NOT_READY");
      if (receipts.has(value.key)) throw new TaskError("CONFLICT");
      await write({ kind: "create", value }, signal);
      if (who.signal.aborted) return;
      remember(value);
      accepted();
      changed();
    });
  }

  async function createAdmission(
    record: TaskRecord,
    signal: AbortSignal,
    hooks: CommitHooks,
  ): Promise<void | { rolledBack: TaskError }> {
    let value: TaskRecord;
    try {
      value = initialTask(record);
    } catch (error) {
      return {
        rolledBack:
          error instanceof TaskError ? error : new TaskError("INVALID_REQUEST"),
      };
    }
    const withdrawal = new AbortController();
    const active = AbortSignal.any([signal, who.signal, withdrawal.signal]);
    admissions.set(withdrawal, value.target.installationId);

    function check(published = false) {
      if (failed) throw new TaskError("NOT_READY");
      if (withdrawal.signal.aborted) throw new TaskError("ACCESS_REVOKED");
      if (writer.signal.aborted || (!published && active.aborted))
        throw new TaskError("CANCELLED");
      if (
        !who.loginScope ||
        !who.deviceScope ||
        !sameScope(writer, who) ||
        !sameScope(writer, store.scope) ||
        writer.signal !== who.signal ||
        value.target.userId !== who.userId
      )
        throw new TaskError("STALE_CONTEXT");
      if (receipts.has(value.key) || tasks.has(value.snapshot.taskId))
        throw new TaskError("CONFLICT");
      if (receipts.size >= receiptLimit) throw new TaskError("NOT_READY");
    }

    return serial(async () => {
      if (failed) throw new TaskError("NOT_READY");
      if (!store.commitAdmission)
        return { rolledBack: new TaskError("UNSUPPORTED") };
      try {
        check();
      } catch (error) {
        return {
          rolledBack:
            error instanceof TaskError ? error : new TaskError("NOT_READY"),
        };
      }

      let started = false;
      let armed = false;
      let committed = false;
      let settled = false;
      try {
        const result = await store.commitAdmission(value, active, {
          beforeCommit() {
            if (started || committed || settled)
              throw new TaskError("CONFLICT");
            started = true;
            check();
            // An acknowledgement after yielding is not a synchronous handoff.
            queueMicrotask(() => {
              armed = false;
            });
            hooks.beforeCommit();
            check();
            armed = true;
          },
          committed() {
            if (settled || committed) return;
            committed = true;
            if (!armed || active.aborted) return block();
            try {
              hooks.committed();
            } catch {
              block();
            }
          },
        });
        settled = true;
        if (
          !committed &&
          result?.rolledBack instanceof TaskError &&
          Reflect.ownKeys(result).length === 1
        )
          return { rolledBack: result.rolledBack };
        if (!committed || result !== undefined)
          throw new TaskError("NOT_READY");
        check(true);
        remember(value);
        changed();
      } catch {
        settled = true;
        block();
        throw new TaskError("NOT_READY");
      }
    }).finally(() => admissions.delete(withdrawal));
  }

  function remove(installationId?: string) {
    function forget() {
      if (!installationId) {
        receipts.clear();
        tasks.clear();
        return;
      }
      for (const [id, r] of tasks)
        if (r.target.installationId === installationId) {
          tasks.delete(id);
          remember({
            status: "revoked",
            key: r.key,
            fingerprint: r.fingerprint,
          });
        }
    }
    forget();
    for (const [withdrawal, id] of admissions)
      if (!installationId || installationId === id) withdrawal.abort();
    void serial(async () => {
      forget();
      await write(
        installationId ? { kind: "revoke", installationId } : { kind: "purge" },
        new AbortController().signal,
      );
    }).catch(() => {
      /* settled reports cleanup failure */
    });
  }

  return {
    receipts,
    tasks,
    load,
    advance,
    create,
    createAdmission,
    block,
    remove,
    async settled() {
      await tail;
      if (failed) throw new TaskError("NOT_READY");
    },
  };
}

import { PLUGIN_SDK_LIMITS } from "@best/contracts";
import type {
  StoredTask,
  TaskChange,
  TaskScope,
  TaskStore,
} from "@best/workspace/plugin-tasks";
import {
  erase,
  persist,
  sameRevision,
  transact,
  type Header,
} from "./database";
import { check, unavailable, type Protection } from "./protection";
import {
  maxRecords,
  plan,
  restore,
  resultName,
  validateItems,
} from "./records";

export function taskStore(
  db: IDBDatabase,
  scope: TaskScope,
  keys: Protection,
  current: () => TaskScope | null,
  changed: () => void,
) {
  let rows = new Map<string, StoredTask>();
  let head: Header | undefined;
  let tail = Promise.resolve();
  let failed = false;
  let closed = false;

  function serial<T>(run: () => Promise<T>) {
    const result = tail.then(run);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function live() {
    check(!failed && !closed && current());
  }

  async function commit(change: TaskChange, signal: AbortSignal) {
    check(!closed);
    signal.throwIfAborted();
    if (change.kind === "purge") {
      await erase(db, scope.loginScope, scope.deviceScope);
      rows.clear();
      head = undefined;
      return;
    }
    // A queued installation revocation still owns cleanup during release.
    const cleanup = change.kind === "revoke";
    if (!cleanup) live();
    const previous = head;
    check(previous);
    const next = plan(rows, change, scope.userId);
    const revision = crypto.randomUUID();
    const [journal, body] = await Promise.all([
      keys.disk.seal(revision, Array.from(next.rows.values())),
      next.write &&
        keys.disk.seal(resultName(next.write.row), next.write.items),
    ]);
    const updated = { ...previous, revision, journal };
    signal.throwIfAborted();
    await transact(db, "readwrite", signal, (store, stored) => {
      if (!cleanup) live();
      sameRevision(stored, previous);
      for (const key of next.remove) store.delete(key);
      if (next.write) store.add(body, next.write.row.key);
      persist(store, updated);
      return () => undefined;
    });
    // IDB complete wins even if the initiating view disconnected meanwhile.
    head = updated;
    rows = next.rows;
    changed();
  }

  const store: TaskStore = {
    scope,
    async tag(value) {
      live();
      const tag = await keys.tag(value);
      live();
      return tag;
    },
    load() {
      return serial(async () => {
        live();
        check(!head);
        const { stored, ids } = await transact(
          db,
          "readonly",
          new AbortController().signal,
          (table, entry) => {
            const keys = table.getAllKeys(undefined, maxRecords + 2);
            return () => ({ stored: entry, ids: new Set(keys.result) });
          },
        );
        check(
          stored &&
            stored.login === scope.loginScope &&
            stored.device === scope.deviceScope,
        );
        const restored = restore(
          await keys.disk.open(stored.revision, stored.journal),
          scope.userId,
        );
        for (const row of restored.values()) {
          if (
            "snapshot" in row &&
            row.snapshot.state === "succeeded" &&
            row.snapshot.result === "available"
          ) {
            check(ids.delete(row.key));
          }
        }
        // The journal itself is the only non-result key.
        check(ids.size === 1);
        live();
        head = stored;
        rows = restored;
        return structuredClone(Array.from(rows.values()));
      });
    },
    commit(raw, signal) {
      const change = structuredClone(raw);
      return serial(async () => {
        try {
          await commit(change, signal);
        } catch (error) {
          if (
            signal.aborted &&
            error instanceof DOMException &&
            error.name === "AbortError"
          )
            throw error;
          failed = true;
          unavailable();
        }
      });
    },
    read(taskId, offset, limit) {
      return serial(async () => {
        live();
        const expected = head;
        check(
          expected &&
            Number.isSafeInteger(offset) &&
            offset >= 0 &&
            Number.isSafeInteger(limit) &&
            limit > 0 &&
            limit <= PLUGIN_SDK_LIMITS.pageSize,
        );
        const row = Array.from(rows.values()).find(
          (v) => "snapshot" in v && v.snapshot.taskId === taskId,
        );
        check(
          row &&
            "snapshot" in row &&
            row.snapshot.state === "succeeded" &&
            row.snapshot.result === "available" &&
            row.snapshot.progress &&
            offset < row.snapshot.progress.total,
        );
        const body = await transact(
          db,
          "readonly",
          new AbortController().signal,
          (table, stored) => {
            sameRevision(stored, expected);
            const request = table.get(row.key);
            return () => request.result;
          },
        );
        const items = validateItems(
          await keys.disk.open(resultName(row), body),
          row,
        );
        live();
        return items.slice(offset, offset + limit);
      });
    },
  };
  return {
    store,
    async finish() {
      await tail;
      closed = true;
      rows.clear();
      head = undefined;
    },
  };
}

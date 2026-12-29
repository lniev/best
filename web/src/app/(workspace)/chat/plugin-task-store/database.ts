import { z } from "zod";
import { check, unavailable, protection, type Login } from "./protection";

const database = "best:web:plugin-tasks:v1";
const table = "tasks";
const header = "journal";
const meta = z.strictObject({
  login: z.string().regex(/^[a-f0-9]{64}$/),
  device: z.uuidv4(),
  revision: z.uuidv4(),
  journal: z.unknown(),
});

export type Header = z.infer<typeof meta>;

export function connect() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open(database, 1);
    request.onblocked = request.onerror = () => {
      blocked = true;
      reject(new Error("任务库不可用"));
    };
    request.onupgradeneeded = () => request.result.createObjectStore(table);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

// No awaits inside a transaction. Finish encryption and validation first,
// then check the exact journal generation and publish both changes together.
export function transact<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  signal: AbortSignal,
  run: (store: IDBObjectStore, head: Header | undefined) => () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const tx = db.transaction(table, mode, { durability: "strict" });
    let result: () => T;
    let cancelled = false;
    const abort = () => {
      try {
        tx.abort();
        cancelled = true;
      } catch {
        /* commit point already passed */
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    tx.onabort = () => {
      signal.removeEventListener("abort", abort);
      reject(
        cancelled
          ? new DOMException("已取消", "AbortError")
          : new Error("任务事务失败"),
      );
    };
    tx.oncomplete = () => {
      signal.removeEventListener("abort", abort);
      resolve(result());
    };
    const store = tx.objectStore(table);
    const request = store.get(header);
    request.onsuccess = () => {
      try {
        result = run(
          store,
          request.result === undefined ? undefined : meta.parse(request.result),
        );
      } catch {
        tx.abort();
      }
    };
  });
}

export function sameRevision(current: Header | undefined, expected: Header) {
  check(
    current &&
      current.device === expected.device &&
      current.login === expected.login &&
      current.revision === expected.revision,
  );
}

export function persist(store: IDBObjectStore, head: Header) {
  store.put(head, header);
}

// Serialize initialization separately from execution. A peer can join while
// another tab owns the execution lock, but never resets that login's journal.
export function initialize(db: IDBDatabase, login: Login, signal: AbortSignal) {
  return navigator.locks.request(database + ":setup", { signal }, async () => {
    check(login.current());
    const previous = await transact(
      db,
      "readonly",
      signal,
      (_, head) => () => head,
    );
    const matching = previous?.login === login.loginScope;
    const device = matching ? previous.device : crypto.randomUUID();
    const keys = await protection(login, device);
    check(login.current());
    const marker = JSON.stringify([login.loginScope, device]);
    const seen = localStorage.getItem(database);
    // Do not treat a missing IndexedDB journal as permission to repeat calls
    // if this browser still remembers opening that login's partition.
    if (
      seen !== null &&
      JSON.parse(seen)?.[0] === login.loginScope &&
      seen !== marker
    )
      unavailable();
    if (!matching) {
      const revision = crypto.randomUUID();
      const journal = await keys.disk.seal(revision, []);
      const initial = { device, revision, login: login.loginScope, journal };
      await transact(db, "readwrite", signal, (store, head) => {
        check(login.current() && previous?.revision === head?.revision);
        store.clear();
        persist(store, initial);
        return () => undefined;
      });
    }
    check(login.current());
    if (seen !== marker) localStorage.setItem(database, marker);
    return { device, keys };
  });
}

export async function erase(db: IDBDatabase, login: string, device: string) {
  await navigator.locks.request(database + ":setup", async () => {
    await transact(
      db,
      "readwrite",
      new AbortController().signal,
      (store, head) => {
        if (head?.login === login && head.device === device) store.clear();
        return () => undefined;
      },
    );
    if (localStorage.getItem(database) === JSON.stringify([login, device]))
      localStorage.removeItem(database);
  });
}

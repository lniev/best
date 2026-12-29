import { createHmac } from "node:crypto";
import {
  pluginCatalogSnapshotSchema,
  PLUGIN_SQUARES_TARGET as operation,
  type PluginTaskSnapshot,
  type PluginTaskResultPage,
} from "@best/contracts";
import {
  createSquaresAdapter,
  createTaskHost,
  type HostDependencies,
  type StoredTask,
  type TaskChange,
  type TaskStore,
  type TaskHost,
  type TaskScope,
  type ViewBinding,
} from "../../../src/plugin-tasks";

export function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

export const scope = {
  userId: 101,
  deviceScope: "first-device",
  loginScope: "first-login",
};
const installationId = crypto.randomUUID();
export const target = Object.freeze({
  userId: scope.userId,
  installationId,
  version: 1,
  revisionId: crypto.randomUUID(),
  packageDigest: "a".repeat(64),
  viewId: "main",
});
export const call = {
  target: operation,
  input: { count: 16 },
  requestId: "call-1",
} as const;
export const anchor = {
  messageId: crypto.randomUUID(),
  conversationId: crypto.randomUUID(),
};

export function catalog() {
  return pluginCatalogSnapshotSchema.parse({
    userId: scope.userId,
    catalogVersion: 2,
    pinsVersion: 1,
    pinnedIds: [],
    list: [
      {
        installationId,
        enabled: true,
        version: 1,
        revisionId: target.revisionId,
        packageDigest: target.packageDigest,
        name: "示例",
        icon: null,
        source: "directory",
        pluginId: "example",
        kind: "hybrid",
        packageVersion: "1.0.0",
        removing: false,
        openViews: ["main"],
        sidebarView: "main",
        unsupported: [],
        sdk: {
          sdkMajor: 1,
          views: ["main", "panel", "observer"],
          chatPanels: ["panel", "observer"],
          taskCards: [
            { target: operation, view: "progress", openView: "panel" },
          ],
        },
        requestedPermissions: ["main", "panel"]
          .flatMap((view) =>
            [
              "services.call",
              "tasks.observe",
              "tasks.cancel",
              "tasks.readResult",
            ].map(
              (action) =>
                ({ view, action, target: operation }) as {
                  view: string;
                  action: string;
                  target: string;
                },
            ),
          )
          .concat([
            { view: "observer", action: "tasks.observe", target: operation },
            { view: "progress", action: "views.open", target: "panel" },
          ]),
      },
    ],
  });
}

// Test-only transactional fixture. Simulates an exclusive platform writer.
export function storage(owner: TaskScope = scope) {
  const records = new Map<string, StoredTask>();
  const items = new Map<string, PluginTaskResultPage["items"]>();
  const changes: TaskChange[] = [];
  const store: TaskStore = {
    scope: owner,
    async tag(text) {
      return createHmac("sha256", "isolated").update(text).digest("hex");
    },
    async load() {
      return structuredClone([...records.values()]);
    },
    async commit(change, signal) {
      signal.throwIfAborted();
      changes.push(structuredClone(change));
      if (change.kind === "purge") {
        records.clear();
        items.clear();
        return;
      }
      if (change.kind === "revoke") {
        for (const [key, r] of records)
          if (
            "snapshot" in r &&
            r.target.installationId === change.installationId
          ) {
            records.set(key, {
              key,
              fingerprint: r.fingerprint,
              status: "revoked",
            });
            items.delete(r.snapshot.taskId);
          }
        return;
      }
      const previous = records.get(change.value.key);
      if (change.kind === "create") {
        if (previous) throw new Error("duplicate");
      } else {
        if (
          !previous ||
          !("snapshot" in previous) ||
          previous.snapshot.seq !== change.expectedSeq
        )
          throw new Error("conflict");
        const { snapshot } = change.value;
        if (change.items)
          items.set(snapshot.taskId, structuredClone(change.items));
        if (snapshot.state === "succeeded" && snapshot.result === "expired")
          items.delete(snapshot.taskId);
      }
      records.set(change.value.key, structuredClone(change.value));
    },
    async read(id, offset, limit) {
      return structuredClone(
        items.get(id)?.slice(offset, offset + limit) ?? [],
      );
    },
  };
  return { store, records, items, changes };
}

export function binding(partial: Partial<ViewBinding> = {}) {
  return {
    target,
    instanceId: crypto.randomUUID().replaceAll("-", ""),
    signal: new AbortController().signal,
    ...partial,
  };
}
export function fixture(patch: Partial<HostDependencies> = {}) {
  const login = new AbortController();
  const data = catalog();
  const tables = storage();
  const deps: HostDependencies = {
    identity: { ...scope, signal: login.signal },
    catalog: () => data,
    verifiedAt: Date.now,
    authorize: () => true,
    async verifyAnchor(a) {
      return (
        a.messageId === anchor.messageId &&
        a.conversationId === anchor.conversationId
      );
    },
    approveCall: async () => true,
    approveCancel: async () => true,
    hold: async () => Date.now() + 15000,
    squares: createSquaresAdapter(),
    ...patch,
  };
  return {
    ...tables,
    login,
    deps,
    data,
    open: () => createTaskHost(deps, tables.store),
  };
}

export function waitFor(
  host: TaskHost,
  state: PluginTaskSnapshot["state"],
  id?: string,
) {
  return new Promise<PluginTaskSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      detach();
      reject(new Error("Missing " + state));
    }, 2000);
    const detach = host.watch(check);
    function check() {
      const row = host
        .list()
        .find(
          (r) =>
            r.snapshot.state === state && (!id || r.snapshot.taskId === id),
        );
      if (row) {
        clearTimeout(timer);
        detach();
        resolve(row.snapshot);
      }
    }
    check();
  });
}

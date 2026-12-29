import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import {
  pluginCatalogSnapshotSchema,
  pluginPackageSummary,
  validatePluginPackage,
  PLUGIN_SQUARES_TARGET as operation,
  type PluginSdkResponse,
  type PluginTaskResultPage,
} from "@best/contracts";
import {
  createPluginRuntime,
  type Link,
  type PackageTarget,
} from "../../../src/plugin-runtime";
import {
  createSquaresAdapter,
  type TaskStore,
  type StoredTask,
  type TaskScope,
} from "../../../src/plugin-tasks";
import {
  createPluginTaskHost,
  type PluginTaskApproval,
  type PluginTaskHostOptions,
  type PluginTaskHost,
  type PluginTaskIntent,
  type PluginTaskPlatform,
  type PluginTaskView,
  type PluginTaskRow,
} from "../../../src/plugin-task-host";

export function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
export const signal = new AbortController().signal;
export const anchor = {
  conversationId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
};
const scope = { userId: 37, loginScope: "login-a", deviceScope: "device-a" };
export const call = { target: operation, input: { count: 47 } };

// Only the store, identity and UI interactions are simulated. A real
// manifest, runtime proof, challenge and channel drive the actual kernel.
function storage() {
  const key = randomBytes(32);
  const records = new Map<string, StoredTask>();
  const results = new Map<string, PluginTaskResultPage["items"]>();
  const store: TaskStore = {
    scope,
    async tag(value) {
      return createHmac("sha256", key).update(value).digest("hex");
    },
    async load() {
      return structuredClone([...records.values()]);
    },
    async commit(change, s) {
      s.throwIfAborted();
      if (change.kind === "purge") {
        records.clear();
        results.clear();
        return;
      }
      if (change.kind === "revoke") {
        for (const [key, r] of records)
          if (
            "snapshot" in r &&
            r.target.installationId === change.installationId
          ) {
            results.delete(r.snapshot.taskId);
            records.set(key, {
              key,
              fingerprint: r.fingerprint,
              status: "revoked",
            });
          }
        return;
      }
      const { value } = change;
      if (change.kind === "create") assert(!records.has(value.key));
      else {
        const previous = records.get(value.key);
        assert(
          previous &&
            "snapshot" in previous &&
            previous.snapshot.seq === change.expectedSeq,
        );
        const { snapshot } = change.value;
        if (change.items)
          results.set(snapshot.taskId, structuredClone(change.items));
        if (snapshot.state === "succeeded" && snapshot.result === "expired")
          results.delete(snapshot.taskId);
      }
      records.set(value.key, structuredClone(value));
    },
    async read(id, start, limit) {
      return structuredClone(
        results.get(id)?.slice(start, start + limit) ?? [],
      );
    },
  };
  return { store, records, results };
}

async function bundle() {
  const manifest = {
    schemaVersion: 1,
    id: "task-test",
    name: "工作台测试",
    packageVersion: "1.0.0",
    sdkMajor: 1,
    hostedOperations: [{ target: operation, progressView: "progress" }],
    entrypoints: {
      sidebar: { view: "main" },
      chat: { cards: ["progress"], panels: ["main", "panel"] },
    },
    views: [
      ...["main", "panel"].map((id) => ({
        id,
        surface: "workspace",
        kind: "page",
        source: { type: "bundle", path: "ui/" + id + ".html" },
      })),
      {
        id: "progress",
        surface: "message",
        kind: "declarative",
        component: "taskCard",
        openView: "panel",
      },
    ],
    permissions: [
      ...["main", "panel"].flatMap((view) =>
        [
          "services.call",
          "tasks.observe",
          "tasks.readResult",
          "tasks.cancel",
        ].map((action) => ({ view, action, target: operation })),
      ),
      ...["progress", "main"].map((view) => ({
        view,
        action: "views.open",
        target: "panel",
      })),
    ],
  };
  const files = Object.entries({
    "plugin.json": JSON.stringify(manifest),
    "ui/main.html": "<p>main</p>",
    "ui/panel.html": "<p>panel</p>",
  }).map(([path, text]) => ({
    kind: "file" as const,
    path,
    bytes: Buffer.from(text),
  }));
  const pack = await validatePluginPackage(files);
  const item = {
    ...pluginPackageSummary(pack),
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    enabled: true,
    version: 2,
    icon: null,
    source: "directory",
    removing: false,
    packageDigest: pack.digest,
    pluginId: manifest.id,
    packageVersion: manifest.packageVersion,
  };
  const data = pluginCatalogSnapshotSchema.parse({
    userId: scope.userId,
    pinsVersion: 1,
    catalogVersion: 4,
    pinnedIds: [],
    list: [item],
  });
  const target = {
    installationId: item.installationId,
    revisionId: item.revisionId,
    packageDigest: item.packageDigest,
    version: item.version,
    userId: scope.userId,
    viewId: "main",
  };
  return {
    data,
    target,
    files: files.map(({ path, bytes }) => ({
      path,
      base64: bytes.toString("base64"),
    })),
  };
}

export async function fixture(
  t: TestContext,
  patch: Partial<PluginTaskHostOptions> = {},
) {
  const { data, target, files } = await bundle();
  const db = storage();
  const approvals: PluginTaskApproval[] = [];
  const opened: PackageTarget[] = [];
  const state = {
    at: Date.now(),
    current: scope as TaskScope | null,
    active: true,
    history: true,
    executions: 0,
  };
  const adapter = createSquaresAdapter({ batchSize: 4 });
  async function start() {
    const login = new AbortController();
    const options: PluginTaskHostOptions = {
      identity: { ...scope, signal: login.signal },
      current: () => state.current,
      catalog: () => data,
      verifiedAt: () => state.at,
      authorize: () => true,
      verifyAnchor: async (a) =>
        state.history &&
        a.conversationId === anchor.conversationId &&
        a.messageId === anchor.messageId,
      approve: async (a) => {
        approvals.push(a);
        return true;
      },
      hold: async () => Number.MAX_SAFE_INTEGER,
      renew: async ({ userId, installationId, revisionId, version }) => ({
        userId,
        installationId,
        revisionId,
        version,
        leaseMs: 15000,
      }),
      squares: async (n, e) => {
        state.executions++;
        return adapter(n, e);
      },
      ...patch,
    };
    const host = await createPluginTaskHost(options, db.store);
    t.after(async () => {
      if (!login.signal.aborted) host.dispose();
      await host.settled();
    });
    return { host, login, options };
  }
  const { host, login, options } = await start();
  const sidebar = { kind: "sidebar", target } as const;
  const chat = { kind: "chat", target, anchor } as const;
  async function connect(intent: PluginTaskIntent = sidebar, owner = host) {
    return attach(await owner.prepare(intent, signal));
  }
  async function attach(view: PluginTaskView) {
    const runtime = await createPluginRuntime({
      target: view.target,
      resources: { ...view.target, files },
      signal: view.signal,
    });
    const platform: PluginTaskPlatform = {
      current: () => state.active,
      context: () => ({
        locale: "zh-CN",
        theme: "light",
        platform: "web",
        taskId: "untrusted",
      }),
      openView: async (next) => {
        opened.push(next);
        return true;
      },
      onStatus: (status) => statuses.push(status),
    };
    const statuses: string[] = [];
    const frames: Parameters<Link["send"]>[0][] = [];
    let receive!: (q: unknown) => void;
    let lost!: () => void;
    const pending = new Map<string, (v: PluginSdkResponse) => void>();
    const link: Link = {
      send(frame) {
        frames.push(frame);
        if ("requestId" in frame) pending.get(frame.requestId)?.(frame);
      },
      listen(onRequest, onLost) {
        receive = onRequest;
        lost = onLost;
        return () => {};
      },
      close() {},
    };
    view.attach(runtime, link, platform);
    receive("best-package:" + runtime.instanceId + ":ready");
    const challenge = frames[0];
    assert(challenge && "challenge" in challenge);
    async function send(
      method: string,
      params: unknown = {},
      requestId: string = crypto.randomUUID(),
    ) {
      const answer = deferred<PluginSdkResponse>();
      pending.set(requestId, answer.resolve);
      const timer = setTimeout(
        () =>
          answer.resolve({
            requestId,
            ok: false,
            error: { code: "TIMEOUT", message: "test timeout" },
          }),
        2000,
      );
      try {
        receive({ method, requestId, params });
        const reply = await answer.promise;
        assert(reply.ok || reply.error.code !== "TIMEOUT");
        return reply;
      } finally {
        clearTimeout(timer);
        pending.delete(requestId);
      }
    }
    assert((await send("connect", { sdkMajor: 1, ...challenge })).ok);
    assert.deepEqual(statuses, ["ready"]);
    return {
      send,
      receive,
      lost,
      frames,
      view,
      platform,
      runtime,
      link,
      statuses,
    };
  }
  return {
    ...db,
    host,
    options,
    login,
    data,
    target,
    files,
    opened,
    state,
    approvals,
    start,
    sidebar,
    chat,
    connect,
    attach,
  };
}

export async function until(
  host: PluginTaskHost,
  state: PluginTaskRow["state"],
  id?: string,
) {
  const ready = deferred<PluginTaskRow>();
  const check = () => {
    const row = host
      .list()
      .find((r) => r.state === state && (!id || r.taskId === id));
    if (row) ready.resolve(row);
  };
  const detach = host.watch(check);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    check();
    return await Promise.race([
      ready.promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("missing " + state)), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    detach();
  }
}

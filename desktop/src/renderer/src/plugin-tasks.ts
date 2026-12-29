import type {
  PluginTaskIntent,
  PluginTaskRow,
  WorkspaceTaskBinding,
  WorkspaceTasks,
} from "@best/workspace";
import type { PluginTaskTarget } from "@best/contracts";
import type { OpenIntent, TaskBridge, TaskRequest, TaskSnapshot } from "../../shared/plugin-tasks";

function project(intent: PluginTaskIntent): OpenIntent {
  if ("taskId" in intent)
    return intent.kind === "list"
      ? { kind: "list", taskId: intent.taskId }
      : { kind: "card", taskId: intent.taskId, anchor: intent.anchor };
  const { installationId, revisionId, version, viewId, packageDigest } = intent.target;
  const target = { installationId, revisionId, version, viewId, packageDigest };
  return intent.kind === "chat"
    ? { kind: "chat", target, anchor: intent.anchor }
    : { kind: "sidebar", target };
}

export function bindTasks({ signal }: WorkspaceTaskBinding): WorkspaceTasks {
  const bridge = (window as Window & { bestPluginTasks?: TaskBridge }).bestPluginTasks;
  let hostedTargets: readonly PluginTaskTarget[] = [];
  let rows: readonly PluginTaskRow[] = [];
  const listeners = new Set<() => void>();
  let verified = false;
  let version = 0;
  let latest = 0;
  const unavailable = () => new Error("本机任务存储不可用");

  function publish(value: TaskSnapshot) {
    hostedTargets = value.targets;
    if (JSON.stringify(rows) === JSON.stringify(value.rows)) return;
    rows = value.rows;
    for (const notify of listeners) notify();
  }

  async function run(message: TaskRequest, outer: AbortSignal, key = crypto.randomUUID()) {
    const life = AbortSignal.any([outer, signal]);
    if (!bridge || life.aborted || (!verified && message.kind !== "verified")) throw unavailable();
    const cancel = () => bridge.cancel(key);
    const epoch = version;
    life.addEventListener("abort", cancel, { once: true });
    try {
      const reply = await bridge.request(key, message);
      if (life.aborted || epoch !== version || !reply) throw unavailable();
      return reply;
    } catch {
      cancel();
      throw unavailable();
    } finally {
      life.removeEventListener("abort", cancel);
    }
  }

  async function update(kind: "verified" | "list") {
    const check = ++latest;
    const value = await run({ kind }, signal).catch((error: unknown) => {
      if (kind === "list" && check === latest) clear();
      throw error;
    });
    if (check !== latest) return;
    if (value === true || !("rows" in value)) throw unavailable();
    verified = true;
    publish(value);
  }
  function clear() {
    verified = false;
    version++;
    latest++;
    publish({ rows: [], targets: [] });
  }
  const detach = signal.aborted
    ? undefined
    : bridge?.watch(() => {
        if (!verified || signal.aborted) return;
        void update("list").catch(() => {});
      });
  signal.addEventListener(
    "abort",
    () => {
      detach?.();
      listeners.clear();
      clear();
    },
    { once: true },
  );

  return {
    get hostedTargets() {
      return hostedTargets;
    },
    list: () => rows,
    watch(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    verified: () => update("verified"),
    suspend() {
      clear();
      if (!signal.aborted) bridge?.suspend();
    },
    revoke(id) {
      if (!signal.aborted) bridge?.revoke(id);
      latest++;
      publish({ rows: rows.filter((row) => row.installationId !== id), targets: hostedTargets });
    },
    async cards(anchor, life) {
      const result = await run({ kind: "cards", anchor }, life);
      if (!Array.isArray(result)) throw unavailable();
      return result;
    },
    async command(action, life) {
      if ((await run({ kind: "command", action }, life)) !== true) throw unavailable();
    },
    async readResult(query, life) {
      const page = await run({ kind: "result", query }, life);
      if (page === true || !("items" in page)) throw unavailable();
      return page;
    },
    async beginUpgrade(installationId, outer) {
      const key = crypto.randomUUID();
      const life = AbortSignal.any([signal, outer]);
      if ((await run({ kind: "upgrade", installationId }, life, key)) !== true) throw unavailable();
      const release = () => {
        life.removeEventListener("abort", release);
        bridge?.cancel(key);
      };
      if (life.aborted) {
        release();
        throw unavailable();
      }
      life.addEventListener("abort", release, { once: true });
      return release;
    },
    open({ intent, signal: outer, container, onStatus, onReturn }) {
      const life = AbortSignal.any([signal, outer]);
      const key = crypto.randomUUID();
      const slot = intent.kind === "sidebar" ? "sidebar" : "panel";
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        life.removeEventListener("abort", close);
        bridge?.close(key);
      };
      const focus = () => {
        if (!closed) bridge?.focus(key);
      };
      const selector = '[data-plugin-container][data-plugin-task-viewport="' + slot + '"]';
      if (
        !bridge ||
        !verified ||
        life.aborted ||
        !container.isConnected ||
        document.querySelector(selector) !== container
      ) {
        closed = true;
        if (!life.aborted) onStatus("unsupported");
      } else {
        life.addEventListener("abort", close, { once: true });
        try {
          bridge.open(key, project(intent), (status) => {
            if (closed || life.aborted) return;
            if (status === "return") onReturn();
            else onStatus(status);
          });
        } catch {
          close();
          onStatus("blocked");
        }
      }
      return { close, focus };
    },
  };
}

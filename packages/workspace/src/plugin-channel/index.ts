import {
  PLUGIN_SDK_LIMITS,
  PLUGIN_SQUARES_TARGET,
  pluginHostResultSchema,
  type PluginHostCall,
  type PluginHostResult,
  parsePluginSdkEvent,
  parsePluginSdkResponse,
  pluginSdkCapabilitySchema,
  pluginSdkErrorCodeSchema,
  pluginSdkRequestSchema,
  type PluginSdkCapability,
  type PluginSdkClient,
  type PluginSdkContext,
  type PluginSdkErrorCode,
  type PluginSdkRequest,
  type PluginSdkResponse,
  type PluginTaskSnapshot,
} from "@best/contracts";
import type {
  PackageTarget,
  PluginRuntimeDocument,
  PluginRuntimeStatus,
} from "../plugin-runtime";
import type { Link } from "./link";

type Tasks = PluginSdkClient["tasks"] &
  PluginSdkClient["services"] & { disconnect(): void };
export type ViewHost = {
  current(): boolean;
  context(): Pick<PluginSdkContext, "locale" | "theme" | "platform" | "taskId">;
  authorize(capability: PluginSdkCapability): boolean | "unsupported";
  hostCall?(
    input: PluginHostCall,
    signal: AbortSignal,
  ): Promise<PluginHostResult>;
  bindTasks(signal: AbortSignal): Tasks;
  taskErrorCode(error: unknown): PluginSdkErrorCode | undefined;
  disconnected(): void;
  approveOpen(target: string, signal: AbortSignal): Promise<boolean>;
  openView(target: string, signal: AbortSignal): Promise<boolean>;
};
export type Session = {
  close(reason: "close" | "reload" | "revoked" | "expired" | "failed"): void;
};

type Proof = {
  target: PackageTarget;
  capabilities: PluginSdkCapability[];
  signal: AbortSignal;
};

// A clone, a forged document or a second port cannot redeem this binding.
const issued = new WeakMap<PluginRuntimeDocument, Proof>();
export function issueChannel(
  runtime: PluginRuntimeDocument,
  target: PackageTarget,
  permissions: readonly { view: string; action: string; target: string }[],
  signal: AbortSignal,
) {
  const capabilities = permissions
    .filter((p) => p.view === target.viewId)
    .map(({ action, target }) =>
      Object.freeze(pluginSdkCapabilitySchema.parse({ action, target })),
    );
  issued.set(runtime, { target: { ...target }, capabilities, signal });
}

type Request = Exclude<PluginSdkRequest, { method: "connect" }>;
type Subscription = Extract<Request, { method: "tasks.subscribe" }>;
type Success = Extract<PluginSdkResponse, { ok: true }>["data"];
type Status = Exclude<PluginRuntimeStatus, "ready">;
const errors: Record<PluginSdkErrorCode, string> = {
  DENIED: "未获准执行此操作",
  UNSUPPORTED: "当前环境不支持此操作",
  INVALID_REQUEST: "请求参数无效",
  CONFLICT: "请求标识或版本冲突",
  TIMEOUT: "操作超时，请先查询状态",
  DISCONNECTED: "连接已断开",
  CANCELLED: "操作已取消",
  NOT_READY: "暂时无法执行此操作",
  STALE_CONTEXT: "当前页面已失效",
  ACCESS_REVOKED: "访问权限已撤销",
  RESULT_EXPIRED: "结果已过期",
};

function capability(q: Request): PluginSdkCapability | null {
  switch (q.method) {
    case "host.call":
      return { action: q.method, target: q.params.action };
    case "views.open":
      return { action: q.method, target: q.params.target };
    case "services.call":
      return { action: q.method, target: q.params.target };
    case "tasks.lookup":
      return { action: "tasks.observe", target: q.params.target };
    case "tasks.subscribe":
    case "tasks.get":
      return { action: "tasks.observe", target: PLUGIN_SQUARES_TARGET };
    case "tasks.cancel":
    case "tasks.readResult":
      return { action: q.method, target: PLUGIN_SQUARES_TARGET };
    default:
      return null;
  }
}

// Escapes can make a valid result exceed the worker's serialized frame limit.
// Keep the largest complete prefix and never silently present a partial result.
function fitHostResult(requestId: string, result: PluginHostResult) {
  const fits = (data: PluginHostResult) =>
    JSON.stringify({ requestId, ok: true, data }).length <=
    PLUGIN_SDK_LIMITS.frameLength;
  if (fits(result)) return result;
  const clip = (length: number) => ({
    action: result.action,
    text: result.text.slice(0, length),
    truncated: true,
  });
  let low = 0;
  let high = result.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(clip(mid))) low = mid;
    else high = mid - 1;
  }
  if (low && /[\uD800-\uDBFF]/.test(result.text.charAt(low - 1))) low--;
  return clip(low);
}

function sameTarget(a: PackageTarget, b: PackageTarget) {
  return (
    a.userId === b.userId &&
    a.version === b.version &&
    a.installationId === b.installationId &&
    a.revisionId === b.revisionId &&
    a.packageDigest === b.packageDigest &&
    a.viewId === b.viewId
  );
}

function randomChallenge() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function bindPluginChannel(
  runtime: PluginRuntimeDocument,
  target: PackageTarget,
  link: Link,
  host: ViewHost,
  signal: AbortSignal,
  onStatus: (status: PluginRuntimeStatus) => void,
): Session {
  const proof = issued.get(runtime);
  issued.delete(runtime);
  const life = new AbortController();
  const prefix = "best-package:" + runtime.instanceId + ":";
  const subscriptions = new Map<string, () => void>();
  const seen = new Map<string, string>();
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let tasks: Tasks | undefined;
  let unsubscribe: (() => void) | undefined;
  let challenge: string | undefined;
  let period = performance.now();
  let rate = 0;
  let opening = false;
  const deadline = period + 10000;
  const timer = setTimeout(() => close("timeout"), 10000);
  const abort = () => close();

  function close(status?: Status) {
    if (life.signal.aborted) return;
    life.abort();
    clearTimeout(timer);
    for (const timeout of pending) clearTimeout(timeout);
    pending.clear();
    seen.clear();
    challenge = undefined;
    for (const detach of [
      unsubscribe,
      ...subscriptions.values(),
      () => tasks?.disconnect(),
      () => link.close(),
    ]) {
      try {
        detach?.();
      } catch {
        /* Remaining resources must still be released. */
      }
    }
    subscriptions.clear();
    tasks = undefined;
    if (status) onStatus(status);
  }
  function current() {
    if (life.signal.aborted) return false;
    if (
      !proof ||
      proof.signal.aborted ||
      signal.aborted ||
      !sameTarget(target, proof.target) ||
      host.current() !== true
    ) {
      close("blocked");
      return false;
    }
    return !life.signal.aborted;
  }
  function guard(fn: () => void) {
    try {
      if (current()) fn();
    } catch {
      close("failed");
    }
  }
  function denied(q: Request): PluginSdkErrorCode | undefined {
    if (q.method === "files.selectRead") return "UNSUPPORTED";
    const wanted = capability(q);
    if (!wanted) return;
    if (
      wanted.action !== "views.open" &&
      wanted.action !== "host.call" &&
      wanted.target !== PLUGIN_SQUARES_TARGET
    )
      return "UNSUPPORTED";
    const declared = proof?.capabilities.find(
      (c) => c.action === wanted.action && c.target === wanted.target,
    );
    if (!declared) return "DENIED";
    if (
      wanted.action === "host.call" &&
      (!host.hostCall || host.context().platform !== "desktop")
    )
      return "UNSUPPORTED";
    const permission = host.authorize(declared);
    if (permission !== true)
      return permission === "unsupported" ? "UNSUPPORTED" : "DENIED";
  }
  function respond(q: Request, reply: PluginSdkResponse) {
    if (!current()) return;
    if (reply.ok && denied(q)) return close("blocked");
    const checked = parsePluginSdkResponse(q, reply);
    if (!checked) return close("blocked");
    if (
      checked.ok &&
      checked.data &&
      typeof checked.data === "object" &&
      "capabilities" in checked.data
    ) {
      const { taskId, capabilities } = checked.data;
      const context = host.context();
      if (
        context.taskId !== taskId ||
        context.platform !== checked.data.platform ||
        capabilities.some((c) => host.authorize(c) !== true)
      )
        return close("blocked");
    }
    if (current()) link.send(checked);
  }
  function reject(q: Request, code: PluginSdkErrorCode) {
    respond(q, {
      requestId: q.requestId,
      ok: false,
      error: { code, message: errors[code] },
    });
  }
  function acknowledge(q: Request, data: Success) {
    respond(q, { requestId: q.requestId, ok: true, data });
  }
  // Coalesce bursts into the newest full snapshot. The SDK refreshes on
  // gaps. Never emit before the subscription acknowledgement or after detach.
  function subscribe(q: Subscription, bound: Tasks) {
    if (subscriptions.size >= 16) return reject(q, "NOT_READY");
    let last = q.params.after;
    let next: PluginTaskSnapshot | undefined;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let detached = false;
    const update = (snapshot: PluginTaskSnapshot) => {
      if (
        detached ||
        life.signal.aborted ||
        snapshot.taskId !== q.params.taskId ||
        snapshot.seq <= (next?.seq ?? last)
      )
        return;
      next = snapshot;
      scheduled ??= setTimeout(
        () =>
          guard(() => {
            scheduled = undefined;
            if (detached || !next || !subscriptions.has(q.requestId)) return;
            if (denied(q)) return close("blocked");
            const event = parsePluginSdkEvent(q, {
              event: "task.updated",
              subscriptionId: q.requestId,
              data: next,
            });
            if (!event) return close("blocked");
            last = event.data.seq;
            next = undefined;
            if (current()) link.send(event);
          }),
        Math.max(32, subscriptions.size * 20),
      );
    };
    const off = bound.subscribe(q.params, update);
    const detach = () => {
      if (detached) return;
      detached = true;
      clearTimeout(scheduled);
      next = undefined;
      subscriptions.delete(q.requestId);
      off();
    };
    if (life.signal.aborted) return detach();
    subscriptions.set(q.requestId, detach);
    acknowledge(q, null);
  }
  async function dispatch(q: Request, bound: Tasks): Promise<Success> {
    switch (q.method) {
      case "host.call": {
        if (!host.hostCall || !current()) throw new Error();
        const input = Object.freeze(q.params);
        const result = await host.hostCall(input, life.signal);
        if (!current() || denied(q)) throw new Error();
        const data = pluginHostResultSchema.parse(result);
        if (data.action !== input.action) throw new Error();
        return fitHostResult(q.requestId, data);
      }
      case "context.get": {
        const { locale, theme, platform, taskId } = host.context();
        if (!proof) throw new Error();
        const capabilities = proof.capabilities.filter(
          (c) =>
            (c.action !== "host.call" ||
              (platform === "desktop" && !!host.hostCall)) &&
            host.authorize(c) === true,
        );
        const context = {
          locale,
          theme,
          platform,
          viewId: target.viewId,
          capabilities,
        };
        if (taskId === undefined) return context;
        if (
          !capabilities.some(
            (c) =>
              c.action === "tasks.observe" &&
              c.target === PLUGIN_SQUARES_TARGET,
          )
        )
          throw new Error();
        const snapshot = await bound.get({ taskId });
        if (snapshot.taskId !== taskId) throw new Error();
        return { ...context, taskId };
      }
      case "views.open": {
        if (opening) return false;
        opening = true;
        try {
          if ((await host.approveOpen(q.params.target, life.signal)) !== true)
            return false;
          if (!current() || denied(q)) return false;
          return await host.openView(q.params.target, life.signal);
        } finally {
          opening = false;
        }
      }
      case "tasks.cancel":
        return bound.cancel(q.params);
      case "services.call":
        return bound.call({ ...q.params, requestId: q.requestId });
      case "tasks.get":
        return bound.get(q.params);
      case "tasks.lookup":
        return bound.lookup(q.params);
      case "tasks.readResult":
        return bound.readResult(q.params);
      default:
        throw new Error();
    }
  }
  function request(q: Request, bound: Tasks) {
    const key = JSON.stringify(q);
    if (seen.has(q.requestId)) {
      if (seen.get(q.requestId) !== key) reject(q, "CONFLICT");
      return;
    }
    if (seen.size >= 4096) return close("blocked");
    // Host operations are one-shot; do not retain file bytes or commands for
    // the lifetime of the view. Reuse of the request ID always conflicts.
    seen.set(q.requestId, q.method === "host.call" ? q.method : key);
    const error = denied(q);
    if (!current()) return;
    if (error) return reject(q, error);
    if (q.method === "disconnect") {
      acknowledge(q, null);
      close();
      host.disconnected();
      return;
    }
    if (q.method === "tasks.unsubscribe") {
      subscriptions.get(q.params.subscriptionId)?.();
      return acknowledge(q, null);
    }
    if (pending.size >= 16) return reject(q, "NOT_READY");
    const timeout = setTimeout(() => close("timeout"), 60000);
    pending.add(timeout);
    const run = async () => {
      try {
        if (q.method === "tasks.subscribe") return subscribe(q, bound);
        acknowledge(q, await dispatch(q, bound));
      } catch (e) {
        if (!current()) return;
        const code = pluginSdkErrorCodeSchema.safeParse(host.taskErrorCode(e));
        reject(q, code.success ? code.data : "NOT_READY");
        if (
          code.data === "STALE_CONTEXT" ||
          code.data === "ACCESS_REVOKED" ||
          code.data === "DISCONNECTED"
        )
          close("blocked");
      } finally {
        clearTimeout(timeout);
        pending.delete(timeout);
      }
    };
    void run().catch(() => close("failed"));
  }

  function receive(data: unknown) {
    const now = performance.now();
    if (now - period >= 1000) {
      period = now;
      rate = 0;
    }
    if (++rate > 64) return close("blocked");
    if (!tasks && now >= deadline) return close("timeout");
    if (typeof data === "string") {
      if (!tasks && !challenge && data === prefix + "ready") {
        challenge = randomChallenge();
        return link.send({ challenge });
      }
      for (const status of [
        "blocked",
        "failed",
        "timeout",
        "unsupported",
      ] as const)
        if (data === prefix + status) return close(status);
      return close("blocked");
    }
    const result = pluginSdkRequestSchema.safeParse(data);
    if (!result.success) return close("blocked");
    const q = result.data;
    if (!tasks) {
      if (
        !challenge ||
        q.method !== "connect" ||
        q.params.challenge !== challenge
      )
        return close("blocked");
      challenge = undefined;
      clearTimeout(timer);
      seen.set(q.requestId, "connect");
      const bound = host.bindTasks(life.signal);
      if (life.signal.aborted) {
        bound.disconnect();
        return;
      }
      tasks = bound;
      if (!current()) return;
      onStatus("ready");
      if (current())
        link.send({ requestId: q.requestId, ok: true, data: null });
      return;
    }
    if (q.method === "connect") return close("blocked");
    request(q, tasks);
  }
  signal.addEventListener("abort", abort, { once: true, signal: life.signal });
  proof?.signal.addEventListener("abort", abort, {
    once: true,
    signal: life.signal,
  });
  guard(() => {
    unsubscribe = link.listen(
      (data) => guard(() => receive(data)),
      () => close("blocked"),
    );
    if (life.signal.aborted) unsubscribe();
  });
  return { close: abort };
}

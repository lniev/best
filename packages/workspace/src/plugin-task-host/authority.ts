import {
  PLUGIN_SQUARES_TARGET,
  hasPluginPackageView,
  pluginCatalogSnapshotSchema,
  type PluginCatalogSnapshot,
  type PluginSdkCapability,
} from "@best/contracts";
import type { PackageTarget } from "../plugin-runtime";
import { TaskError, type TaskScope } from "../plugin-tasks";
import { currentItem } from "../plugin-tasks/access";
import type { PluginTaskApproval, PluginTaskHostOptions } from "./types";

export function requireLive(signal: AbortSignal) {
  if (signal.aborted) throw new TaskError("DISCONNECTED");
}

export function sameTarget(a: PackageTarget, b: PackageTarget) {
  return (
    a.userId === b.userId &&
    a.installationId === b.installationId &&
    a.version === b.version &&
    a.revisionId === b.revisionId &&
    a.packageDigest === b.packageDigest &&
    a.viewId === b.viewId
  );
}

// Abort the wait as well as the underlying prompt. Platform callbacks may
// finish after teardown, and their exception text is never safe for display.
export async function permitted(
  signal: AbortSignal,
  verify: () => Promise<boolean>,
) {
  if (signal.aborted) return false;
  let stop!: () => void;
  const cancelled = new Promise<false>((resolve) => {
    stop = () => resolve(false);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return (
      (await Promise.race([verify(), cancelled])) === true && !signal.aborted
    );
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export type Authority = ReturnType<typeof authority>;

export function authority(options: PluginTaskHostOptions, scope: TaskScope) {
  const identity = Object.freeze({ ...options.identity });
  const blocked = new Map<string, number>();
  const versions = new Map<string, number>();
  const registered = typeof options.squares === "function";
  const hostCall = options.hostCall;
  let data: PluginCatalogSnapshot | null = null;
  let at = 0;
  let floor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function matches(value: TaskScope | null) {
    return (
      !!value &&
      value.userId === identity.userId &&
      value.deviceScope === identity.deviceScope &&
      value.loginScope === identity.loginScope
    );
  }
  function owned() {
    try {
      return (
        !identity.signal.aborted &&
        options.identity.signal === identity.signal &&
        matches(options.identity) &&
        matches(scope) &&
        matches(options.current())
      );
    } catch {
      return false;
    }
  }
  function suspend() {
    clearTimeout(timer);
    data = null;
  }
  function catalog() {
    if (!data || !owned()) return null;
    try {
      const age = Date.now() - at;
      const current = options.catalog();
      return age >= 0 &&
        age < 15000 &&
        options.verifiedAt() === at &&
        current?.userId === identity.userId &&
        current.catalogVersion === floor
        ? data
        : null;
    } catch {
      return null;
    }
  }

  // Pin a validated mixed catalog, never renewing a lease on a read or a
  // mutation receipt. A refreshed catalog may unseal only a newer install.
  function refresh() {
    suspend();
    if (!owned()) return false;
    try {
      const stamp = options.verifiedAt();
      const parsed = pluginCatalogSnapshotSchema.safeParse(options.catalog());
      const age = Date.now() - stamp;
      if (
        !parsed.success ||
        !Number.isSafeInteger(stamp) ||
        stamp < at ||
        age < 0 ||
        age >= 15000 ||
        parsed.data.userId !== identity.userId ||
        parsed.data.catalogVersion < floor
      )
        return false;
      data = parsed.data;
      at = stamp;
      floor = data.catalogVersion;
      versions.clear();
      for (const item of data.list) {
        versions.set(item.installationId, item.version);
        const version = blocked.get(item.installationId);
        if (version !== undefined && item.enabled && item.version > version)
          blocked.delete(item.installationId);
      }
      return true;
    } catch {
      return false;
    }
  }
  function expire(onExpired: () => void) {
    clearTimeout(timer);
    if (!catalog()) return onExpired();
    timer = setTimeout(onExpired, Math.max(0, at + 15000 - Date.now()));
  }
  function revoke(id: string) {
    const version = versions.get(id);
    if (version !== undefined) blocked.set(id, version);
  }
  function installation(t: PackageTarget) {
    if (t.userId !== identity.userId || blocked.has(t.installationId)) return;
    const item = catalog()?.list.find(
      (i) => i.installationId === t.installationId,
    );
    if (
      !item ||
      "binding" in item ||
      !item.enabled ||
      item.removing ||
      item.version !== t.version ||
      item.revisionId !== t.revisionId ||
      item.packageDigest !== t.packageDigest ||
      !item.sdk
    )
      return;
    return item;
  }
  function page(t: PackageTarget) {
    const item = installation(t);
    if (
      item?.sdk?.views.includes(t.viewId) &&
      hasPluginPackageView(item, t.viewId)
    )
      return item;
  }
  function authorize(t: PackageTarget, c: PluginSdkCapability) {
    const item = installation(t);
    if (
      !item?.requestedPermissions.some(
        (p) =>
          p.view === t.viewId && p.action === c.action && p.target === c.target,
      )
    )
      return false;
    if (c.action === "views.open") {
      if (!hasPluginPackageView(item, c.target)) return false;
    } else if (c.action === "host.call") {
      if (!hostCall || hostCall !== options.hostCall) return false;
      const live = currentItem(options.catalog(), t);
      if (
        !live?.requestedPermissions.some(
          (p) =>
            p.view === t.viewId &&
            p.action === c.action &&
            p.target === c.target,
        )
      )
        return false;
    } else if (!registered || c.target !== PLUGIN_SQUARES_TARGET) return false;
    try {
      return options.authorize(t, c) === true;
    } catch {
      return false;
    }
  }
  // Recheck the live source as well as the validated snapshot. An in-place
  // change or a late catalog callback must not keep a stale operation alive.
  function canHold(target: PackageTarget) {
    try {
      const action = "services.call";
      return (
        !!page(target) &&
        authorize(target, { action, target: PLUGIN_SQUARES_TARGET }) &&
        currentItem(options.catalog(), target)?.requestedPermissions.some(
          (p) =>
            p.view === target.viewId &&
            p.action === action &&
            p.target === PLUGIN_SQUARES_TARGET,
        ) === true
      );
    } catch {
      return false;
    }
  }
  async function approve(action: PluginTaskApproval, signal: AbortSignal) {
    return (
      !!catalog() &&
      (await permitted(signal, () =>
        options.approve(Object.freeze(action), signal),
      )) &&
      !!catalog()
    );
  }
  return {
    registered,
    hostCall,
    identity,
    owned,
    catalog,
    verifiedAt: () => at,
    suspend,
    refresh,
    expire,
    revoke,
    page,
    canHold,
    authorize,
    approve,
  };
}

import {
  PLUGIN_SQUARES_TARGET,
  hasPluginPackageView,
  pluginResourcesSchema,
  type PluginCatalogSnapshot,
  type PluginSdkCapability,
  type StaticPluginInstallation,
} from "@best/contracts";
import {
  TaskError,
  type HostDependencies,
  type PackageTarget,
  type TaskScope,
} from "./types";

const targetSchema = pluginResourcesSchema.omit({ files: true });

export function checkedTarget(input: PackageTarget) {
  const result = targetSchema.safeParse(input);
  if (!result.success) throw new TaskError("STALE_CONTEXT");
  return Object.freeze(result.data);
}

export function samePackage(a: PackageTarget, b: PackageTarget) {
  return (
    a.userId === b.userId &&
    a.installationId === b.installationId &&
    a.revisionId === b.revisionId &&
    a.version === b.version &&
    a.packageDigest === b.packageDigest
  );
}

export function sameScope(a: TaskScope, b: TaskScope) {
  return (
    a.userId === b.userId &&
    a.deviceScope === b.deviceScope &&
    a.loginScope === b.loginScope
  );
}

export function currentItem(
  data: PluginCatalogSnapshot | null,
  t: PackageTarget,
) {
  if (data?.userId !== t.userId) return;
  const item = data.list.find((i) => i.installationId === t.installationId);
  if (
    !item ||
    "binding" in item ||
    !item.enabled ||
    item.removing ||
    item.version !== t.version ||
    item.revisionId !== t.revisionId ||
    item.packageDigest !== t.packageDigest ||
    item.sdk?.sdkMajor !== 1 ||
    !item.sdk.views.includes(t.viewId) ||
    !hasPluginPackageView(item, t.viewId)
  )
    return;
  return item;
}

export type Action =
  "services.call" | "tasks.observe" | "tasks.cancel" | "tasks.readResult";

function granted(
  deps: HostDependencies,
  item: StaticPluginInstallation,
  t: PackageTarget,
  capability: PluginSdkCapability,
) {
  return (
    item.requestedPermissions.some(
      (p) =>
        p.view === t.viewId &&
        p.action === capability.action &&
        p.target === capability.target,
    ) && deps.authorize(t, capability) === true
  );
}

export function access(deps: HostDependencies, blocked: () => boolean) {
  const identity = { ...deps.identity };
  let floor = 0;
  function catalog() {
    if (
      blocked() ||
      identity.signal.aborted ||
      !sameScope(identity, deps.identity)
    )
      return null;
    const data = deps.catalog();
    const age = Date.now() - deps.verifiedAt();
    if (
      !data ||
      data.userId !== identity.userId ||
      data.catalogVersion < floor ||
      !(age >= 0 && age < 15000)
    )
      return null;
    floor = data.catalogVersion;
    return data;
  }
  function allowed(t: PackageTarget, action: Action) {
    const item = currentItem(catalog(), t);
    return (
      !!item &&
      granted(deps, item, t, { action, target: PLUGIN_SQUARES_TARGET })
    );
  }
  function requireAccess(t: PackageTarget, action?: Action) {
    const item = currentItem(catalog(), t);
    if (!item) throw new TaskError("STALE_CONTEXT");
    if (
      action &&
      !granted(deps, item, t, { action, target: PLUGIN_SQUARES_TARGET })
    )
      throw new TaskError("DENIED");
    return item;
  }
  function card(t: PackageTarget) {
    const item = currentItem(catalog(), t);
    const sdk = item?.sdk;
    const link = sdk?.taskCards.find((c) => c.target === PLUGIN_SQUARES_TARGET);
    if (
      !item ||
      !sdk ||
      !link ||
      !sdk.chatPanels.includes(t.viewId) ||
      !sdk.chatPanels.includes(link.openView)
    )
      return;
    const page = Object.freeze({ ...t, viewId: link.openView });
    if (
      granted(
        deps,
        item,
        { ...t, viewId: link.view },
        { action: "views.open", target: link.openView },
      ) &&
      allowed(page, "tasks.observe")
    )
      return page;
  }
  return { catalog, allowed, requireAccess, card };
}

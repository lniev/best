import { ApiError } from "@best/api-client";
import type {
  PluginInstallation,
  PluginCatalogItem,
  PluginCatalogSnapshot,
  PluginRef,
  PluginTarget,
} from "@best/contracts";
import type { PluginApi } from "../_lib/plugin-api";
import type {
  ChatPluginEntry,
  PluginTaskAnchor,
  WorkspaceTasks,
  PluginHost,
  PluginHostStatus,
  PluginView,
} from "../_lib/plugin-host";
import {
  findInstallation,
  pluginRef,
  PLUGIN_LEASE_MS,
} from "./use-workspace-plugin-catalog";

import { selectPluginApp, type AppCatalog } from "./plugin-app-mount";
import type { PluginTaskIntent } from "../plugin-task-host";
import {
  sameIntent,
  taskTarget,
  taskAnchor,
  taskResources,
} from "./use-workspace-plugin-tasks";

export type ActivePlugin = {
  intent?: PluginTaskIntent;
  item: PluginCatalogItem;
  viewId?: string;
  trigger: HTMLElement;
  status: PluginHostStatus;
  external?: "pending" | "failed" | "sent";
};

export function canOpenExternal(status: PluginHostStatus) {
  return ["displayed", "unsupported", "denied", "timeout"].includes(status);
}
function matches(
  item: PluginInstallation,
  target: PluginTarget,
  owner: number,
) {
  return (
    target.userId === owner &&
    target.installationId === item.installationId &&
    target.version === item.version &&
    target.binding.url === item.binding.url &&
    target.binding.origin === item.binding.origin &&
    target.binding.path === item.binding.path
  );
}

export function availablePlugin(
  active: ActivePlugin,
  data: PluginCatalogSnapshot | null,
  owner: number,
) {
  const { item, viewId } = active;
  const current = findInstallation(data, pluginRef(item));
  if (data?.userId !== owner || !current?.enabled) return false;
  if ("binding" in item)
    return (
      "binding" in current &&
      matches(item, { ...current, userId: data.userId }, owner)
    );
  return (
    !("binding" in current) &&
    !current.removing &&
    current.revisionId === item.revisionId &&
    current.packageDigest === item.packageDigest &&
    current.pluginId === item.pluginId &&
    current.packageVersion === item.packageVersion &&
    (active.intent
      ? current.sdk?.sdkMajor === 1 &&
        JSON.stringify(current.sdk) === JSON.stringify(item.sdk) &&
        JSON.stringify(current.requestedPermissions) ===
          JSON.stringify(item.requestedPermissions) &&
        ("taskId" in active.intent ||
          (!!viewId &&
            current.sdk.views.includes(viewId) &&
            (active.intent.kind === "chat"
              ? current.sdk.chatPanels
              : current.openViews
            ).includes(viewId)))
      : !!viewId &&
        current.openViews.includes(viewId) &&
        !current.sdk?.views.includes(viewId))
  );
}

export function createPluginView(
  api: Pick<PluginApi, "resolvePlugin" | "readPluginResources">,
  host: PluginHost | undefined,
  userId: number,
  login: AbortSignal,
  events: {
    publish(active: ActivePlugin | undefined): void;
    current(): PluginCatalogSnapshot | null;
    verifiedAt(): number;
    canOpen(id: string): boolean;
    refresh(): void;
    onReturn(): void;
    conflict(): void;
    tasks?: WorkspaceTasks;
    app?: AppCatalog;
  },
) {
  let active: ActivePlugin | undefined;
  let request: AbortController | undefined;
  let view: PluginView | undefined;
  let app: ReturnType<typeof selectPluginApp>;
  let container: HTMLElement | undefined;
  let lease: ReturnType<typeof setTimeout> | undefined;
  let deadline = 0;
  function stop() {
    const previous = request;
    const opened = view;
    const viewport = container;
    request = undefined;
    app = undefined;
    view = undefined;
    container = undefined;
    clearTimeout(lease);
    previous?.abort();
    try {
      opened?.close();
    } catch {
      // A detached host must not prevent the trusted viewport from clearing.
    }
    if (viewport !== container) viewport?.replaceChildren();
  }
  function publish(next: ActivePlugin | undefined) {
    active = next;
    if (!login.aborted) events.publish(next);
  }
  function close() {
    stop();
    publish(undefined);
  }
  login.addEventListener("abort", close, { once: true });
  function invalidate(status: PluginHostStatus = "expired") {
    if (!active) return;
    stop();
    publish({ ...active, status, external: undefined });
  }
  function renew(started: number) {
    if (!request) return;
    clearTimeout(lease);
    deadline = started + PLUGIN_LEASE_MS;
    lease = setTimeout(() => invalidate(), Math.max(0, deadline - Date.now()));
  }
  function verified(data: PluginCatalogSnapshot, started: number) {
    if (!active || (!request && active.status !== "loading")) return;
    if (
      !availablePlugin(active, data, userId) ||
      (request && Date.now() >= deadline) ||
      Date.now() >= started + PLUGIN_LEASE_MS ||
      document.hidden ||
      !navigator.onLine
    )
      invalidate();
    else renew(started);
  }
  function valid(signal: AbortSignal) {
    if (signal.aborted || login.aborted || request?.signal !== signal)
      return false;
    const data = events.current();
    if (
      Date.now() >= deadline ||
      document.hidden ||
      !navigator.onLine ||
      !active ||
      !availablePlugin(active, data, userId) ||
      (app &&
        (!events.canOpen(active.item.installationId) || !app.current(data))) ||
      container?.isConnected === false
    ) {
      invalidate();
      return false;
    }
    return true;
  }
  async function resolve(item: PluginInstallation, signal: AbortSignal) {
    try {
      const target = await api.resolvePlugin(
        item.installationId,
        { expectedVersion: item.version },
        signal,
      );
      if (!valid(signal)) return;
      if (
        matches(item, target, userId) &&
        findInstallation(events.current(), pluginRef(item))?.enabled
      )
        return target;
      invalidate("blocked");
    } catch (error) {
      if (!valid(signal)) return;
      const status = error instanceof ApiError ? error.status : 0;
      invalidate(
        status === 403 || status === 400
          ? "blocked"
          : [401, 404, 409].includes(status)
            ? "expired"
            : "failed",
      );
    }
    events.refresh();
  }
  function openPanel(
    trigger: HTMLElement,
    source:
      | { entry: ChatPluginEntry; anchor: PluginTaskAnchor }
      | { taskId: string; anchor?: PluginTaskAnchor },
  ) {
    if (login.aborted || !events.tasks) return false;
    const data = events.current();
    if (!data || data.userId !== userId) return false;
    let intent: PluginTaskIntent;
    let item;
    if ("entry" in source) {
      const { ref, viewId } = source.entry;
      item = findInstallation(data, ref);
      if (
        !item ||
        "binding" in item ||
        !item.sdk?.chatPanels.includes(viewId) ||
        !item.sdk.views.includes(viewId)
      )
        return false;
      intent = {
        kind: "chat",
        target: taskTarget(item, userId, viewId),
        anchor: taskAnchor(source.anchor),
      };
    } else {
      const { taskId, anchor } = source;
      const row = events.tasks.list().find((r) => r.taskId === taskId);
      if (!row?.canOpen) return false;
      item = data.list.find((i) => i.installationId === row.installationId);
      if (!item || "binding" in item || !item.sdk) return false;
      const sdk = item.sdk;
      if (
        anchor &&
        !sdk.taskCards.some(
          (card) =>
            card.target === row.operation &&
            sdk.chatPanels.includes(card.openView),
        )
      )
        return false;
      intent = anchor
        ? { kind: "card", taskId, anchor: taskAnchor(anchor) }
        : { kind: "list", taskId };
    }
    if (
      !item.enabled ||
      item.removing ||
      item.sdk.sdkMajor !== 1 ||
      !events.canOpen(item.installationId)
    )
      return false;
    if (
      active?.intent &&
      active.item.installationId === item.installationId &&
      active.item.version === item.version &&
      availablePlugin(active, data, userId) &&
      (request || active.status === "loading") &&
      sameIntent(active.intent, intent)
    ) {
      focus();
      return true;
    }
    stop();
    publish({
      item,
      trigger,
      status: "loading",
      intent: Object.freeze(intent),
      viewId: intent.kind === "chat" ? intent.target.viewId : undefined,
    });
    return true;
  }
  function open(ref: PluginRef, trigger: HTMLElement, requested?: string) {
    if (login.aborted) return;
    const data = events.current();
    const item = findInstallation(data, ref);
    const viewId =
      item && !("binding" in item)
        ? (requested ?? item.sidebarView ?? undefined)
        : undefined;
    if (
      data?.userId !== userId ||
      !events.canOpen(ref.installationId) ||
      !item?.enabled ||
      ("binding" in item
        ? requested !== undefined
        : item.removing || !viewId || !item.openViews.includes(viewId))
    ) {
      events.conflict();
      return;
    }
    if (
      (!active?.intent || active.intent.kind === "sidebar") &&
      active?.item.installationId === item.installationId &&
      active.item.version === item.version &&
      active.viewId === viewId &&
      (request || active.status === "loading")
    ) {
      focus();
      return;
    }
    stop();
    const intent =
      !("binding" in item) && viewId && item.sdk?.views.includes(viewId)
        ? Object.freeze({
            kind: "sidebar" as const,
            target: taskTarget(item, userId, viewId),
          })
        : undefined;
    if (!intent && "source" in item && viewId && item.sidebarView === viewId)
      app = selectPluginApp(
        host,
        events.app,
        data,
        taskTarget(item, userId, viewId),
      );
    publish({ item, trigger, viewId, status: "loading", intent });
  }
  // Only the navigation guard can cover the current page. Its continuation
  // cannot focus a replacement, reopen a closed page or renew the lease.
  function prepareLeave() {
    const original = request;
    const selected = app;
    if (selected) {
      if (original && active?.status === "displayed" && valid(original.signal))
        selected.confirmLeave();
      else if (selected === app) invalidate();
    }
    let pending = true;
    return () => {
      if (!pending || !original || original !== request || selected !== app)
        return;
      pending = false;
      selected?.continuePage();
      focus();
    };
  }
  function focus() {
    if (!request || !valid(request.signal)) return;
    try {
      view?.focus();
    } catch {
      invalidate("failed");
    }
  }
  // Called only after the trusted toolbar and its empty viewport have mounted.
  async function mount(element: HTMLElement) {
    if (!active || active.status !== "loading" || request || login.aborted)
      return;
    const { item, viewId, intent } = active;
    const isPackage = !("binding" in item);
    if (!host || (isPackage && (intent ? !events.tasks : !host.openPackage))) {
      invalidate(isPackage ? "unsupported" : "failed");
      return;
    }
    request = new AbortController();
    const { signal } = request;
    container = element;
    renew(events.verifiedAt());
    if (!valid(signal)) return;
    const options = {
      container: element,
      signal,
      onReturn() {
        if (valid(signal)) events.onReturn();
      },
      onStatus(status: PluginHostStatus) {
        if (!valid(signal) || !active) return;
        if (
          app &&
          active.status === "displayed" &&
          (status === "loading" || status === "displayed")
        )
          return;
        if (
          status === "blocked" ||
          status === "expired" ||
          status === "failed" ||
          (isPackage && status !== "loading" && status !== "displayed")
        )
          invalidate(status);
        else publish({ ...active, status });
      },
    };
    try {
      let opened: PluginView;
      if ("binding" in item) {
        const target = await resolve(item, signal);
        if (!target || !valid(signal)) return;
        opened = host.open({ ...options, target });
      } else if (intent && events.tasks) {
        opened = events.tasks.open({
          ...options,
          intent,
          readResources: taskResources(api, item, userId, signal, () =>
            valid(signal),
          ),
        });
      } else if (app) {
        opened = await app.openView(
          { ...options, current: () => valid(signal) },
          () => active?.status === "displayed",
        );
      } else {
        if (intent || !viewId || !host.openPackage)
          return invalidate("unsupported");
        const { installationId, version, revisionId, packageDigest } = item;
        const target = taskTarget(item, userId, viewId);
        const resources = await api.readPluginResources(
          installationId,
          { expectedVersion: version, revisionId, viewId },
          signal,
        );
        if (!valid(signal)) return;
        if (
          resources.userId !== userId ||
          resources.installationId !== installationId ||
          resources.version !== version ||
          resources.revisionId !== revisionId ||
          resources.packageDigest !== packageDigest ||
          resources.viewId !== viewId
        )
          return invalidate("blocked");
        opened = host.openPackage({ ...options, target, resources });
      }
      if (valid(signal)) view = opened;
      else opened.close();
    } catch (error) {
      if (!valid(signal)) return;
      if (error instanceof ApiError && error.kind === "timeout")
        invalidate("timeout");
      else if (
        error instanceof ApiError &&
        [401, 404, 409].includes(error.status)
      ) {
        invalidate();
        events.refresh();
      } else if (
        error instanceof ApiError &&
        (error.kind === "validation" || [400, 403].includes(error.status))
      ) {
        invalidate("blocked");
        events.refresh();
      } else invalidate("failed");
    }
  }
  async function external() {
    const signal = request?.signal;
    if (
      !host ||
      !signal ||
      !valid(signal) ||
      !active ||
      !("binding" in active.item) ||
      !canOpenExternal(active.status) ||
      active.external === "pending"
    )
      return;
    publish({ ...active, external: "pending" });
    const target = await resolve(active.item, signal);
    if (!target || !valid(signal) || !active) return;
    let sent = false;
    if (
      canOpenExternal(active.status) &&
      container?.dataset.obscured !== "true"
    ) {
      try {
        sent = await host.openExternal(target, signal);
      } catch {
        sent = false;
      }
    }
    if (valid(signal) && active)
      publish({ ...active, external: sent ? "sent" : "failed" });
  }
  return {
    open,
    openPanel,
    mount,
    prepareLeave,
    close,
    focus,
    external,
    verified,
    invalidate,
    invalidateApp() {
      if (app) invalidate();
    },
    invalidateTask() {
      if (active?.intent) invalidate();
    },
    revoke(id: string) {
      if (active?.item.installationId === id) invalidate();
    },
    retry() {
      if (
        !active ||
        active.status === "loading" ||
        login.aborted ||
        (active.intent && active.intent.kind !== "sidebar")
      )
        return;
      const { item, trigger, viewId } = active;
      invalidate();
      open(pluginRef(item), trigger, viewId);
    },
  };
}

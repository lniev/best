import {
  legacyPluginCatalogSnapshot,
  pluginCatalogSnapshotSchema,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import type {
  PackageTarget,
  PluginHost,
  PluginHostStatus,
  PluginView,
} from "../_lib/plugin-host";
import type { AppSources } from "../plugin-app-host";
import type { LoadPluginToolSources } from "./use-workspace-plugin-bindings";

type AppMountRequest = Readonly<{
  container: HTMLElement;
  target: PackageTarget;
  signal: AbortSignal;
  // The original page can outlive a query. This signal never resets.
  readSignal: AbortSignal;
  endRead(): void;
  current(): boolean;
  onReturn(): void;
  onStatus(status: PluginHostStatus): void;
}>;
type WebAppMountRequest = AppMountRequest &
  Readonly<{
    slot: HTMLElement;
    sources(signal: AbortSignal): Promise<AppSources>;
  }>;

// Structural extension of the first-party host only. Nothing on the public
// PluginHost, the active view, or the renderer bridge carries these methods.
export type AppMount =
  | Readonly<{
      kind: "web";
      open(request: WebAppMountRequest): PluginView | Promise<PluginView>;
    }>
  | Readonly<{
      kind: "electron";
      open(request: AppMountRequest): PluginView | Promise<PluginView>;
    }>;

export type AppCatalog = {
  management(): PluginCatalogSnapshotV2 | null;
  sources: LoadPluginToolSources;
};

function unavailable(): never {
  throw new Error("应用状态已变化，请重新打开。");
}

// Select once at the original V1 open. A late V2 response cannot upgrade an
// ordinary page, and a failed dedicated open cannot repeat the resource POST.
export function selectPluginApp(
  host: (PluginHost & { readonly appMount?: AppMount }) | undefined,
  catalog: AppCatalog | undefined,
  data: PluginCatalogSnapshot | null,
  target: PackageTarget,
) {
  const mount = host?.appMount;
  if (
    !host?.openPackage ||
    !mount ||
    (mount.kind !== "web" && mount.kind !== "electron") ||
    typeof mount.open !== "function" ||
    !catalog ||
    data?.userId !== target.userId
  )
    return;
  const snapshot = catalog.management();
  const item = snapshot?.list.find(
    (row) => row.installationId === target.installationId,
  );
  if (
    !snapshot ||
    !item ||
    !("source" in item) ||
    !item.enabled ||
    item.removing ||
    !item.readDeclaration ||
    item.version !== target.version ||
    item.packageDigest !== target.packageDigest ||
    item.revisionId !== target.revisionId ||
    item.sidebarView !== target.viewId ||
    !item.openViews.includes(target.viewId) ||
    item.sdk?.views.includes(target.viewId)
  )
    return;
  try {
    if (
      JSON.stringify(legacyPluginCatalogSnapshot(snapshot)) !==
      JSON.stringify(pluginCatalogSnapshotSchema.parse(data))
    )
      return;
  } catch {
    return;
  }

  // V2 is frozen by the catalog. The original V1 row also backs UI state,
  // so keep an independent comparison across the async mount and source read.
  const index = data.list.findIndex(
    (row) => row.installationId === target.installationId,
  );
  const original = JSON.stringify(data.list[index]);
  const { kind, open } = mount;
  let attached: (() => boolean) | undefined;
  const read = new AbortController();
  let confirming = false;
  return {
    confirmLeave() {
      // Set this before aborting. Platform cleanup may synchronously check
      // the lease while React is preparing the modal.
      confirming = true;
      read.abort();
    },
    continuePage() {
      confirming = false;
    },
    current(execution: PluginCatalogSnapshot | null) {
      // The catalog retains these two snapshots only across identical polls.
      return (
        execution === data &&
        data.catalogVersion === snapshot.catalogVersion &&
        JSON.stringify(data.list[index]) === original &&
        catalog.management() === snapshot &&
        host.appMount === mount &&
        mount.kind === kind &&
        mount.open === open &&
        (kind !== "web" || document.hasFocus?.() === true) &&
        (!attached || attached())
      );
    },
    openView(
      request: Omit<AppMountRequest, "target" | "readSignal" | "endRead">,
      displayed: () => boolean,
    ) {
      const { container, signal, current } = request;
      const readSignal = AbortSignal.any([signal, read.signal]);
      function endRead() {
        if (readSignal.aborted) return;
        if (!displayed()) return request.onStatus("failed");
        read.abort();
      }
      const panel = container.parentElement;
      const slot = kind === "web" ? container.previousElementSibling : null;
      if (!panel || !panel.hasAttribute("data-plugin-workspace")) unavailable();
      const controls =
        mount.kind === "web" && slot instanceof HTMLElement ? slot : undefined;
      if (mount.kind === "web" && !controls) unavailable();
      // A covered viewport is still the same page only during our own
      // confirmation. Never accept an obscured initial display or a new slot.
      let revealed = false;
      attached = () => {
        if (controls && !controls.hidden && displayed()) revealed = true;
        const covered =
          confirming &&
          readSignal.aborted &&
          displayed() &&
          container.dataset.obscured === "true" &&
          container.inert &&
          (!controls || controls.hidden) &&
          !container.hidden &&
          !panel.closest("[hidden],[inert]");
        return (
          container.isConnected &&
          container.parentElement === panel &&
          panel.hasAttribute("data-plugin-workspace") &&
          container.hasAttribute("data-plugin-container") &&
          (covered ||
            (container.dataset.obscured === "false" &&
              !container.closest("[hidden],[inert]"))) &&
          (!controls ||
            (container.previousElementSibling === controls &&
              controls.hasAttribute("data-plugin-app-controls") &&
              !controls.inert &&
              (covered || !revealed || !controls.hidden)))
        );
      };
      if (!current()) unavailable();
      // Focus can move to a child frame within this document. The Electron
      // Main process separately owns BrowserWindow focus across its views.
      if (kind === "web")
        window.addEventListener("blur", () => current(), { signal });
      const observer = new MutationObserver(() => current());
      const attributes = {
        attributeFilter: [
          "hidden",
          "inert",
          "data-obscured",
          "data-plugin-container",
          "data-plugin-workspace",
          "data-plugin-app-controls",
        ],
      };
      observer.observe(container, attributes);
      if (controls) observer.observe(controls, attributes);
      for (
        let node: HTMLElement | null = panel;
        node;
        node = node.parentElement
      )
        observer.observe(node, { ...attributes, childList: true });
      signal.addEventListener("abort", () => observer.disconnect(), {
        once: true,
      });
      const base = Object.freeze({ ...request, target, readSignal, endRead });
      if (mount.kind === "electron") return mount.open(base);
      if (!controls) unavailable();
      const sources = async (owner: AbortSignal) => {
        const life = AbortSignal.any([readSignal, owner]);
        const ready = () =>
          !life.aborted && current() && displayed() && !controls.hidden;
        if (!ready()) unavailable();
        const result = await catalog.sources(
          {
            installationId: target.installationId,
            expectedVersion: target.version,
            expectedRevisionId: target.revisionId,
          },
          life,
        );
        if (
          !ready() ||
          !result.current() ||
          result.signal.aborted ||
          result.sidebarView !== target.viewId ||
          result.at.installationId !== target.installationId ||
          result.at.expectedVersion !== target.version ||
          result.at.expectedRevisionId !== target.revisionId
        )
          unavailable();
        return result;
      };
      return mount.open(Object.freeze({ ...base, slot: controls, sources }));
    },
  };
}

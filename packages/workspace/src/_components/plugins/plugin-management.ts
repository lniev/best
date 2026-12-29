import type {
  PluginCatalogSnapshot,
  PluginCatalogSnapshotV2,
  PluginInput,
  PluginRef,
  PluginTaskTarget,
} from "@best/contracts";
import type { PluginImportPreview } from "../../_lib/plugin-import";
import type { PluginBindings } from "../../_hooks/use-workspace-plugin-bindings";

export type PluginManagement = {
  readonly readTools?: PluginBindings;
  data: PluginCatalogSnapshot | null;
  // Management only. Neither this snapshot nor a declaration renews execution.
  readonly catalogV2?: PluginCatalogSnapshotV2 | null;
  readonly packageIssue?:
    "busy" | "conflict" | "timeout" | "unknown" | "unverified" | null;
  loading: boolean;
  busy: boolean;
  readonly waitingForLocalTasks?: boolean;
  error: string | null;
  refresh(): Promise<void>;
  create(input: PluginInput): Promise<boolean>;
  replace(ref: PluginRef, input: PluginInput): Promise<boolean>;
  setEnabled(ref: PluginRef, enabled: boolean): Promise<boolean>;
  remove(ref: PluginRef): Promise<boolean>;
  setPinned(
    ref: PluginRef,
    pinned: boolean,
    expectedPinsVersion: number,
  ): Promise<boolean>;
  reorder(pinnedIds: string[], expectedPinsVersion: number): Promise<boolean>;
  open(ref: PluginRef, trigger: HTMLElement, viewId?: string): void;
  packageSupported: boolean;
  // Display only. Registration does not grant permission to any view.
  hostedTargets?: readonly PluginTaskTarget[];
  previewPackage(installationId?: string): Promise<PluginImportPreview | null>;
  cancelPackage(): void;
  installPackage(
    preview: PluginImportPreview,
    readSupport?: "remote-read-v1",
  ): Promise<boolean>;
  upgradePackage(
    preview: PluginImportPreview,
    readSupport?: "remote-read-v1" | "none-v1",
  ): Promise<boolean>;
};

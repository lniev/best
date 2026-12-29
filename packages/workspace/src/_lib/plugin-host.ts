import type { ReactNode } from "react";
import type {
  PluginTaskTarget,
  PluginCatalogSnapshot,
  PluginRef,
  PluginResources,
  PluginTarget,
} from "@best/contracts";
import type {
  PluginTaskActions,
  PluginTaskIntent,
  PluginTaskRow,
} from "../plugin-task-host";
import type { Anchor } from "../plugin-tasks";
export type PluginHostStatus =
  | "loading"
  | "displayed"
  | "unsupported"
  | "denied"
  | "timeout"
  | "blocked"
  | "failed"
  | "expired";
export type PluginView = { focus(): void; close(): void };
export type PackageTarget = Readonly<Omit<PluginResources, "files">>;
export type PackageOpen = {
  container: HTMLElement;
  target: PackageTarget;
  resources: PluginResources;
  signal: AbortSignal;
  onStatus(status: PluginHostStatus): void;
  onReturn(): void;
};

export type PluginHost = {
  // The binding owns UI subscriptions only. Platform identity outlives a view.
  bindTasks?(binding: WorkspaceTaskBinding): WorkspaceTasks;
  openPackage?(options: PackageOpen): PluginView;
  open(options: {
    container: HTMLElement;
    target: PluginTarget;
    signal: AbortSignal;
    onStatus(status: PluginHostStatus): void;
    onReturn(): void;
  }): PluginView;
  openExternal(target: PluginTarget, signal: AbortSignal): Promise<boolean>;
  clearMcpAppData?(userId: number): void;
};

export type PluginTaskAnchor = Anchor;
export type WorkspaceTaskPrompt = Readonly<{
  installationId: string;
  kind: "launch" | "call" | "cancel" | "open" | "stop" | "clear" | "decide";
  viewId?: string;
  operation?: PluginTaskTarget;
  count?: number;
  allow?: boolean;
}>;
export type WorkspaceTaskBinding = {
  signal: AbortSignal;
  currentChat?(conversationId: string): boolean;
  approve(prompt: WorkspaceTaskPrompt, signal: AbortSignal): Promise<boolean>;
};
export type WorkspaceTaskOpen = Pick<
  PackageOpen,
  "container" | "signal" | "onStatus" | "onReturn"
> & {
  intent: PluginTaskIntent;
  readResources(
    target: PackageTarget,
    signal: AbortSignal,
  ): Promise<PluginResources>;
};
export type WorkspaceTasks = PluginTaskActions & {
  readonly hostedTargets: readonly PluginTaskTarget[];
  open(options: WorkspaceTaskOpen): PluginView;
  verified(data: PluginCatalogSnapshot, started: number): Promise<void>;
  suspend(): void;
  revoke(installationId: string): void;
  beginUpgrade(
    installationId: string,
    signal: AbortSignal,
  ): Promise<() => void>;
};

export type ChatPluginEntry = Readonly<{
  ref: PluginRef;
  viewId: string;
  name: string;
}>;
export type ChatPluginTasks = Pick<PluginTaskActions, "cards" | "watch"> & {
  readonly entries: readonly ChatPluginEntry[];
  open(
    entry: ChatPluginEntry,
    anchor: PluginTaskAnchor,
    trigger: HTMLElement,
  ): void;
  reopen(taskId: string, anchor: PluginTaskAnchor, trigger: HTMLElement): void;
};
export type WorkspaceTaskButtonProps = {
  rows: readonly PluginTaskRow[];
  active: boolean;
  className: string;
  open(trigger: HTMLElement): void;
};
export type WorkspaceTaskPanelProps = {
  mobile: boolean;
  rows: readonly PluginTaskRow[];
  actions: Pick<PluginTaskActions, "command" | "readResult">;
  names: ReadonlyMap<string, string>;
  taskId?: string;
  title?: string;
  status?: PluginHostStatus;
  viewport?: ReactNode;
  close(): void;
  showList(): void;
  reopen(taskId: string, trigger: HTMLElement): void;
};
export type WorkspaceTaskApprovalProps = {
  prompt: WorkspaceTaskPrompt;
  name: string;
  respond(allow: boolean, event: MouseEvent): void;
};

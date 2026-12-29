import type {
  PluginCatalogSnapshot,
  PluginHostCall,
  PluginHostResult,
  PluginSdkCapability,
  PluginSdkContext,
  PluginTaskSnapshot,
  PluginTaskResultPage,
  PluginTaskLease,
} from "@best/contracts";
import type {
  PackageTarget,
  PluginRuntimeDocument,
  Link,
  PluginRuntimeStatus,
} from "../plugin-runtime";
import type {
  Anchor,
  Call,
  TaskIdentity,
  TaskScope,
  TaskRow,
  TaskHost,
  Squares,
} from "../plugin-tasks";

export type PluginTaskIntent =
  | { kind: "sidebar"; target: PackageTarget }
  | { kind: "chat"; target: PackageTarget; anchor: Anchor }
  | { kind: "list"; taskId: string }
  | { kind: "card"; taskId: string; anchor: Anchor };
export type PluginTaskCommand =
  | { kind: "stop" | "clear"; taskId: string }
  | { kind: "decide"; taskId: string; promptId: string; allow: boolean };
export type PluginTaskApproval =
  | { kind: "launch"; intent: PluginTaskIntent; target: PackageTarget }
  | { kind: "call"; target: PackageTarget; instanceId: string; call: Call }
  | {
      kind: "cancel";
      target: PackageTarget;
      instanceId: string;
      taskId: string;
    }
  | { kind: "open"; target: PackageTarget; instanceId: string; viewId: string }
  | PluginTaskCommand;
export type PluginTaskHostOptions = {
  identity: TaskIdentity;
  current(): TaskScope | null;
  catalog(): PluginCatalogSnapshot | null;
  verifiedAt(): number;
  authorize(target: PackageTarget, capability: PluginSdkCapability): boolean;
  hostCall?(
    target: PackageTarget,
    input: PluginHostCall,
    signal: AbortSignal,
    instanceId: string,
  ): Promise<PluginHostResult>;
  verifyAnchor(anchor: Anchor, signal: AbortSignal): Promise<boolean>;
  approve(action: PluginTaskApproval, signal: AbortSignal): Promise<boolean>;
  hold(target: PackageTarget, signal: AbortSignal): Promise<number>;
  renew?(target: PackageTarget, signal: AbortSignal): Promise<PluginTaskLease>;
  squares?: Squares;
  promptTimeoutMs?: number;
  stopTimeoutMs?: number;
};
export type PluginTaskView = {
  readonly target: PackageTarget;
  readonly signal: AbortSignal;
  close(): void;
  attach(
    runtime: PluginRuntimeDocument,
    link: Link,
    platform: PluginTaskPlatform,
  ): void;
};
export type PluginTaskPlatform = {
  current(): boolean;
  context(): Pick<PluginSdkContext, "locale" | "theme" | "platform">;
  onStatus(status: PluginRuntimeStatus): void;
  openView(
    target: PackageTarget,
    signal: AbortSignal,
    prepareNext?: () => Promise<PluginTaskView>,
  ): Promise<boolean>;
};
export type PluginTaskRow = Readonly<
  Pick<
    TaskRow,
    "operation" | "canOpen" | "canRead" | "canCancel" | "prompt"
  > & {
    installationId: string;
    taskId: string;
    seq: number;
    state: PluginTaskSnapshot["state"];
    percent?: number;
    result?: "available" | "expired";
  }
>;
export type PluginTaskCard = Readonly<
  Pick<PluginTaskRow, "taskId" | "seq" | "state" | "percent" | "canOpen">
>;
export type PluginTaskActions = {
  list(): readonly PluginTaskRow[];
  watch(changed: () => void): () => void;
  cards(
    anchor: Anchor,
    signal: AbortSignal,
  ): Promise<readonly PluginTaskCard[]>;
  command(action: PluginTaskCommand, signal: AbortSignal): Promise<void>;
  readResult(
    query: { taskId: string; cursor?: string; limit?: number },
    signal: AbortSignal,
  ): Promise<PluginTaskResultPage>;
};
export type PluginTaskHost = PluginTaskActions &
  Pick<
    TaskHost,
    "refresh" | "suspend" | "revoke" | "beginUpgrade" | "dispose" | "settled"
  > & {
    prepare(
      intent: PluginTaskIntent,
      signal: AbortSignal,
    ): Promise<PluginTaskView>;
  };

import type {
  PluginCatalogSnapshot,
  PluginSdkCapability,
  PluginSdkClient,
  PluginSdkErrorCode,
  PluginServiceCall,
  PluginTaskCancelResult,
  PluginTaskResultPage,
  PluginTaskSnapshot,
  PluginTaskTarget,
} from "@best/contracts";
import type { PackageTarget } from "../_lib/plugin-host";
import type { CommitHooks } from "./admission";

export type { CommitHooks, PackageTarget };
export type Call = PluginServiceCall & { requestId: string };
export type BoundTasks = PluginSdkClient["tasks"] &
  PluginSdkClient["services"] & { disconnect(): void };
export type Anchor = Readonly<{ conversationId: string; messageId: string }>;
declare const verification: unique symbol;
export type VerifiedAnchor = Anchor & { readonly [verification]: true };
export type ViewBinding = {
  target: PackageTarget;
  instanceId: string;
  signal: AbortSignal;
  origin?: VerifiedAnchor;
  resumeTaskId?: string;
};
export type TaskRow = Readonly<{
  snapshot: PluginTaskSnapshot;
  target: PackageTarget;
  operation: PluginTaskTarget;
  anchor?: Anchor;
  canOpen: boolean;
  canCancel: boolean;
  canRead: boolean;
  prompt?: Readonly<{ id: string; expiresAt: number }>;
}>;
export type TaskScope = Readonly<{
  userId: number;
  loginScope: string;
  deviceScope: string;
}>;
export type TaskIdentity = TaskScope & { readonly signal: AbortSignal };
export type Execution = {
  check?(): void;
  signal: AbortSignal;
  checkpoint(completed: number, total: number): Promise<void>;
  confirm(): Promise<boolean>;
};
export type Squares = (
  count: number,
  run: Execution,
) => Promise<PluginTaskResultPage["items"]>;
// A pending admission owns its own reference until the writer hands it
// to execution. The installation lease outlives individual view signals.
export type TaskLease = {
  ready: Promise<void>;
  signal: AbortSignal;
  check(): number;
  activate(): void;
  release(): void;
};
export type HostDependencies = {
  identity: TaskIdentity;
  catalog(): PluginCatalogSnapshot | null;
  verifiedAt(): number;
  authorize(target: PackageTarget, capability: PluginSdkCapability): boolean;
  verifyAnchor(a: VerifiedAnchor, signal: AbortSignal): Promise<boolean>;
  approveCall(
    target: PackageTarget,
    call: Call,
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<boolean>;
  approveCancel?(
    target: PackageTarget,
    taskId: string,
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<boolean>;
  hold(target: PackageTarget, signal: AbortSignal): Promise<number>;
  acquire?(target: PackageTarget, until: number): TaskLease;
  squares?: Squares;
  promptTimeoutMs?: number;
  stopTimeoutMs?: number;
};

export type TaskRecord = Readonly<{
  key: string;
  fingerprint: string;
  target: PackageTarget;
  createdAt: number;
  snapshot: PluginTaskSnapshot;
  anchor?: Anchor;
}>;
export type TaskReceipt = Readonly<{
  key: string;
  fingerprint: string;
  status: "not_accepted" | "revoked";
}>;
export type StoredTask = TaskRecord | TaskReceipt;
export type TaskChange =
  | { kind: "create"; value: StoredTask }
  | {
      kind: "update";
      value: TaskRecord;
      expectedSeq: number;
      items?: PluginTaskResultPage["items"];
    }
  | { kind: "revoke"; installationId: string }
  | { kind: "purge" };

// A platform must hold exclusive ownership of this login/device partition.
// create is insert-only, update is compare-and-swap with atomic result storage.
// Revoke erases contents but keeps key + fingerprint as a blocked receipt.
// Abort rolls back only until the commit point. Never reject a known commit.
export type TaskStore = {
  scope: TaskScope;
  tag(value: string): Promise<string>;
  load(): Promise<readonly StoredTask[]>;
  commit(change: TaskChange, signal: AbortSignal): Promise<void>;
  // Only for the initial queued record. Hooks stay outside the stored data.
  // A rejection is ambiguous. Only an explicit clean rollback releases input.
  commitAdmission?(
    record: TaskRecord,
    signal: AbortSignal,
    hooks: CommitHooks,
  ): Promise<void | { rolledBack: TaskError }>;
  read(
    taskId: string,
    offset: number,
    limit: number,
  ): Promise<PluginTaskResultPage["items"]>;
};

export type TaskHost = {
  anchor(source: Anchor, signal: AbortSignal): Promise<VerifiedAnchor>;
  bind(b: ViewBinding): BoundTasks;
  list(): readonly TaskRow[];
  watch(changed: () => void): () => void;
  decide(taskId: string, promptId: string, allow: boolean): Promise<void>;
  stop(taskId: string): Promise<PluginTaskCancelResult>;
  clearResult(taskId: string): Promise<void>;
  refresh(): Promise<void>;
  suspend(): void;
  revoke(installationId: string): void;
  beginUpgrade(
    installationId: string,
    signal: AbortSignal,
  ): Promise<() => void>;
  dispose(): void;
  settled(): Promise<void>;
};

export class TaskError extends Error {
  readonly code: PluginSdkErrorCode;

  constructor(code: PluginSdkErrorCode) {
    super(code);
    this.code = code;
  }
}

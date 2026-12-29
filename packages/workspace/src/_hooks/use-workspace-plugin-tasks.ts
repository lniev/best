import {
  hasPluginPackageView,
  type PluginCatalogSnapshot,
  type StaticPluginInstallation,
} from "@best/contracts";
import type {
  ChatPluginEntry,
  PackageTarget,
  PluginTaskAnchor,
  WorkspaceTaskApprovalProps,
  WorkspaceTaskBinding,
  WorkspaceTaskOpen,
} from "../_lib/plugin-host";
import type { PluginTaskIntent } from "../plugin-task-host";
import type { PluginApi } from "../_lib/plugin-api";
import { pluginRef } from "./use-workspace-plugin-catalog";

export function chatEntries(data: PluginCatalogSnapshot): ChatPluginEntry[] {
  return data.list.flatMap((item) => {
    if (
      "binding" in item ||
      !item.enabled ||
      item.removing ||
      item.sdk?.sdkMajor !== 1
    )
      return [];
    return item.sdk.chatPanels
      .filter((view) => item.sdk?.views.includes(view))
      .map((viewId) => ({
        ref: pluginRef(item),
        viewId,
        name: item.name,
      }));
  });
}

export function taskTarget(
  item: StaticPluginInstallation,
  userId: number,
  viewId: string,
): PackageTarget {
  const { installationId, version, revisionId, packageDigest } = item;
  return Object.freeze({
    userId,
    installationId,
    version,
    revisionId,
    packageDigest,
    viewId,
  });
}

export function taskAnchor({ conversationId, messageId }: PluginTaskAnchor) {
  return Object.freeze({ conversationId, messageId });
}

export function sameIntent(a: PluginTaskIntent, b: PluginTaskIntent) {
  if (a.kind !== b.kind) return false;
  if (
    "anchor" in a &&
    "anchor" in b &&
    (a.anchor.conversationId !== b.anchor.conversationId ||
      a.anchor.messageId !== b.anchor.messageId)
  )
    return false;
  return "taskId" in a
    ? "taskId" in b && a.taskId === b.taskId
    : "target" in b &&
        a.target.viewId === b.target.viewId &&
        a.target.installationId === b.target.installationId &&
        a.target.version === b.target.version &&
        a.target.revisionId === b.target.revisionId &&
        a.target.packageDigest === b.target.packageDigest &&
        a.target.userId === b.target.userId;
}

// Only the trusted adapter receives this closure, after selecting an intent.
// It must resolve the actual target through prepare before calling it.
export function taskResources(
  api: Pick<PluginApi, "readPluginResources">,
  item: StaticPluginInstallation,
  userId: number,
  signal: AbortSignal,
  current: () => boolean,
): WorkspaceTaskOpen["readResources"] {
  return async (target, outer) => {
    const life = AbortSignal.any([signal, outer]);
    const { installationId, version, revisionId, packageDigest } = item;
    const { viewId } = target;
    const matches = (value: PackageTarget) =>
      value.userId === userId &&
      value.installationId === installationId &&
      value.version === version &&
      value.revisionId === revisionId &&
      value.packageDigest === packageDigest &&
      value.viewId === viewId;
    if (
      life.aborted ||
      !current() ||
      !matches(target) ||
      !hasPluginPackageView(item, viewId)
    )
      throw new Error("插件页面已失效。");
    const resources = await api.readPluginResources(
      installationId,
      { expectedVersion: version, revisionId, viewId },
      life,
    );
    if (life.aborted || !current() || !matches(resources))
      throw new Error("插件资源已失效。");
    return resources;
  };
}

function isPromptClick(event: MouseEvent, key: number) {
  try {
    // Use the native path during dispatch. A lookalike object with isTrusted
    // and a button-shaped target is not a browser event.
    const path = Event.prototype.composedPath.call(event);
    const button = path.find(
      (node): node is HTMLButtonElement => node instanceof HTMLButtonElement,
    );
    return (
      event.type === "click" &&
      event.isTrusted === true &&
      button?.isConnected &&
      !button.disabled &&
      !!button.closest(`[data-plugin-approval="${key}"]`)
    );
  } catch {
    return false;
  }
}

export type TaskApproval = WorkspaceTaskApprovalProps & { key: number };

export function createTaskApproval(
  signal: AbortSignal,
  current: () => PluginCatalogSnapshot | null,
  publish: (approval?: TaskApproval) => void,
) {
  let key = 0;
  let pending: { id: string; deny(): void } | undefined;
  const used = new WeakSet<MouseEvent>();
  function cancel(id?: string) {
    if (id === undefined || id === pending?.id) pending?.deny();
  }
  signal.addEventListener("abort", () => cancel(), { once: true });
  const approve: WorkspaceTaskBinding["approve"] = (request, outer) => {
    const { installationId, kind, viewId, operation, count, allow } = request;
    const prompt = Object.freeze({
      installationId,
      kind,
      viewId,
      operation,
      count,
      allow,
    });
    const id = prompt.installationId;
    const entry = () => current()?.list.find((i) => i.installationId === id);
    const item = entry();
    if (
      signal.aborted ||
      outer.aborted ||
      !item?.enabled ||
      "binding" in item ||
      item.removing ||
      !item.sdk ||
      document.hidden ||
      !navigator.onLine
    )
      return Promise.resolve(false);
    // A page cannot monopolize the prompt to prevent a trusted stop.
    if (prompt.kind === "stop") cancel();
    if (pending) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const deny = () => finish(false);
      function finish(allow: boolean) {
        if (pending?.deny !== deny) return;
        pending = undefined;
        outer.removeEventListener("abort", deny);
        publish();
        resolve(allow);
      }
      pending = { id, deny };
      outer.addEventListener("abort", deny, { once: true });
      publish({
        key: ++key,
        prompt,
        name: item.name,
        respond(allow, event) {
          if (pending?.deny !== deny) return;
          if (!allow) return deny();
          // A live click inside this exact trusted prompt is required. An
          // ordinary command, a replayed event or a script click cannot approve.
          const latest = entry();
          if (
            allow !== true ||
            signal.aborted ||
            outer.aborted ||
            document.hidden ||
            !document.hasFocus() ||
            !navigator.onLine ||
            !isPromptClick(event, key) ||
            used.has(event) ||
            !latest?.enabled ||
            "binding" in latest ||
            latest.removing ||
            latest.version !== item.version ||
            latest.revisionId !== item.revisionId ||
            latest.packageDigest !== item.packageDigest
          )
            return deny();
          used.add(event);
          finish(true);
        },
      });
    });
  };
  return { approve, cancel };
}

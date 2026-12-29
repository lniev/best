import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import type { AuthClient } from "@best/auth-client";
import {
  PLUGIN_SQUARES_TARGET,
  hasPluginPackageView,
  type PluginCatalogSnapshot,
  type PluginSdkCapability,
} from "@best/contracts";
import type {
  PackageTarget,
  PluginTaskRow,
  WorkspaceTaskBinding,
  WorkspaceTaskPrompt,
} from "@best/workspace";
import { verifyChatAnchor } from "@best/workspace/chat-anchor";
import type {
  PluginTaskApproval,
  PluginTaskHostOptions,
} from "@best/workspace/plugin-task-host";

function installation(data: PluginCatalogSnapshot | null, t: PackageTarget) {
  if (data?.userId !== t.userId) return;
  const item = data.list.find(
    (entry) => entry.installationId === t.installationId,
  );
  if (
    item &&
    !("binding" in item) &&
    item.enabled &&
    !item.removing &&
    item.version === t.version &&
    item.revisionId === t.revisionId &&
    item.packageDigest === t.packageDigest &&
    item.sdk?.sdkMajor === 1
  )
    return item;
}

export function validPage(
  data: PluginCatalogSnapshot | null,
  t: PackageTarget,
  sdk: boolean,
) {
  const item = installation(data, t);
  return (
    !!item &&
    hasPluginPackageView(item, t.viewId) &&
    item.sdk?.views.includes(t.viewId) === sdk
  );
}

// Card targets are declarative. They can open only their own declared panel.
export function permitted(
  data: PluginCatalogSnapshot | null,
  t: PackageTarget,
  c: PluginSdkCapability,
  registered: boolean,
) {
  const item = installation(data, t);
  if (
    !item?.sdk ||
    !item.requestedPermissions.some(
      (p) =>
        p.view === t.viewId && p.action === c.action && p.target === c.target,
    )
  )
    return false;
  const page =
    item.sdk.views.includes(t.viewId) && hasPluginPackageView(item, t.viewId);
  if (c.action === "views.open")
    return (
      hasPluginPackageView(item, c.target) &&
      (page ||
        item.sdk.taskCards.some(
          (card) => card.view === t.viewId && card.openView === c.target,
        ))
    );
  return registered && page && c.target === PLUGIN_SQUARES_TARGET;
}

export function taskPrompt(
  action: PluginTaskApproval,
  rows: readonly PluginTaskRow[],
): WorkspaceTaskPrompt | undefined {
  const { kind } = action;
  if ("target" in action) {
    const { installationId, viewId } = action.target;
    if (action.kind === "call") {
      const { call } = action;
      if (call.target !== PLUGIN_SQUARES_TARGET) return;
      return {
        kind,
        installationId,
        viewId,
        operation: call.target,
        count: call.input.count,
      };
    }
    return {
      kind,
      installationId,
      viewId: action.kind === "open" ? action.viewId : viewId,
    };
  }
  const row = rows.find((r) => r.taskId === action.taskId);
  if (row)
    return {
      kind,
      installationId: row.installationId,
      operation: row.operation,
      ...(action.kind === "decide" ? { allow: action.allow } : {}),
    };
}

export function chatVerifier(
  auth: AuthClient,
  binding: () => WorkspaceTaskBinding | undefined,
  current: () => boolean,
): PluginTaskHostOptions["verifyAnchor"] {
  const api = createGeneratedApi(createApiClient({ auth }));
  const options = (signal: AbortSignal) => ({
    signal,
    baseUrl: window.location.origin,
    timeoutMs: 10000,
    cache: "no-store" as const,
    replay: false as const,
  });
  return async (anchor, outer) => {
    const ui = binding();
    if (!ui) return false;
    const signal = AbortSignal.any([outer, ui.signal]);
    return verifyChatAnchor(anchor, signal, {
      current: (id) =>
        !signal.aborted &&
        binding() === ui &&
        current() &&
        ui.currentChat?.(id) === true,
      getConversation: (id, s) => api.getConversation(id, options(s)),
      listMessages: (id, q, s) => api.listMessages(id, q, options(s)),
    });
  };
}

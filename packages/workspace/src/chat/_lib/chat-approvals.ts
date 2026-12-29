import {
  isChatActivityActive,
  mcpApprovalListSchema,
  mcpDecisionSchema,
  type ChatActivityPart,
  type ChatMessageSkill,
  type McpApprovalPreviewV2,
  type McpDecision,
} from "@best/contracts";
import { freezePluginSnapshot } from "../../_lib/plugin-import";
import type { ChatPluginChoice } from "./chat-plugins";
import type { chatApprovalApi } from "./chat-approval-api";
import type { ChatMcpApi, ChatTool } from "./chat-mcp";

export type Confirmation = {
  preview: McpApprovalPreviewV2;
  readonly activityId?: string;
  pluginName?: string;
  decide: (decision: McpDecision["decision"]) => void;
};

type ApprovalTurn = {
  conversationId: string;
  modelId: string;
  modelName?: string;
  skill?: ChatMessageSkill | null;
  plugin?: ChatPluginChoice;
  approvals?: ReturnType<typeof chatApprovalApi>;
  selected: ChatTool[];
  retry: boolean;
  signal: AbortSignal;
  current: () => boolean;
  show: (value: Confirmation | undefined) => void;
  stop: () => void;
};

function matchesTurn(turn: ApprovalTurn, preview: McpApprovalPreviewV2) {
  if (
    preview.conversationId !== turn.conversationId ||
    preview.modelId !== turn.modelId ||
    (turn.modelName !== undefined && turn.modelName !== preview.modelName)
  )
    return false;
  const { source } = preview;
  const plugin = turn.plugin;
  if (source.kind === "plugin") {
    if (!plugin || turn.retry) return false;
    const at = plugin.options.plugin.at;
    return (
      source.installationId === at.installationId &&
      source.revisionId === at.expectedRevisionId &&
      plugin.selected.some(
        (t) =>
          t.link.linkId === source.linkId &&
          t.link.ref === source.ref &&
          t.link.toolId === preview.toolId &&
          t.link.revision === preview.revision &&
          t.connectionId === preview.connectionId &&
          t.serviceId === preview.serviceId &&
          t.service === preview.service &&
          t.name === preview.name &&
          t.origin === preview.origin &&
          t.hasCredential === preview.hasCredential,
      )
    );
  }
  if (
    source.kind === "skill" &&
    turn.skill &&
    (source.skill.id !== turn.skill.id ||
      source.skill.version !== turn.skill.version)
  )
    return false;
  const key = preview.toolId.split("@")[0];
  if (plugin?.selected.some((t) => t.link.toolId.split("@")[0] === key))
    return false;
  // Auto-activated skills and retries are resolved against the original source
  // by the server. No fresh client selection can grant a retry permission.
  const tool = turn.selected.find((item) => item.id.split("@")[0] === key);
  if (!tool) return turn.retry || preview.source.kind === "skill";
  return (
    tool.id === preview.toolId &&
    tool.transport === "streamable-http" &&
    tool.connectionId === preview.connectionId &&
    tool.serviceId === preview.serviceId &&
    tool.revision === preview.revision &&
    tool.name === preview.name &&
    tool.service === preview.service &&
    tool.hasCredential === preview.hasCredential
  );
}

// Only the authenticated, live POST can supply these events. Never derive a
// decision from an activity id, an SDK message, a transcript or a tool name.
export function watchApprovals(api: ChatMcpApi, turn: ApprovalTurn) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([api.signal, turn.signal, lifetime.signal]);
  const plugin = turn.plugin;
  const active = new Map<string, ChatActivityPart["data"]>();
  const consumed = new Set<string>();
  const origins = new Map<string, string>();
  const calls = new Map<string, string | null>();
  let assistantId: string | undefined;
  let shown: McpApprovalPreviewV2 | undefined;
  let read: AbortController | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let submitting = false;

  function live() {
    return (
      !signal.aborted && turn.current() && (!plugin || plugin.options.current())
    );
  }
  function clear() {
    clearTimeout(expiry);
    if (shown) {
      consumed.add(shown.approvalId);
      calls.set(shown.callId, null);
      shown = undefined;
      turn.show(undefined);
    }
  }
  function cancelRead() {
    clearTimeout(refresh);
    read?.abort();
    read = undefined;
  }
  function close() {
    lifetime.abort();
  }
  signal.addEventListener(
    "abort",
    () => {
      cancelRead();
      clear();
      active.clear();
      origins.clear();
      calls.clear();
      consumed.clear();
    },
    { once: true },
  );

  function fail() {
    if (signal.aborted) return;
    close();
    if (turn.current()) turn.stop();
  }

  function binding(p: McpApprovalPreviewV2) {
    return JSON.stringify([
      p.toolId,
      p.connectionId,
      p.serviceId,
      p.revision,
      p.origin,
      p.source,
      p.hasCredential,
      p.name,
      p.service,
      p.modelName,
      p.arguments,
    ]);
  }

  function activityFor(p: McpApprovalPreviewV2) {
    const entries = [...active].filter(
      ([, a]) =>
        a.kind === "mcp" &&
        a.service === p.service &&
        a.name === p.name &&
        a.status === (p.phase === "invoke" ? "pending" : "running") &&
        (a.inputCount === undefined ||
          a.inputCount === Object.keys(p.arguments).length),
    );
    return entries.length === 1 ? entries[0][0] : undefined;
  }

  function eligible(p: McpApprovalPreviewV2) {
    if (
      p.assistantId !== assistantId ||
      !matchesTurn(turn, p) ||
      consumed.has(p.approvalId) ||
      Date.parse(p.expiresAt) <= Date.now()
    )
      return false;
    if (
      p.phase === "invoke"
        ? calls.has(p.callId)
        : calls.get(p.callId) !== binding(p)
    )
      return false;
    const activity = activityFor(p);
    return (
      !!activity && (p.phase === "invoke" || origins.get(p.callId) === activity)
    );
  }

  async function list(cancel: AbortSignal): Promise<McpApprovalPreviewV2[]> {
    if (plugin) {
      if (!turn.approvals || turn.retry) throw new Error("确认不可用");
      return (await turn.approvals.listV2(cancel)).list;
    }
    return turn.approvals
      ? (await turn.approvals.list(cancel)).list
      : mcpApprovalListSchema.parse(await api.listMcpApprovals(cancel)).list;
  }

  async function decide(
    p: McpApprovalPreviewV2,
    decision: McpDecision["decision"],
  ) {
    if (submitting || shown !== p) return;
    if (!live() || !eligible(p)) return fail();
    const activity = activityFor(p)!;
    submitting = true;
    cancelRead();
    clear();
    try {
      const body = mcpDecisionSchema.parse({
        approvalId: p.approvalId,
        callId: p.callId,
        phase: p.phase,
        decision,
      });
      // Re-read the live pending attempt on the authenticated route. Never
      // submit a stale card while a poll or a change of source is in flight.
      const pending = await list(signal);
      if (!live()) return close();
      const exact = pending.filter(
        (item) => item.approvalId === p.approvalId || item.callId === p.callId,
      );
      if (
        exact.length !== 1 ||
        JSON.stringify(exact[0]) !== JSON.stringify(p) ||
        activityFor(p) !== activity ||
        Date.parse(p.expiresAt) <= Date.now()
      )
        return fail();
      const result = plugin
        ? await turn.approvals!.decideV2(body, signal)
        : await api.decideMcpApproval(body, signal);
      if (!live()) return;
      if (result !== null) return fail();
      if (p.phase === "invoke" && decision === "allow") {
        calls.set(p.callId, binding(p));
        origins.set(p.callId, activity);
      }
      submitting = false;
      void update();
    } catch {
      // An ambiguous decision must never be retried.
      fail();
    }
  }

  async function update() {
    cancelRead();
    if (!live()) return close();
    if (!active.size || submitting) return;
    const request = new AbortController();
    read = request;
    try {
      const response = await list(AbortSignal.any([signal, request.signal]));
      if (request.signal.aborted) return;
      if (!live()) return close();
      const pending = response.filter(eligible);
      if (
        new Set(pending.map((p) => p.approvalId)).size !== pending.length ||
        new Set(pending.map((p) => p.callId)).size !== pending.length
      )
        return fail();
      const current = pending.find((p) => p.approvalId === shown?.approvalId);
      if (current && JSON.stringify(current) !== JSON.stringify(shown))
        return fail();
      if (!current) {
        clear();
        const preview = pending.find(eligible);
        if (preview) {
          shown = preview;
          const activityId = activityFor(preview);
          turn.show({
            preview: freezePluginSnapshot(preview),
            // A retained card must lose its display link as soon as it clears.
            get activityId() {
              return shown === preview ? activityId : undefined;
            },
            pluginName:
              preview.source.kind === "plugin"
                ? plugin?.options.plugin.name
                : undefined,
            decide: (decision) => void decide(preview, decision),
          });
          expiry = setTimeout(
            fail,
            Math.max(0, Date.parse(preview.expiresAt) - Date.now()),
          );
        }
      }
      refresh = setTimeout(update, 1000);
    } catch {
      if (!request.signal.aborted) fail();
    }
  }

  function activity(id: string, part: ChatActivityPart) {
    const data = part.data;
    if (!live() || data.kind !== "mcp" || data.connection !== "remote") return;
    if (assistantId && id !== assistantId) return fail();
    assistantId = id;
    if (isChatActivityActive(data)) active.set(part.id, data);
    else active.delete(part.id);
    if (shown && !eligible(shown)) clear();
    void update();
  }
  plugin?.options.signal.addEventListener("abort", close, {
    once: true,
    signal,
  });
  return { activity, close };
}

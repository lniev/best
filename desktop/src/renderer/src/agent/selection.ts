import type { LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import { branchHead } from "./branch-state";
import { canStart, defaultChat, modelLabel } from "./engine-options";
import type { ModelLabels } from "./model-labels";

export type Selection = {
  draftId?: string;
  projectDraft?: boolean;
  conversationId?: string;
  projectId?: string;
  agentId?: LocalTask["agentId"];
  modelId?: string;
};

// A steer only carries text. Never redirect a staged model, permission
// change, guide request or attachment into the current native turn.
export function steerTarget(
  task: LocalTask | undefined,
  draft: Pick<LocalTask, "effort" | "fast"> & {
    agentId: LocalTask["agentId"] | undefined;
    modelId: string | undefined;
    permission: NonNullable<LocalTask["permission"]>;
    prompt: string;
    hasContext: boolean;
  },
) {
  if (
    task?.status !== "running" ||
    !task.steerable ||
    task.compact ||
    task.agentId !== draft.agentId ||
    task.modelId !== draft.modelId ||
    (task.permission ?? "workspace-write") !== draft.permission ||
    task.effort !== draft.effort ||
    !!task.fast !== !!draft.fast ||
    draft.hasContext ||
    /^\s*\/guide(?:\s|$)/.test(draft.prompt) ||
    !draft.prompt.trim()
  )
    return undefined;
  return task.id;
}

export function recentProjects(projects: LocalProject[]) {
  return [...projects].sort(
    (a, b) =>
      Number(!!a.projectless) - Number(!!b.projectless) ||
      (a.position ?? Infinity) - (b.position ?? Infinity) ||
      (a.folderPosition ?? 0) - (b.folderPosition ?? 0) ||
      Number(b.favorite) - Number(a.favorite) ||
      b.lastOpenedAt - a.lastOpenedAt,
  );
}

export function selectedAgentId(
  snapshot: Pick<LocalSnapshot, "tasks" | "agentChoices"> &
    Partial<Pick<LocalSnapshot, "branches">>,
  conversationId: string,
): LocalTask["agentId"] | undefined {
  const turns = snapshot.tasks.filter(
    (task) => task.conversationId === conversationId,
  );
  const branch = snapshot.branches?.find(
    (item) => item.id === conversationId,
  );
  const first = turns[0];
  if (!first) {
    if (!branch) return undefined;
    return (
      snapshot.agentChoices?.find(
        (choice) => choice.conversationId === conversationId,
      )?.agentId ?? branch.agentId
    );
  }
  if (first.agentId === "best-local") return "best-local";
  return (
    snapshot.agentChoices?.find(
      (choice) => choice.conversationId === conversationId,
    )?.agentId ?? turns.findLast((task) => task.agentId)?.agentId
  );
}

export function restoreSelection(snapshot: LocalSnapshot): Selection {
  const projectId =
    snapshot.projects.find((item) => item.id === snapshot.activeProjectId)
      ?.id ?? recentProjects(snapshot.projects)[0]?.id;
  const activeConversationId = snapshot.activeConversationId;
  const saved = snapshot.tasks.find(
    (task) =>
      task.conversationId === activeConversationId &&
      task.projectId === projectId,
  );
  const emptyBranch = activeConversationId
    ? snapshot.branches?.find(
        (item) =>
          item.id === activeConversationId && item.projectId === projectId,
      )
    : undefined;
  const preferred = defaultChat(snapshot);

  if (saved) {
    return {
      projectId,
      conversationId: saved.conversationId,
      agentId: selectedAgentId(snapshot, saved.conversationId),
    };
  }

  if (emptyBranch) {
    return {
      projectId,
      conversationId: emptyBranch.id,
      agentId: selectedAgentId(snapshot, emptyBranch.id),
    };
  }

  const selected =
    snapshot.agents.find((agent) => agent.id === preferred && canStart(agent))
      ?.id ?? snapshot.agents.find(canStart)?.id;

  return {
    projectId,
    conversationId: undefined,
    agentId: selected,
  };
}

export function conversations(tasks: LocalTask[]) {
  const byId = new Map<string, { first: LocalTask; latest: LocalTask }>();
  for (const task of tasks) {
    const id = task.conversationId;
    byId.set(id, { first: byId.get(id)?.first ?? task, latest: task });
  }
  return [...byId.values()].sort(
    (a, b) => b.latest.createdAt - a.latest.createdAt,
  );
}

export function resolveSelection(
  snapshot: LocalSnapshot,
  selection: Selection,
  labels?: ModelLabels,
) {
  const { tasks, projects, agents } = snapshot;
  const turns = tasks.filter(
    (task) =>
      task.conversationId === selection.conversationId &&
      task.projectId === selection.projectId,
  );
  const head = branchHead(snapshot, selection.conversationId);
  const first = turns[0] ?? (head?.projectId === selection.projectId ? head : undefined);
  const missing = !!selection.conversationId && !first;
  const projectId = first?.projectId ?? selection.projectId;
  const project = projectId
    ? projects.find((item) => item.id === projectId)
    : projects[0];
  // An existing conversation keeps its earlier turns untouched while the
  // next turn may run on a different (staged) agent. A retired conversation
  // never resolves to another agent.
  const agentId = first
    ? selectedAgentId(snapshot, first.conversationId)
    : selection.agentId;
  const retired = agentId === "best-local";
  const agent = retired
    ? undefined
    : agentId
      ? agents.find((item) => item.id === agentId)
      : agents.find(canStart);
  const agentTurns = agent ? turns.filter((t) => t.agentId === agent.id && !t.relocated) : [];
  const historyOnly = !!first && (!agent || retired);
  const hasConversation = !!first;
  const options = agent?.models ?? [];

  // A draft override is for the next turn. It only belongs to the selected
  // agent so a model chosen for one agent never leaks into another.
  const modelOverride =
    selection.modelId &&
    (selection.agentId === undefined || selection.agentId === agent?.id)
      ? selection.modelId
      : undefined;
  // A cancelled reservation or compaction must not replace the model used for
  // normal messages, and only the selected agent's turns count.
  const lastModel = agentTurns.findLast(
    (task) =>
      !task.compact &&
      task.status !== "cancelled" &&
      task.status !== "interrupted",
  )?.modelId;
  // Main intentionally withdraws its saved default while rechecking. Keep
  // targeting the same ID instead of sending a draft to the interim default.
  const refreshing = agent?.modelsRefreshing && agent.modelsLoaded === false;
  const priorDefault = refreshing ? labels?.get(agent.id)?.defaultId : undefined;
  const modelId =
    modelOverride ?? lastModel ?? priorDefault ?? agent?.defaultModelId ?? "default";
  const models =
    agent &&
    modelId === lastModel &&
    agent.modelsLoaded === undefined &&
    !options.some((item) => item.id === modelId)
      ? [...options, { id: modelId, name: modelId }]
      : options;
  const model = models.find((item) => item.id === modelId);
  const displayModelId = !model && refreshing ? modelId : undefined;
  // An unsent draft has no history to keep its target stable. Give it the
  // same explicit choice as a picker click, so a failed check or removal
  // cannot silently redirect the prompt to the provider's default.
  const pinnedDraft =
    displayModelId && priorDefault && !modelOverride && !lastModel && agent
      ? { ...selection, agentId: agent.id, modelId: priorDefault }
      : undefined;

  const executing = tasks.filter((item) =>
    ["running", "waiting"].includes(item.status),
  );
  // Task controls follow this conversation. File mutations and permission
  // changes still need to account for the whole project.
  const projectBusy = executing.some((item) => item.projectId === project?.id);
  const running = turns.find(
    (item) => item.status === "running" || item.status === "waiting",
  );
  const queueable =
    !!running &&
    !running.compact &&
    (!!agent?.resume || agentTurns.length === 0);
  const queued = turns.filter((item) => item.status === "queued");
  const pending = turns.some((item) =>
    ["running", "waiting", "scheduled", "queued"].includes(item.status),
  );
  const approval =
    snapshot.approval?.taskId &&
    turns.some((item) => item.id === snapshot.approval?.taskId)
      ? snapshot.approval
      : undefined;
  function unavailableReason() {
    if (missing) return "原会话已不可用，请新建会话。";
    if (retired) return "Everon Local 已下线，此会话仅供查看。";
    if (historyOnly) return "原 Agent 不可用，此会话仅供查看。";
    if (!agent && !hasConversation) return "尚无可用的本机 Agent，请前往 Agent 管理。";
    const issue = agentTurns.find((task) => task.resumeIssue)?.resumeIssue;
    if (issue && !pending) return issue;
    if (!agent?.available)
      return (
        agent?.reason ||
        (hasConversation && !agentTurns.length
          ? "当前 Agent 不可用，请切换到其他可用 Agent。"
          : "此 Agent 暂时不可用。")
      );
    if (agent.enabled === false) return "请在 Agent 管理中启用该程序。";
    if (agentTurns.length && !pending && !agent.resume)
      return "此 Agent 不支持续接，请新建会话。";
    // Let the user keep typing during verification. Both composers still
    // require a real model to send; never put a retired choice back in models.
    if (!model && agent.modelsLoaded === false) {
      if (agent.modelsRefreshing) return;
      return "暂时无法核验模型，请刷新模型列表。";
    }
    if (agentTurns.length && !model)
      return "原模型不可用，请选择其他可用模型。";
    if (!hasConversation && modelId && !model && options.length)
      return "所选模型不可用，请重新选择模型。";
  }

  return {
    agent,
    agentId,
    retired,
    project,
    historyOnly,
    models,
    model,
    pinnedDraft,
    displayModelId,
    displayName: displayModelId
      ? modelLabel(agent?.id, displayModelId, options, labels)
      : undefined,
    turns,
    agentTurns,
    first,
    running,
    projectBusy,
    queueable,
    queued,
    executing,
    pending,
    approval,
    unavailable: unavailableReason(),
  };
}

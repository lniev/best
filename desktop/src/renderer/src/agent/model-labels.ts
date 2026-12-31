import type { LocalAgentInfo, LocalSnapshot } from "@best/desktop-sdk";

// Presentation only. Never restore catalog rows, capabilities or permissions
// from the previous listing. Each client owns this map for a single session.
type AgentLabels = {
  defaultId?: string;
  names: ReadonlyMap<string, string>;
};
export type ModelLabels = ReadonlyMap<LocalAgentInfo["id"], AgentLabels>;

function active(agent: LocalAgentInfo) {
  return agent.available && agent.enabled !== false && agent.login !== "signed-out";
}

export function refreshingLabels(
  previous: LocalSnapshot | undefined,
  next: LocalSnapshot,
  held?: ModelLabels,
): ModelLabels | undefined {
  if (!previous || previous.userId !== next.userId) return;
  // Streaming batches leave agents untouched. Do not walk the catalog per delta.
  if (previous.agents === next.agents) return held;
  const labels = new Map<LocalAgentInfo["id"], AgentLabels>();
  for (const agent of next.agents) {
    if (!agent.modelsRefreshing || agent.modelsLoaded !== false || !active(agent))
      continue;
    const prior = previous.agents.find(row => row.id === agent.id);
    if (!prior || !active(prior)) continue;
    const existing = held?.get(agent.id);
    if (existing) labels.set(agent.id, existing);
    else if (prior.modelsLoaded !== false) {
      labels.set(agent.id, {
        defaultId: prior.defaultModelId,
        names: new Map(prior.models.map(row => [row.id, row.name])),
      });
    }
  }
  return labels.size ? labels : undefined;
}

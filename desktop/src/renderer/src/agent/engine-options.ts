import type {
  LocalAgentInfo,
  LocalSnapshot,
  LocalTask,
  DesktopAgentId,
} from "@best/desktop-sdk";
import { LOCAL_PROFILE_ID } from "../../../shared/local-profile";
import type { ModelLabels } from "./model-labels";

export function canStart(agent: LocalAgentInfo): boolean {
  return (
    agent.id !== "best-local" && agent.available && agent.enabled !== false
  );
}

export function defaultChat(
  snapshot: Pick<LocalSnapshot, "defaultAgentId" | "agents"> &
    Partial<Pick<LocalSnapshot, "userId">>,
): DesktopAgentId | undefined {
  if (snapshot.userId === LOCAL_PROFILE_ID) {
    const preferred = snapshot.agents.find((agent) => agent.id === snapshot.defaultAgentId);
    return preferred && canStart(preferred)
      ? preferred.id
      : snapshot.agents.find(canStart)?.id;
  }
  if (snapshot.defaultAgentId === "best-local") {
    return snapshot.agents.find(canStart)?.id;
  }
  return snapshot.defaultAgentId;
}

export function agentLabel(
  id: DesktopAgentId | undefined,
  name?: string,
): string {
  if (id === "best-local") return "Everon Local";
  if (id === "cloud") return "Everon Cloud";
  return name || id || "Agent";
}

export function modelLabel(
  agentId: LocalTask["agentId"] | undefined,
  id: string,
  models?: readonly { name: string; id: string }[],
  labels?: ModelLabels,
): string {
  if (agentId === "best-local") return "历史平台模型";
  if (id === "default") return "默认";
  return models?.find((model) => model.id === id)?.name ||
    (agentId && labels?.get(agentId)?.names.get(id)) || id;
}

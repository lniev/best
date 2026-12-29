import type {
  LocalAgentInfo,
  LocalSnapshot,
  LocalTask,
  DesktopAgentId,
} from "@best/desktop-sdk";

export function canStart(agent: LocalAgentInfo): boolean {
  return (
    agent.id !== "best-local" && agent.available && agent.enabled !== false
  );
}

export function defaultChat(
  snapshot: Pick<LocalSnapshot, "defaultAgentId" | "agents">,
): DesktopAgentId | undefined {
  if (snapshot.defaultAgentId === "best-local") {
    return snapshot.agents.find(canStart)?.id;
  }
  return snapshot.defaultAgentId;
}

export function agentLabel(
  id: DesktopAgentId | undefined,
  name?: string,
): string {
  if (id === "best-local") return "Best Local";
  if (id === "cloud") return "Best Cloud";
  return name || id || "Agent";
}

export function modelLabel(
  agentId: LocalTask["agentId"] | undefined,
  id: string,
  models?: readonly { name: string; id: string }[],
): string {
  if (agentId === "best-local") return "历史平台模型";
  if (id === "default") return "默认";
  return models?.find((model) => model.id === id)?.name || id;
}

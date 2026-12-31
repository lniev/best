import type { Ref } from "react";
import type { DesktopAgentId, LocalSnapshot } from "@best/desktop-sdk";
import { AgentChooser } from "@best/workspace/agent-picker";
import { canStart, agentLabel, defaultChat } from "./engine-options";
import { recentProjects } from "./selection";
import { AgentIcon } from "./management/agent-icon";

export function AgentPicker({
  ref, snapshot, current, projectId, disabled, cloudBusy, manage, start,
}: {
  ref?: Ref<{ open(): void }>;
  snapshot: LocalSnapshot;
  current?: DesktopAgentId;
  projectId?: string;
  disabled: boolean;
  cloudBusy?: boolean;
  manage(): void;
  start(id: DesktopAgentId, projectId?: string): void;
}) {
  const projects = recentProjects(snapshot.projects).map(project => ({
    id: project.id,
    name: project.alias || project.name,
  }));
  const primary = projects.find(project => project.id === projectId) ?? projects[0];
  return (
    <AgentChooser
      ref={ref}
      agents={[
        { id: "cloud", name: "Everon Cloud", disabled: cloudBusy },
        ...snapshot.agents.filter(canStart),
      ]}
      projects={projects}
      projectId={primary?.id}
      current={current}
      defaultId={defaultChat(snapshot)}
      disabled={disabled}
      label={current ? agentLabel(current, snapshot.agents.find(a => a.id === current)?.name) : "选择 Agent"}
      renderIcon={(id, size) => <AgentIcon agent={id} size={size} />}
      onChoose={(id, target) => start(id, target ?? undefined)}
      onManage={manage}
    />
  );
}

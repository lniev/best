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
  start(id: DesktopAgentId, projectId?: string | null): void;
}) {
  const folders = recentProjects(snapshot.projects.filter(p => !p.projectless));
  const active = snapshot.projects.find(p => p.id === projectId);
  const primary = active?.projectless ? undefined : folders.find(p =>
    active?.workspaceId ? p.workspaceId === active.workspaceId : p.id === projectId,
  ) ?? folders[0];
  const projects = folders.map(project => ({
    id: project.id,
    name: [
      project.workspaceName && project.workspaceName !== (project.alias || project.name)
        ? project.workspaceName + " / " : "",
      project.alias || project.name,
      project.folderPosition === 0 && folders.some(p => p.workspaceId === project.workspaceId && p.id !== project.id)
        ? "（主目录）" : "",
    ].join(""),
  }));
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
      onChoose={start}
      onManage={manage}
    />
  );
}

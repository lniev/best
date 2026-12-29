import type { ComponentProps } from "react";
import type { LocalSnapshot } from "@best/desktop-sdk";
import { AgentManagement as SharedAgentManagement } from "@best/workspace";
import type { Action } from "../client";
import { AgentIcon } from "./agent-icon";
import { searchAgentPickerEntries } from "./agent-picker-search";

export { AgentIcon };

type Props = Omit<ComponentProps<typeof SharedAgentManagement>, "desktop"> & {
  snapshot: LocalSnapshot;
  send(command: Action): Promise<LocalSnapshot | undefined>;
};

export function AgentManagement({ snapshot, send, ...props }: Props) {
  return (
    <SharedAgentManagement
      {...props}
      desktop={{
        agents: snapshot.agents,
        defaultAgentId: snapshot.defaultAgentId,
        scheduled: snapshot.tasks.filter((task) => task.status === "scheduled")
          .length,
        Icon: AgentIcon,
        search: searchAgentPickerEntries,
        request: async (command) => !!(await send(command)),
      }}
    />
  );
}

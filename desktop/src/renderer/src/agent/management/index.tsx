import type { ComponentProps } from "react";
import type { LocalSnapshot } from "@best/desktop-sdk";
import { AgentManagement as SharedAgentManagement } from "@best/workspace";
import type { Action } from "../client";
import { defaultChat } from "../engine-options";
import { AgentIcon } from "./agent-icon";
import { searchAgentPickerEntries } from "@best/workspace/agent-picker-search";

export { AgentIcon };

type Props = Omit<ComponentProps<typeof SharedAgentManagement>, "desktop"> & {
  snapshot: LocalSnapshot;
  requestLogin?(): void;
  send(command: Action): Promise<LocalSnapshot | undefined>;
};

export function AgentManagement({ snapshot, send, requestLogin, ...props }: Props) {
  return (
    <SharedAgentManagement
      {...props}
      models={requestLogin ? undefined : props.models}
      checkingModels={!requestLogin && props.checkingModels}
      reloadModels={requestLogin ?? props.reloadModels}
      desktop={{
        agents: snapshot.agents,
        defaultAgentId: defaultChat(snapshot),
        scheduled: snapshot.tasks.filter((task) => task.status === "scheduled")
          .length,
        Icon: AgentIcon,
        search: searchAgentPickerEntries,
        request: async (command) => {
          if (requestLogin && command.op === "defaultAgent" && command.agentId === "cloud") {
            requestLogin();
            return false;
          }
          return !!(await send(command));
        },
      }}
    />
  );
}

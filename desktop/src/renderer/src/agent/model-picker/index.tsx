import type { LocalTask } from "@best/desktop-sdk";
import { ModelPicker as SharedPicker, type ModelPickerProps } from "@best/workspace/model-picker";
import { AgentIcon } from "../management/agent-icon";

export { effortLabel, type ModelChoice } from "@best/workspace/model-picker";

export function ModelPicker(props: ModelPickerProps<LocalTask["agentId"]>) {
  return (
    <SharedPicker
      {...props}
      renderAgent={(agent, size) => <AgentIcon agent={agent} size={size} />}
      waitForEfforts={props.agentId === "kimi"}
    />
  );
}

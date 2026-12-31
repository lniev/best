import { createPortal } from "react-dom";
import { ComputerApprovalDialog } from "@best/workspace/computer-approval";
import { useComputerUse } from "./context";

export function ComputerApproval() {
  const { state, pending, issue, run } = useComputerUse();
  const approval = state?.approval;
  if (!approval) return null;
  const root = document.querySelector("#root > [data-light]") ?? document.body;
  const taskId = state.taskId;
  return createPortal(
    <ComputerApprovalDialog
      key={approval.id}
      requestId={approval.id}
      agentName={state.agentName}
      action={state.action}
      message={approval.message}
      choices={approval.choices}
      pending={pending}
      issue={issue}
      onDecide={choice => run({ op: "decide", id: approval.id, choice })}
      onStop={taskId ? () => run({ op: "stop", taskId }) : undefined}
    />,
    root,
  );
}

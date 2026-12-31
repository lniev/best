import { createContext, useContext } from "react";
import type { LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import { CommandApproval, QuestionCard } from "@best/workspace/approval-card";
import type { Action } from "./client";
import { display } from "../review/review";

export const LiveApproval = createContext<LocalSnapshot["approval"]>(undefined);

// Only one visible composer owns the live request. Neither task history nor
// an assistant message can provide the buttons or their decision identifiers.
export function TaskApproval({
  task,
  disabled,
  send,
}: {
  task: LocalTask;
  disabled: boolean;
  send(action: Action): void;
}) {
  const approval = useContext(LiveApproval);
  if (!approval || task.id !== approval.taskId || task.status !== "waiting")
    return null;
  if (approval.questions) {
    return (
      <QuestionCard
        key={approval.id}
        binding={{ approvalId: approval.id, taskId: task.id }}
        questions={approval.questions}
        source={display(approval.source)}
        expiresAt={approval.expiresAt}
        disabled={disabled}
        onAnswer={answers => send({ op: "answerQuestions", approvalId: approval.id, answers })}
      />
    );
  }
  return (
    <CommandApproval
      key={approval.id}
      binding={{ approvalId: approval.id, taskId: task.id }}
      title={display(approval.title)}
      source={display(approval.source)}
      detail={display(approval.detail)}
      remember={approval.remember && display(approval.remember)}
      persist={approval.persist && display(approval.persist)}
      expiresAt={approval.expiresAt}
      allowNetwork={approval.allowNetwork}
      disabled={disabled}
      onDecision={(choice, network) => send({
        op: "decide", approvalId: approval.id, choice,
        ...(network ? { network: true as const } : {}),
      })}
    />
  );
}

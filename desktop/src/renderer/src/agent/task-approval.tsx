/// <reference types="vite/client" />
import { createContext, useContext, useState } from "react";
import { ShieldQuestion } from "lucide-react";
import type { LocalCommand, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import type { Action } from "./client";
import { display } from "../review/review";
import styles from "./task-approval.module.css";

type Choice = Extract<LocalCommand, { op: "decide" }>["choice"];
export const LiveApproval = createContext<LocalSnapshot["approval"]>(undefined);

const labels: Record<Choice, string> = {
  deny: "拒绝",
  once: "仅本次允许",
  session: "本会话允许",
  project: "本项目始终允许",
};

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
  return (
    <ApprovalCard
      key={approval.id}
      approval={approval}
      taskId={task.id}
      disabled={disabled}
      send={send}
    />
  );
}

function ApprovalCard({
  approval,
  taskId,
  disabled,
  send,
}: {
  approval: NonNullable<LocalSnapshot["approval"]>;
  taskId: LocalTask["id"];
  disabled: boolean;
  send(action: Action): void;
}) {
  const [allowNetwork, setAllowNetwork] = useState(false);
  const { id, title, source, detail, remember, persist } = approval;
  const network = approval.allowNetwork === true;
  const projectScope = Boolean(persist) && !network;
  const primary = projectScope ? "project" : "once";
  const action = (choice: Choice) => {
    const allow = network && choice !== "deny" && allowNetwork;
    return (
      <button
        type="button"
        disabled={disabled}
        data-approval-id={id}
        data-approval-choice={choice}
        data-primary={choice === primary ? "true" : undefined}
        data-approval-network={
          network ? (allow ? "allow" : "deny") : undefined
        }
        onClick={() =>
          send({
            op: "decide",
            approvalId: id,
            choice,
            ...(allow ? { network: true as const } : {}),
          })
        }
        onKeyDown={(event) => {
          if (
            event.repeat ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            event.preventDefault();
        }}
      >
        {labels[choice]}
      </button>
    );
  };
  return (
    <section
      aria-label="确认本次操作"
      data-approval-task={taskId}
      className={styles.card}
    >
      <header aria-live="polite">
        <ShieldQuestion aria-hidden />
        <strong>{display(title)}</strong>
      </header>
      <bdi title={display(source)}>{display(source)}</bdi>
      <pre dir="ltr" tabIndex={0} aria-label="操作详情">
        {display(detail)}
      </pre>
      {projectScope && persist ? (
        <p className={styles.persist}>{display(persist)}</p>
      ) : (
        <p>{remember ? display(remember) : "此请求仅允许本次授权。"}</p>
      )}
      {network && (
        <label className={styles.network}>
          <input
            type="checkbox"
            checked={allowNetwork}
            disabled={disabled}
            onChange={(event) => setAllowNetwork(event.target.checked)}
          />
          允许此脚本访问外网
        </label>
      )}
      <footer>
        {action("deny")}
        {projectScope && action("once")}
        {remember && action("session")}
        {projectScope ? action("project") : action("once")}
      </footer>
    </section>
  );
}

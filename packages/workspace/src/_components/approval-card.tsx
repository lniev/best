import { useEffect, useId, useState, type ReactNode, type Ref } from "react";
import type { LocalCommand } from "@best/contracts";
import { Button } from "@best/ui/button";
import { Globe, Send, ShieldQuestion } from "lucide-react";
import css from "./approval-card.module.css";

const icons = { command: ShieldQuestion, invoke: Globe, release: Send };

type CardProps = {
  kind: keyof typeof icons;
  title: string;
  taskId?: string;
  expiresAt?: number;
  detailsRef?: Ref<HTMLDivElement>;
  children: ReactNode | ((expired: boolean) => ReactNode);
  actions(expired: boolean): ReactNode;
};

export function ApprovalCard({ kind, title, taskId, expiresAt, detailsRef, children, actions }: CardProps) {
  const heading = useId();
  const Icon = icons[kind];
  const [now, setNow] = useState(Date.now);
  const timed = expiresAt !== undefined;
  const seconds = timed && Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : 0;
  const expired = timed && !seconds;
  useEffect(() => {
    if (!timed || expired) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [timed, expired, expiresAt]);
  return (
    <section data-approval-card={kind} data-approval-task={taskId} className={css.card}
      aria-label={kind === "command" ? "确认本次操作" : undefined}
      aria-labelledby={kind === "command" ? undefined : heading}>
      <header>
        <Icon aria-hidden />
        <h2 id={heading} role="status">{title}</h2>
        {timed && (
          <span role="timer" data-urgent={seconds <= 30}
            title={kind === "command" ? "等待审批不计入任务执行时限。到期将拒绝本次操作。" : undefined}>
            {expired ? "审批已超时" : Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " 后失效"}
          </span>
        )}
      </header>
      <div ref={detailsRef} className={css.body} tabIndex={0} role="region" aria-label="本次授权详情">
        {typeof children === "function" ? children(expired) : children}
      </div>
      <footer onKeyDown={event => {
        if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) event.preventDefault();
      }}>
        {actions(expired)}
      </footer>
    </section>
  );
}

type Choice = Extract<LocalCommand, { op: "decide" }>["choice"];
const labels: Record<Choice, string> = {
  deny: "拒绝", once: "仅本次允许", session: "本会话允许", project: "本项目始终允许",
};

type CommandProps = {
  title: string;
  source: string;
  detail: string;
  remember?: string;
  persist?: string;
  expiresAt?: number;
  allowNetwork?: boolean;
  disabled?: boolean;
  binding?: { approvalId: string; taskId: string };
  onDecision(choice: Choice, network: boolean): void;
};

// The workspace never issues a grant. Only a live desktop binding adds the
// gesture attributes consumed by preload. Examples use local state only.
export function CommandApproval({
  title, source, detail, remember, persist, expiresAt, allowNetwork, disabled, binding, onDecision,
}: CommandProps) {
  const [network, setNetwork] = useState(false);
  const project = !!persist && !allowNetwork;
  const primary = project ? "project" : "once";
  function action(choice: Choice, expired: boolean) {
    const allow = !!allowNetwork && choice !== "deny" && network;
    return (
      <Button type="button" variant={choice === primary ? "default" : choice === "deny" ? "ghost" : "outline"}
        disabled={disabled || expired}
        data-approval-id={binding?.approvalId}
        data-approval-choice={binding && choice}
        data-primary={choice === primary || undefined}
        data-approval-network={binding && allowNetwork ? (allow ? "allow" : "deny") : undefined}
        onClick={event => {
          if (event.detail > 1 || disabled || expired ||
              (expiresAt !== undefined && !(expiresAt > Date.now()))) return;
          onDecision(choice, allow);
        }}>
        {labels[choice]}
      </Button>
    );
  }
  return (
    <ApprovalCard kind="command" title={title} taskId={binding?.taskId} expiresAt={expiresAt}
      actions={expired => (
        <>
          {action("deny", expired)}
          {project && action("once", expired)}
          {remember && action("session", expired)}
          {action(primary, expired)}
        </>
      )}>
      {expired => (
        <>
          <bdi className={css.source} title={source}>{source}</bdi>
          <pre dir="ltr" tabIndex={0} aria-label="操作详情">{detail}</pre>
          <p className={project ? css.persist : undefined}>
            {project ? persist : remember || "此请求仅允许本次授权。"}
          </p>
          {allowNetwork && (
            <label className={css.network}>
              <input type="checkbox" checked={network} disabled={disabled || expired}
                onChange={event => setNetwork(event.currentTarget.checked)} />
              允许此脚本访问外网
            </label>
          )}
        </>
      )}
    </ApprovalCard>
  );
}

import { Button, IconButton } from "@best/ui/button";
import { Tooltip } from "@best/ui/tooltip";
import { ListChecks, ShieldCheck } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type {
  WorkspaceTaskApprovalProps,
  WorkspaceTaskButtonProps,
} from "../../_lib/plugin-host";
import { approvalText } from "./task-display";
import styles from "./tasks.module.css";

export function PluginTaskButton({
  rows,
  active,
  className,
  open,
}: WorkspaceTaskButtonProps) {
  const waiting = rows.filter(
    (row) => row.state === "waiting_user" && row.prompt,
  ).length;
  const label = waiting ? `插件任务，${waiting} 项等待确认` : "插件任务";
  return (
    <Tooltip label={label} side="right">
      <IconButton
        type="button"
        className={className}
        aria-expanded={active}
        aria-label={label}
        onClick={event => open(event.currentTarget)}
      >
        <ListChecks aria-hidden />
        {waiting > 0 && <span className={styles.dot} aria-hidden />}
      </IconButton>
    </Tooltip>
  );
}

export function PluginTaskApproval({
  prompt,
  name,
  respond,
}: WorkspaceTaskApprovalProps) {
  const { action, detail } = approvalText(prompt);
  const box = useRef<HTMLElement>(null);
  const decline = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const root = box.current;
    root?.focus({ preventScroll: true });
    return () => {
      if (
        previous instanceof HTMLElement &&
        previous.isConnected &&
        root?.contains(document.activeElement)
      )
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <section
      ref={box}
      role="dialog"
      aria-label="确认本次操作"
      tabIndex={-1}
      className={styles.approval}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          event.stopPropagation();
          decline.current?.focus();
        }
      }}
    >
      <h2>
        <ShieldCheck size={17} aria-hidden />
        Everon 操作确认
      </h2>
      <p>
        <bdi>{name}</bdi>
      </p>
      <p>{detail}</p>
      <div className={styles.buttons}>
        <Button
          type="button"
          variant="outline"
          ref={decline}
          onClick={(event) => {
            if (event.nativeEvent.isTrusted && event.detail < 2) respond(false, event.nativeEvent);
          }}
        >
          取消
        </Button>
        {action && (
          <Button
            type="button"
            variant={prompt.kind === "clear" || prompt.kind === "stop" ? "destructive" : "default"}
            onClick={(event) => {
              if (event.nativeEvent.isTrusted && event.detail < 2) respond(true, event.nativeEvent);
            }}
          >
            {action}
          </Button>
        )}
      </div>
    </section>
  );
}

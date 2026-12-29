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
  return (
    <button
      type="button"
      className={className}
      aria-expanded={active}
      aria-label={waiting ? `插件任务，${waiting} 项等待确认` : "插件任务"}
      onClick={(event) => open(event.currentTarget)}
    >
      <ListChecks size={19} aria-hidden />
      {waiting > 0 && <span className={styles.dot} aria-hidden />}
    </button>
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
        if (event.key === "Escape") {
          event.stopPropagation();
          decline.current?.focus();
        }
      }}
    >
      <h2>
        <ShieldCheck size={17} aria-hidden />
        Best 操作确认
      </h2>
      <p>
        <bdi>{name}</bdi>
      </p>
      <p>{detail}</p>
      <div className={styles.buttons}>
        <button
          type="button"
          ref={decline}
          onClick={(event) => {
            if (event.nativeEvent.isTrusted) respond(false, event.nativeEvent);
          }}
        >
          取消
        </button>
        {action && (
          <button
            type="button"
            className={styles.primary}
            onClick={(event) => {
              if (event.nativeEvent.isTrusted) respond(true, event.nativeEvent);
            }}
          >
            {action}
          </button>
        )}
      </div>
    </section>
  );
}

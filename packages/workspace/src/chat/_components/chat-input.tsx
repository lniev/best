import type { ReactNode } from "react";
import { ArrowUp, Clock3, LoaderCircle, Square } from "lucide-react";
import { InputGroup } from "@best/ui/input-group";
import styles from "./chat.module.css";

export { InputGroupTextarea as ChatTextArea } from "@best/ui/input-group";

// Form submission, tool availability and approvals belong to each transport.
export function ChatInput({
  children,
  controls,
  sending,
  canSend,
  canStop,
  onStop,
  scheduled,
  submitLabel,
  disabled,
}: {
  children: ReactNode;
  controls: ReactNode;
  sending: boolean;
  canSend: boolean;
  canStop: boolean;
  onStop(): void;
  scheduled?: boolean;
  submitLabel?: string;
  disabled?: boolean;
}) {
  const action = canStop
    ? "停止生成"
    : sending
      ? "发送中"
      : scheduled
        ? "预约"
        : (submitLabel ?? "发送");
  return (
    <InputGroup className={styles.composer} aria-label="编辑消息">
      {children}
      <div className={styles.footrow}>
        {controls}
        <button
          key={canStop ? "stop" : "send"}
          className={styles.send}
          title={action}
          aria-label={action}
          type={canStop ? "button" : "submit"}
          onClick={
            canStop
              ? (event) => {
                  event.preventDefault();
                  onStop();
                }
              : undefined
          }
          disabled={disabled || (!canStop && !canSend)}
        >
          {canStop ? (
            <Square aria-hidden fill="currentColor" size={13} />
          ) : sending ? (
            <LoaderCircle className={styles.spin} aria-hidden />
          ) : scheduled ? (
            <Clock3 aria-hidden />
          ) : (
            <ArrowUp aria-hidden />
          )}
        </button>
      </div>
    </InputGroup>
  );
}

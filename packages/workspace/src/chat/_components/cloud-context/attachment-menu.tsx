import { IconButton } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import { Plus } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import styles from "./cloud.module.css";

export function AttachmentMenu({
  label, title = label, disabled, children,
}: {
  label: string;
  title?: string;
  disabled?: boolean;
  children(close: (transferFocus?: boolean) => void): ReactNode;
}) {
  const [state, setState] = useState<"open" | "closed" | "transfer">("closed");
  const open = state === "open";
  const host = useRef<HTMLDivElement>(null);
  const anchor = useCallback(
    () => host.current?.closest("[data-chat-composer]") ?? host.current,
    [],
  );
  if (open && disabled) setState("closed");

  function close(transferFocus = false) {
    // A picker or a dialog may be taking focus away from the "+" trigger.
    setState(transferFocus ? "transfer" : "closed");
  }

  return (
    <div ref={host} className={styles.tools}>
      <Popover.Root open={open} onOpenChange={next => setState(next ? "open" : "closed")}>
        <Popover.Trigger
          type="button"
          render={<IconButton aria-label={label} />}
          disabled={disabled}
          title={title}
        >
          <Plus aria-hidden />
        </Popover.Trigger>
        <Popover.Content
          container={host}
          positioner={{ anchor, side: "top", align: "start" }}
          aria-label={label}
          className={styles.popup}
          finalFocus={state !== "transfer"}
        >
          {children(close)}
        </Popover.Content>
      </Popover.Root>
    </div>
  );
}

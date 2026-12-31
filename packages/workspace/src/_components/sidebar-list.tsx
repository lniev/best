import type { HTMLAttributes, KeyboardEventHandler, ReactNode } from "react";
import { Button, type ButtonProps } from "@best/ui/button";
import { ChevronDown } from "lucide-react";
import styles from "./sidebar-list.module.css";

export function SidebarHeading({ label, actions }: { label: string; actions?: ReactNode }) {
  return (
    <div className={styles.heading}>
      <h2>{label}</h2>
      {actions}
    </div>
  );
}

type SidebarRowProps = Omit<ButtonProps, "children" | "className" | "size" | "type" | "variant"> & {
  kind?: "project" | "workspace" | "conversation";
  label: string;
  leading?: ReactNode;
  badges?: ReactNode;
  trailing?: ReactNode;
  snippet?: string;
  actions?: ReactNode;
  current?: boolean;
  /** A collapsed folder can represent the selected conversation without becoming the current page. */
  containsCurrent?: boolean;
  expanded?: boolean;
  onMenuKey?: KeyboardEventHandler<HTMLButtonElement>;
  containerProps?: HTMLAttributes<HTMLDivElement>;
};

// Selection and management are siblings. Menu triggers retain their own
// focus, refs and payloads, even on virtualized project rows.
export function SidebarRow({
  kind = "conversation",
  label,
  leading,
  badges,
  trailing,
  snippet,
  actions,
  current,
  containsCurrent,
  expanded,
  onMenuKey,
  containerProps,
  title,
  onKeyDown,
  ...props
}: SidebarRowProps) {
  return (
    <div
      {...containerProps}
      className={styles.row}
      data-sidebar-row={kind}
      data-selected={current || containsCurrent || undefined}
    >
      <Button
        {...props}
        className={styles.entry}
        type="button"
        variant="ghost"
        title={title ?? label}
        aria-current={current ? "page" : undefined}
        aria-expanded={expanded}
        aria-keyshortcuts={onMenuKey && "Shift+F10 ContextMenu"}
        onKeyDown={event => {
          onKeyDown?.(event);
          if (!onMenuKey || event.defaultPrevented || event.repeat ||
              event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            event.stopPropagation();
            onMenuKey(event);
          }
        }}
      >
        {expanded === undefined ? leading : (
          <span className={styles.disclosure} aria-hidden>
            {leading}
            <ChevronDown className={styles.chevron} />
          </span>
        )}
        <span className={styles.content}>
          <bdi>{label}</bdi>
          {snippet && <small>{snippet}</small>}
        </span>
        {badges}
        {trailing && <span className={styles.trailing}>{trailing}</span>}
      </Button>
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}

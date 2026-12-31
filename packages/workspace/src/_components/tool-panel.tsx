import type { ComponentProps, KeyboardEvent, ReactNode } from "react";
import { Button, type ButtonProps } from "@best/ui/button";
import styles from "./tool-panel.module.css";

type ToolbarProps = ComponentProps<"header"> & {
  actions?: ReactNode;
  density?: "compact" | "inherit";
};

// Only the strip can scroll. A panel can always be closed or collapsed.
export function ToolToolbar({
  children, actions, density = "compact", className, ...props
}: ToolbarProps) {
  return (
    <header
      {...props}
      className={[styles.toolbar, className].filter(Boolean).join(" ")}
      data-density={density === "inherit" ? undefined : density}
      data-tool-toolbar=""
    >
      {children}
      {actions && <div className={styles.actions}>{actions}</div>}
    </header>
  );
}

function moveTab(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey ||
      event.nativeEvent.isComposing || !(event.target instanceof HTMLElement) ||
      event.target.getAttribute("role") !== "tab") return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(
    '[role="tab"]:not(:disabled, [aria-disabled="true"])',
  ));
  const index = tabs.findIndex(tab => tab === event.target);
  if (index < 0) return;
  const next = {
    Home: 0,
    End: tabs.length - 1,
    ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length,
  }[event.key];
  if (typeof next !== "number") return;
  event.preventDefault();
  if (index !== next) {
    tabs[next].focus();
    tabs[next].click();
  }
}

export function ToolTabs({
  label, children, className, ...props
}: Omit<ComponentProps<"div">, "onKeyDown"> & { label: string }) {
  return (
    <div
      {...props}
      role="tablist"
      aria-label={label}
      className={[styles.tabs, className].filter(Boolean).join(" ")}
      onKeyDown={moveTab}
    >
      {children}
    </div>
  );
}

export function ToolTabButton({
  selected, children, ...props
}: Omit<ButtonProps, "className" | "variant" | "type"> & { selected: boolean }) {
  return (
    <Button
      {...props}
      role="tab"
      type="button"
      variant="ghost"
      className={styles.tab}
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
    >
      {children}
    </Button>
  );
}

export function ToolPanel({
  label, className, children, ...props
}: ComponentProps<"section"> & { label: string }) {
  return (
    <section
      {...props}
      className={[styles.body, className].filter(Boolean).join(" ")}
      role="tabpanel"
      aria-label={label}
    >
      {children}
    </section>
  );
}

export function PanelFacts({ children }: { children: ReactNode }) {
  return <dl className={styles.facts}>{children}</dl>;
}

export function PanelSteps({ children }: { children: ReactNode }) {
  return (
    <ol className={styles.steps} role="list" aria-label="执行步骤">
      {children}
    </ol>
  );
}

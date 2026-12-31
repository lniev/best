import { CalendarDays, FolderOpen, MessageCircleText, Puzzle } from "lucide-react";
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { EveronMark } from "../brand";
import { NavigationButton } from "./navigation-button";
import styles from "./workspace.module.css";

const destinations = [
  { id: "chat", label: "会话", icon: MessageCircleText },
  { id: "today", label: "今日工作台", icon: CalendarDays },
  { id: "resources", label: "资料空间", icon: FolderOpen },
  { id: "skills", label: "插件", icon: Puzzle },
] as const;

export type RailView = (typeof destinations)[number]["id"];

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.keyCode === 229) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const index = buttons.findIndex(button => button === event.target);
  if (index === -1) return;
  const next = {
    ArrowUp: (index + buttons.length - 1) % buttons.length,
    ArrowDown: (index + 1) % buttons.length,
    Home: 0,
    End: buttons.length - 1,
  }[event.key];
  if (typeof next !== "number") return;
  event.preventDefault();
  buttons[next].focus();
}

// The host resolves chat routing, sign-in and pending approvals. Moving focus
// must never navigate away from a running task or open a login prompt.
export function WorkspaceRail({
  ref, label = "工作区", current, pending, guest, desktop, inert, navigate, children,
}: {
  ref?: Ref<HTMLElement>;
  label?: string;
  current?: RailView;
  pending?: boolean;
  guest?: boolean;
  desktop?: boolean;
  inert?: boolean;
  navigate(view: RailView): void;
  children?: ReactNode;
}) {
  return (
    <nav ref={ref} aria-label={label} className={styles.rail} inert={inert}>
      {!desktop && <div className={styles.brand} role="img" aria-label="Everon"><EveronMark /></div>}
      <div role="group" aria-label="工作区导航" className={styles.destinations} onKeyDown={moveFocus}>
        {destinations.map(({ id, label, icon }) => (
          <NavigationButton
            key={id}
            icon={icon}
            label={label}
            hint={guest && id !== "chat" ? "登录后使用" + label : undefined}
            pending={id === "chat" && pending}
            active={id === current}
            onClick={() => navigate(id)}
          />
        ))}
      </div>
      {children}
    </nav>
  );
}

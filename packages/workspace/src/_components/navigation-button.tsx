import { IconButton } from "@best/ui/button";
import { Tooltip } from "@best/ui/tooltip";
import type { LucideIcon } from "lucide-react";
import styles from "./workspace.module.css";

type Props = {
  label: string;
  hint?: string;
  icon: LucideIcon;
  active?: boolean;
  pending?: boolean;
  onClick(): void;
};

export function NavigationButton({ label, hint, icon: Icon, active, pending, onClick }: Props) {
  const name = pending ? label + "，工具等待确认" : label;
  return (
    <Tooltip label={hint ?? name} side="right">
      <IconButton
        type="button"
        className={styles.action}
        aria-label={name}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
      >
        <Icon aria-hidden />
        {pending && <span aria-hidden className={styles.pending} />}
      </IconButton>
    </Tooltip>
  );
}

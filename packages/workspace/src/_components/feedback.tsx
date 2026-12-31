import type { ComponentProps, ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, Inbox, LoaderCircle, type LucideIcon, TriangleAlert } from "lucide-react";
import styles from "./feedback.module.css";

const icons = {
  loading: LoaderCircle, empty: Inbox, info: Info, success: CircleCheck,
  warning: TriangleAlert, error: CircleAlert,
};

type Props = Omit<ComponentProps<"div">, "children" | "title"> & {
  tone: keyof typeof icons;
  title: string;
  icon?: LucideIcon;
  description?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
};

// The caller supplies actions explicitly. An error doesn't imply that a
// command, an approval, or a submission can safely be sent again.
export function FeedbackState({
  tone, title, icon: Icon = icons[tone], description, actions, compact, className, role, ...props
}: Props) {
  return (
    <div {...props} className={[styles.state, className].filter(Boolean).join(" ")}
      data-feedback={tone} data-compact={compact || undefined}
      role={role ?? (tone === "error" ? "alert" : "status")}>
      <Icon aria-hidden />
      <div className={styles.copy}>
        <strong>{title}</strong>
        {description && <div className={styles.description}>{description}</div>}
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}

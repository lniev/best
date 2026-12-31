import type { ReactNode } from "react";
import { PanelLeft } from "lucide-react";
import { IconButton } from "@best/ui/button";
import { EveronLogo, EveronMark } from "../brand";
import styles from "./workspace.module.css";

// Keep the toggle mounted outside the collapsible sidebar and the tool panes.
export function DesktopCaption({ sidebar, children }: {
  sidebar?: { collapsed: boolean; toggle(): void };
  children?: ReactNode;
}) {
  const label = sidebar?.collapsed ? "打开历史对话" : "收起侧栏";
  return (
    <div className={styles.caption}
      data-sidebar={sidebar && (sidebar.collapsed ? "collapsed" : "expanded")}>
      <div className={styles.captionRow}>
        {sidebar && (
          <IconButton type="button" aria-label={label} title={label}
            aria-expanded={!sidebar.collapsed} onClick={sidebar.toggle}>
            <PanelLeft aria-hidden />
          </IconButton>
        )}
        <span className={styles.desktopBrand}>
          {sidebar?.collapsed ? <EveronMark /> : <EveronLogo />}
        </span>
        {children}
      </div>
    </div>
  );
}

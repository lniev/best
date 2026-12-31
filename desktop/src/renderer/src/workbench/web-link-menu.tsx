/// <reference types="vite/client" />
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@best/ui/button";
import { ContextMenu } from "@best/ui/menu";
import {
  AppWindow,
  Link2,
  ExternalLink,
  PanelTopOpen,
  Download,
  type LucideIcon,
} from "lucide-react";
import type { LocalAgentBridge } from "@best/desktop-sdk";
import styles from "./chat-links.module.css";

type Host = {
  bridge: LocalAgentBridge;
  project?: { id: string };
  active: boolean;
  blocked: boolean;
  onWeb(url: string): void;
};
type Key = "tab" | "window" | "external" | "copy" | "save";

const entries: Array<{
  key: Key;
  label: string;
  icon: LucideIcon;
  divider?: boolean;
}> = [
  { key: "tab", label: "新标签页", icon: PanelTopOpen },
  { key: "window", label: "新窗口", icon: AppWindow },
  { key: "external", label: "默认浏览器", icon: ExternalLink },
  { key: "copy", label: "复制链接", icon: Link2, divider: true },
  { key: "save", label: "链接另存为…", icon: Download },
];

// Only http(s) and loopback URLs become web links, matching chat-links.tsx.
export function isWebLink(href: string) {
  return /^(?:https?:\/\/|(?:localhost|127\.0\.0\.1|\[::1\]):\d+)/i.test(href);
}

export function WebLinkMenu({
  children,
  address,
  host,
}: {
  children: ReactNode;
  address: string;
  host: Host;
}) {
  const { bridge, active, blocked, onWeb } = host;
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState<"keyboard" | "pointer" | null>(null);
  const [error, setError] = useState("");
  const usable = active && !blocked;

  if (open && !usable) setOpen(null);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(""), 3000);
    return () => window.clearTimeout(timer);
  }, [error]);

  function openOnKey(event: KeyboardEvent) {
    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey))
      return;
    event.preventDefault();
    event.stopPropagation();
    if (usable) setOpen("keyboard");
  }

  async function perform(key: Key) {
    if (!usable || !anchor.current?.getClientRects().length) return;
    setError("");
    try {
      if (key === "tab") onWeb(address);
      else if (key === "copy") await navigator.clipboard.writeText(address);
      else await bridge.browser({
        op: "openLink", action: key, url: address,
        ...(key === "window" && { projectId: host.project?.id ?? "cloud" }),
      });
    } catch {
      setError(
        key === "copy"
          ? "无法复制链接"
          : key === "save"
            ? "无法保存链接"
            : "无法打开链接",
      );
    }
  }

  return (
    <span ref={anchor} className={styles.webAnchor}>
      <ContextMenu.Root
        open={!!open && usable}
        onOpenChange={(next) => setOpen(next ? "pointer" : null)}
      >
        <ContextMenu.Trigger
          render={
            <Button
              variant="ghost"
              type="button"
              data-chat-link="web"
              disabled={!usable}
              onClick={() => onWeb(address)}
            />
          }
          title={address}
          aria-haspopup="menu"
          aria-keyshortcuts="Shift+F10 ContextMenu"
          onKeyDown={openOnKey}
        >
          {children}
        </ContextMenu.Trigger>
        <ContextMenu.Portal container={anchor}>
          <ContextMenu.Positioner
            anchor={open === "keyboard" ? anchor : undefined}
            collisionPadding={8}
          >
            <ContextMenu.Popup className={styles.webMenu} aria-label="链接操作">
              <div aria-hidden className={styles.webMenuLabel}>
                在以下位置打开
              </div>
              {entries.map(({ key, label, icon: Icon, divider }) => (
                <Fragment key={key}>
                  {divider && (
                    <ContextMenu.Separator />
                  )}
                  <ContextMenu.Item
                    onClick={() => void perform(key)}
                  >
                    <Icon aria-hidden />
                    <span>{label}</span>
                  </ContextMenu.Item>
                </Fragment>
              ))}
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      {usable && error && (
        <span role="status" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}

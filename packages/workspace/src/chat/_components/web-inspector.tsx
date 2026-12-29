import { useEffect, useRef, useState } from "react";
import type { ChatViewProps } from "../_lib/chat-view";
import { CloudInspector } from "./cloud-inspector";
import { InspectorHeader } from "./inspector-header";
import styles from "./inspector.module.css";

const narrow = "(max-width: 979px)";

export function WebInspector({
  chat,
  onClose,
}: {
  chat: ChatViewProps;
  onClose(): void;
}) {
  const [view, setView] = useState<"info" | "progress">("info");
  const [overlay, setOverlay] = useState(
    () => window.matchMedia(narrow).matches,
  );
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const media = window.matchMedia(narrow);
    const resize = () => setOverlay(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  useEffect(() => {
    if (!overlay) return;
    const dialog = drawer.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [overlay]);
  const panel = (
    <aside
      className={styles.web}
      aria-label="右侧栏"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <InspectorHeader
        view={view}
        onClose={onClose}
        onChange={(next) => {
          if (next === "info" || next === "progress") setView(next);
        }}
      />
      <CloudInspector view={view} chat={chat} />
    </aside>
  );
  return overlay ? (
    <dialog
      ref={drawer}
      className={styles.drawer}
      aria-label="会话详情"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {panel}
    </dialog>
  ) : (
    panel
  );
}

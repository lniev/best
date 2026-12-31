import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ChatViewProps } from "../_lib/chat-view";
import { CloudInspector } from "./cloud-inspector";
import { InspectorHeader } from "./inspector-header";
import styles from "./inspector.module.css";

export function WebInspector({
  chat,
  view,
  onChange,
  onClose,
  onWidthChange,
}: {
  chat: ChatViewProps;
  view: "info" | "progress";
  onChange(view: "info" | "progress"): void;
  onClose(): void;
  onWidthChange?(width: number): void;
}) {
  const [overlay, setOverlay] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const pane = useRef<HTMLElement>(null);
  const panelId = useId();

  useLayoutEffect(() => {
    // The workspace may share the window with navigation and other views.
    const shell = (drawer.current ?? pane.current)?.parentElement;
    if (!shell) return;
    const resize = () => setOverlay(shell.clientWidth < 980);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(shell);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const node = pane.current;
    if (!node || !onWidthChange) return;
    if (overlay) {
      onWidthChange(0);
      return;
    }
    const measure = () => onWidthChange(node.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      onWidthChange(0);
    };
  }, [overlay, onWidthChange]);

  useLayoutEffect(() => {
    const dialog = drawer.current;
    dialog?.showModal();
    pane.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
      ?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [overlay]);

  function close() {
    drawer.current?.close();
    onClose();
  }

  const panel = (
    <aside
      ref={pane}
      className={styles.web}
      aria-label="右侧栏"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented &&
          !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          close();
        }
      }}
    >
      <InspectorHeader
        view={view}
        panelId={panelId}
        onClose={close}
        onChange={(next) => {
          if (next === "info" || next === "progress") onChange(next);
        }}
      />
      <CloudInspector view={view} chat={chat} panelId={panelId} />
    </aside>
  );
  return overlay ? (
    <dialog
      ref={drawer}
      className={styles.drawer}
      aria-label="会话详情"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      {panel}
    </dialog>
  ) : (
    panel
  );
}

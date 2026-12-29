"use client";

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  createControls,
  type AppControls,
  type AppControlsPort,
  type Screen,
} from "./controller";
import { AppReadPanel } from "./panel";
import styles from "./controls.module.css";

export type { AppControls, AppControlsPort } from "./controller";

const mounts = new WeakMap<HTMLElement, AppControls>();

// The slot has no capabilities. Each actual platform view mounts its own
// isolated root only after the host has verified and activated that view.
export function mountPluginAppControls(
  container: HTMLElement,
  port: AppControlsPort,
): AppControls {
  if (
    window.top !== window ||
    container.ownerDocument !== document ||
    !container.isConnected
  )
    throw new Error("无法挂载查询控件");
  mounts.get(container)?.unmount();
  const element = document.createElement("div");
  element.className = styles.root;
  container.append(element);
  const root = createRoot(element);
  let disposed = false;
  let previous: Screen | undefined;
  let instance = 0;
  let actions: ReturnType<typeof createControls> | undefined;
  function render(screen: Screen) {
    if (disposed || previous === screen) return;
    const initial = previous === undefined;
    previous = screen;
    const controller = actions;
    if (!controller) return;
    const focusInside = element.matches(":focus-within");
    const skipFocus = initial || (screen.kind === "closed" && !focusInside);
    flushSync(() =>
      root.render(
        <AppReadPanel
          key={++instance}
          screen={screen}
          actions={controller}
          initial={skipFocus}
        />,
      ),
    );
  }
  actions = createControls(port, render);
  if (previous) {
    const first = previous;
    previous = undefined;
    render(first);
  }

  const lifetime = new AbortController();
  const { signal } = lifetime;
  function unmount() {
    if (disposed) return;
    disposed = true;
    mounts.delete(container);
    observer.disconnect();
    lifetime.abort();
    previous = undefined;
    element.remove();
    actions?.close();
    actions = undefined;
    root.unmount();
  }
  // Watch only this mount's ancestry. A host's explicit view signal still
  // owns suspension, loss of foreground, expiry and replacement.
  const ancestors = new Set<Node>();
  const observer = new MutationObserver((records) => {
    if (
      !element.isConnected ||
      records.some(
        (record) =>
          Array.from(record.removedNodes).some((node) => ancestors.has(node)) ||
          (record.target instanceof HTMLElement &&
            (record.target.hidden || record.target.inert)),
      )
    )
      unmount();
  });
  for (
    let node: Node | null = element;
    node;
    node = node instanceof ShadowRoot ? node.host : node.parentNode
  ) {
    ancestors.add(node);
    observer.observe(node, {
      childList: true,
      attributeFilter: ["inert", "hidden"],
    });
  }
  window.addEventListener("pagehide", unmount, { signal });
  window.addEventListener("offline", unmount, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) unmount();
    },
    { signal },
  );
  const controls = Object.freeze({
    present: actions.present,
    clear: actions.clear,
    unmount,
  });
  mounts.set(container, controls);
  return controls;
}

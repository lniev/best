import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import {
  act,
  Children,
  createElement,
  isValidElement,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { Button, IconButton } from "@best/ui/button";
import { createRoot } from "react-dom/client";
import type { PluginManagement } from "../../../../src/_components/plugins/plugin-management";
import { environment } from "../../_hooks/plugin-workspace.fixture";

register("./plugin-panel-loader.mjs", import.meta.url);
const { PluginNavigation } =
  await import("../../../../src/_components/plugin-workspace/plugin-navigation.tsx");

test("selecting a pin clears its modal in the first commit that mounts the view", async (t) => {
  const { element } = environment(t);
  const installationId = crypto.randomUUID();
  const frames: boolean[] = [];
  let trigger: HTMLElement | undefined;
  let focused = false;
  const item = {
    installationId,
    version: 4,
    enabled: true,
    name: "示例",
    icon: null,
  };
  const pins = {
    catalogVersion: 4,
    pinsVersion: 1,
    userId: 101,
    pinnedIds: [installationId],
    list: [item],
  };
  const manage = {
    isConnected: true,
    focus() {
      focused = true;
    },
  };
  const dialog = {
    open: false,
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
  };
  // Capture the component's button handlers without a browser. React owns the
  // batched state updates, refs and layout effects, including the cleanup.
  let edit!: () => void, select!: () => void, cancel!: () => void;
  type Control = {
    ref?: RefObject<unknown>;
    "aria-label"?: string;
    children?: ReactNode;
    onClick?(): void;
  };
  function capture(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<Control>(child)) return;
      const props = child.props;
      if (child.type === "dialog" && props.ref) props.ref.current = dialog;
      if ((child.type === Button || child.type === IconButton) && props.onClick) {
        if (props.ref && props["aria-label"] === "固定应用与排序") {
          props.ref.current = manage;
          edit = props.onClick;
        } else if (props["aria-label"] === "关闭固定应用")
          cancel = props.onClick;
        else if (
          Children.toArray(props.children).some(
            (part) => isValidElement(part) && part.type === "bdi",
          )
        )
          select = props.onClick;
      }
      capture(props.children);
    });
  }
  function Probe() {
    const [overlay, setOverlay] = useState(false);
    const [active, setActive] = useState(false);
    useLayoutEffect(() => {
      if (active) frames.push(overlay);
    }, [overlay, active]);
    const plugins = {
      data: pins,
      busy: false,
      error: null,
      open(ref, button) {
        assert.deepEqual(ref, { installationId, expectedVersion: 4 });
        assert.equal(dialog.open, false);
        assert.equal(trigger, undefined);
        trigger = button;
        setActive(true);
      },
    } as PluginManagement;
    const content = PluginNavigation({
      plugins,
      onOverlay: setOverlay,
      mobile: true,
    });
    capture(content);
    return null;
  }
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => edit());
    assert.ok(dialog.open);
    await act(async () => cancel());
    assert.equal(trigger, undefined);
    assert.ok(focused);
    await act(async () => edit());
    const chosen = select;
    await act(async () => chosen());
    assert.equal(trigger, manage);
    assert.deepEqual(frames, [false]);
    await act(async () => chosen());
    assert.deepEqual(frames, [false]);
  } finally {
    await act(async () => root.unmount());
  }
});

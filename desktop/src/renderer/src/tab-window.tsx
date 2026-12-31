import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { EyeOff, Globe, PanelLeftClose, Plus, RotateCcw, X } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ToolTabs, ToolTabButton } from "@best/workspace/tool-panel";
import type { SidebarBrowserCommand } from "@best/contracts";
import { supportsTabCommand, type TabAction, type TabWindowBridge, type TabWindowState } from "../../shared/tab-window";
import { SidebarBrowser } from "./workbench/sidebar-browser";
import { attachSidewaysWheel, preventMiddleButtonDefault } from "./workbench/strip";
import "./tab-window.css";

// All requests, including library operations that normally default to the
// global profile, belong to the page that rendered this toolbar.
export function pageBridge(bridge: TabWindowBridge, pageId: string) {
  return {
    browser(command: SidebarBrowserCommand) {
      if (command.op === "openLink" || command.op === "browserScope" || !supportsTabCommand(command.op) ||
          (command.pageId !== undefined && command.pageId !== pageId) ||
          (command.op === "state" && command.restoreId && command.restoreId !== pageId))
        return Promise.reject(new Error("此网页标签无法执行该操作"));
      return bridge.browser({ ...command, pageId });
    },
    onBrowser(listener: Parameters<TabWindowBridge["onBrowser"]>[0]) {
      return bridge.onBrowser((update) => {
        if (update.pageId === pageId) listener(update);
      }, pageId);
    },
  };
}

type Props = { bridge: TabWindowBridge; state: TabWindowState };
type Pull = {
  element: HTMLButtonElement;
  pointer: number;
  id: string;
  x: number;
  y: number;
  dragging: boolean;
};

function Tabs({ bridge, state }: Props) {
  const { tabs, activeId, canReopen, platform } = state;
  const list = useRef<HTMLDivElement>(null);
  const press = useRef<Pull | undefined>(undefined);
  const [pulling, setPulling] = useState<string>();
  const mac = platform === "darwin";
  const mod = mac ? "⌘" : "Ctrl+";
  const send = (action: TabAction, id = activeId) => bridge.action(action, id);

  function finish(drop: boolean) {
    const held = press.current;
    if (!held) return;
    press.current = undefined;
    setPulling(undefined);
    if (held.dragging) send(drop ? "drop" : "cancel", held.id);
    if (held.element.hasPointerCapture(held.pointer))
      held.element.releasePointerCapture(held.pointer);
  }

  useLayoutEffect(() => {
    const strip = list.current;
    if (!strip) return;
    const reveal = () =>
      strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "instant" });
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [activeId, tabs.length]);
  useLayoutEffect(() => {
    if (list.current) return attachSidewaysWheel(list.current);
  }, []);
  useEffect(() => {
    function cancel() { finish(false); }
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key === "Escape" && press.current) {
        event.preventDefault();
        cancel();
        return;
      }
      if (event.altKey || document.querySelector(":modal")) return;
      const key = event.key.toLowerCase();
      if (key === "tab" && event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        const index = tabs.findIndex((item) => item.id === activeId);
        const offset = event.shiftKey ? -1 : 1;
        send("select", tabs[(index + offset + tabs.length) % tabs.length].id);
      } else if (event.metaKey || event.ctrlKey) {
        let action: TabAction;
        if (key === "t") action = event.shiftKey ? "reopen" : "new";
        else if (key === "n" && event.shiftKey) action = "private";
        else if (key === "w" && !event.shiftKey) action = "close";
        else return;
        event.preventDefault();
        if (action !== "reopen" || canReopen) send(action);
      }
    }
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", shortcut);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", shortcut);
    };
  });

  return (
    <header className="tab-window-bar" data-mac={mac} data-density="compact">
      <ToolTabs ref={list} className="tab-window-list" label="浏览器标签">
        {tabs.map(({ id, title, privateMode }) => {
          const label = title.trim() || (privateMode ? "无痕浏览" : "新标签页");
          const selected = activeId === id;
          return (
            <div key={id} className="tab-window-tab" data-selected={selected} data-dragging={pulling === id}
              onMouseDown={preventMiddleButtonDefault}
              onMouseUp={preventMiddleButtonDefault}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  send("close", id);
                }
              }}
            >
              <ToolTabButton
                data-browser-tab-id={id}
                selected={selected}
                title={label + "\n按住标签拖回主窗口，按 Esc 取消"}
                onPointerDown={(event) => {
                  if (!event.isPrimary || event.button !== 0 || press.current) return;
                  event.preventDefault();
                  event.currentTarget.focus({ preventScroll: true });
                  event.currentTarget.setPointerCapture(event.pointerId);
                  press.current = {
                    id, pointer: event.pointerId, element: event.currentTarget,
                    x: event.clientX, y: event.clientY, dragging: false,
                  };
                }}
                onPointerMove={(event) => {
                  const held = press.current;
                  if (!held || held.pointer !== event.pointerId || held.dragging ||
                      Math.hypot(event.clientX - held.x, event.clientY - held.y) < 5) return;
                  held.dragging = true;
                  setPulling(id);
                  send("drag", id);
                }}
                onPointerUp={(event) => {
                  const held = press.current;
                  if (!held || event.pointerId !== held.pointer) return;
                  if (!held.dragging && !selected && event.button === 0) send("select", id);
                  finish(event.button === 0);
                }}
                onPointerCancel={() => finish(false)}
                onLostPointerCapture={() => finish(false)}
                onClick={(event) => {
                  if (event.detail === 0 && !selected) send("select", id);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Delete" || event.repeat || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  send("close", id);
                }}
              >
                {privateMode ? <EyeOff aria-label="无痕" /> : <Globe aria-hidden />}
                <bdi>{pulling === id ? "拖入主窗口后松开 · Esc 取消" : label}</bdi>
              </ToolTabButton>
              <IconButton type="button" className="tab-window-close" aria-label={"关闭标签页 " + label}
                title="关闭标签页" onClick={() => send("close", id)}>
                <X aria-hidden />
              </IconButton>
            </div>
          );
        })}
      </ToolTabs>
      <IconButton type="button" title={"新建标签页 (" + mod + "T)"} aria-label="新建标签页" onClick={() => send("new")}>
        <Plus aria-hidden />
      </IconButton>
      <IconButton type="button" title="新建无痕标签页" aria-label="新建无痕标签页" onClick={() => send("private")}>
        <EyeOff aria-hidden />
      </IconButton>
      <IconButton type="button" className="tab-window-reopen" title={"重新打开关闭的标签页 (" + mod + "Shift+T)"} aria-label="重新打开关闭的标签页"
        disabled={!canReopen} onClick={() => send("reopen")}>
        <RotateCcw aria-hidden />
      </IconButton>
      <Button type="button" variant="ghost" className="tab-window-dock" aria-label="移回主窗口" title="移回主窗口" onClick={() => send("dock")}>
        <PanelLeftClose aria-hidden /><span>移回主窗口</span>
      </Button>
    </header>
  );
}

export function TabWindow({ bridge, state }: Props) {
  const id = state.activeId;
  const active = state.tabs.find((item) => item.id === id);
  const browser = useMemo(() => pageBridge(bridge, id), [bridge, id]);
  const rendered = useRef(false);
  useLayoutEffect(() => {
    if (active && !rendered.current) {
      rendered.current = true;
      bridge.ready();
    }
  }, [active, bridge]);
  if (!active) return null;
  return (
    <>
      <Tabs bridge={bridge} state={state} />
      <SidebarBrowser
        key={id}
        bridge={browser}
        active
        primary
        pageId={id}
        privateMode={active.privateMode}
        restoreId={id}
        onNewPrivate={() => bridge.action("private", id)}
        onShortcut={(action) => bridge.action(action, id)}
        onOpenBrowserSettings={() => bridge.action("settings", id)}
        onReopen={() => { if (state.canReopen) bridge.action("reopen", id); }}
        onReturnToChat={(action) => bridge.action(action, id)}
      />
    </>
  );
}

function start(bridge: TabWindowBridge, element: HTMLElement) {
  const root = createRoot(element);
  let received = false;
  const render = (state: TabWindowState) => {
    received = true;
    const { documentElement } = element.ownerDocument;
    if (typeof state.light === "boolean") documentElement.dataset.light = String(state.light);
    else delete documentElement.dataset.light;
    root.render(<TabWindow bridge={bridge} state={state} />);
  };
  const off = bridge.onTabs(render);
  window.addEventListener("pagehide", off, { once: true });
  void bridge.start().then((snapshot) => {
    if (!received) render(snapshot);
  }).catch(() => {
    if (!received) root.render(<p role="alert">无法打开浏览器窗口。</p>);
  });
}

if (typeof window !== "undefined" && window.everonTab) {
  const element = document.getElementById("root");
  if (element) start(window.everonTab, element);
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ToolTabButton, ToolTabs, ToolToolbar } from "@best/workspace/tool-panel";
import { IconButton } from "@best/ui/button";
import { ContextMenu, Menu } from "@best/ui/menu";
import { Tooltip } from "@best/ui/tooltip";
import {
  ArrowLeftRight,
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  EyeOff,
  FileText,
  FolderTree,
  GitCompareArrows,
  Globe,
  Info,
  ListChecks,
  MessageCirclePlus,
  MonitorCog,
  MoveUpRight,
  PanelRight,
  Plus,
  SquareSplitHorizontal,
  SquareTerminal,
  X,
} from "lucide-react";
import { toolTitle, type BrowserTab, type ToolTab } from "./tool-groups";
import {
  terminalOwnerHint,
  type TerminalOwnerContext,
} from "./tabs";
import { tabDropAt } from "./browser-tab-drag";
import {
  attachSidewaysWheel,
  computeTabStripOverflowState,
  EMPTY_TAB_STRIP_OVERFLOW_STATE,
  preventMiddleButtonDefault,
  sameTabStripOverflowState,
  scrollTabStripByStep,
} from "./strip";
import styles from "./workbench.module.css";

const icons = {
  home: Plus,
  files: FolderTree,
  changes: GitCompareArrows,
  terminal: SquareTerminal,
  preview: FileText,
  browser: Globe,
  info: Info,
  progress: ListChecks,
  side: MessageCirclePlus,
  guide: BookOpenText,
  computer: MonitorCog,
};
function revealSelected(strip: HTMLDivElement) {
  strip.querySelector<HTMLElement>('[data-tool-tab-id][data-active="true"]')
    ?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
}

export function TabStrip({
  tabs,
  activeId,
  enabled,
  dirty,
  select,
  close,
  detach,
  reorder,
  create,
  createPrivate,
  hide,
  full,
  maximized,
  zoom,
  split,
  onSplit,
  dragging,
  closeOthers,
  cloud = false,
  currentOwnerContext,
}: {
  tabs: ToolTab[];
  activeId: string;
  enabled: boolean;
  dirty(tab: ToolTab): boolean;
  select(tab: ToolTab): void;
  close(tab: ToolTab): void;
  detach(tab: BrowserTab, fromDrag?: true): void;
  reorder(from: string, to: string): void;
  create(): void;
  createPrivate(): void;
  hide(): void;
  full: boolean;
  maximized: boolean;
  zoom?(): void;
  split?: string;
  onSplit(id?: string): void;
  dragging(id?: string): void;
  closeOthers(tab: ToolTab): void;
  cloud?: boolean;
  currentOwnerContext?: TerminalOwnerContext;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<string | undefined>(undefined);
  const pointer = useRef<{ id: number; button: HTMLButtonElement; x: number; y: number; moved: boolean } | undefined>(undefined);
  const ghost = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  const [over, mark] = useState<string>();
  const [moreOpen, setMoreOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const opening = useRef<"pending" | "cancelled" | undefined>(undefined);
  const [bounds, setBounds] = useState(EMPTY_TAB_STRIP_OVERFLOW_STATE);
  const [portal, host] = useState<HTMLDivElement | null>(null);
  // Native dragend reports the same dropEffect for Escape and an outside
  // release. Use a captured pointer for web tabs so only pointerup can detach.
  const endPointer = useCallback(() => {
    const current = pointer.current;
    if (!current) return;
    pointer.current = undefined;
    if (current.button.hasPointerCapture(current.id))
      current.button.releasePointerCapture(current.id);
    if (!current.moved) return;
    if (ghost.current) ghost.current.hidden = true;
    dragging();
    mark(undefined);
  }, [dragging]);
  useEffect(() => {
    if (!enabled) return;
    function cancel() { endPointer(); }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && pointer.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    }
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [endPointer, enabled]);
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    function measure() {
      if (!node) return;
      const state = computeTabStripOverflowState(node);
      setBounds((old) => (sameTabStripOverflowState(old, state) ? old : state));
    }
    const remove = attachSidewaysWheel(node);
    let width = node.clientWidth;
    const resize = new ResizeObserver(() => {
      // Buttons appearing at the strip edges can shrink it a second time.
      // A scroll or an individual title change should not undo a manual pan.
      if (width !== node.clientWidth) {
        width = node.clientWidth;
        if (width > 0) revealSelected(node);
      }
      measure();
    });
    resize.observe(node);
    for (const child of node.children) resize.observe(child);
    node.addEventListener("scroll", measure);
    measure();
    return () => {
      node.removeEventListener("scroll", measure);
      resize.disconnect();
      remove?.();
    };
  }, [tabs.length]);
  useLayoutEffect(() => {
    if (strip.current) revealSelected(strip.current);
  }, [activeId, bounds.hasOverflow, tabs.length]);
  function advance(direction: number) {
    const index = tabs.findIndex((t) => t.id === activeId);
    const next = (index + tabs.length + direction) % tabs.length;
    if (tabs[next]) select(tabs[next]);
    strip.current
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
  }

  useEffect(() => {
    if (!enabled) return;
    function navigate(e: KeyboardEvent) {
      if (
        !e.ctrlKey ||
        e.key !== "Tab" ||
        e.altKey ||
        e.metaKey ||
        e.isComposing ||
        e.defaultPrevented ||
        document.querySelector(":modal,[role=menu],[role=dialog]")
      )
        return;
      e.preventDefault();
      advance(e.shiftKey ? -1 : 1);
    }
    window.addEventListener("keydown", navigate);
    return () => window.removeEventListener("keydown", navigate);
  });
  const splitLabel = split ? "取消分屏" : "分屏";
  const zoomLabel = maximized ? "恢复面板" : "展开面板";
  const toggleSplit = () => onSplit(split ? undefined : activeId);
  const actions = (
    <>
      {tabs.length > 1 && (
        <IconButton
          type="button"
          className={styles.wideAction}
          aria-label={splitLabel}
          title={splitLabel}
          aria-pressed={!!split}
          disabled={!enabled}
          onClick={toggleSplit}
        >
          <SquareSplitHorizontal aria-hidden />
        </IconButton>
      )}
      <Menu.Root
        open={moreOpen}
        onOpenChange={(next, event) => {
          if (next && opening.current === "cancelled") event.cancel();
          else setMoreOpen(next);
          opening.current = undefined;
        }}
      >
        <Menu.Trigger
          ref={more}
          onPointerDownCapture={event => {
            if (event.button === 0 && !moreOpen) opening.current = "pending";
          }}
          render={<IconButton aria-label="更多工具操作" className={styles.moreTools} />}
          title="更多工具操作"
        >
          <Ellipsis aria-hidden />
        </Menu.Trigger>
        <Menu.Content container={portal} aria-label="更多工具操作"
          positioner={{ align: "end", className: styles.floating }}>
          <Menu.Item onClick={createPrivate} disabled={!enabled}>
            <EyeOff aria-hidden />新建无痕标签页
          </Menu.Item>
          {tabs.length > 1 && (
            <Menu.Item onClick={toggleSplit} disabled={!enabled}>
              <SquareSplitHorizontal aria-hidden />{splitLabel}
            </Menu.Item>
          )}
        </Menu.Content>
      </Menu.Root>
      {zoom && (
        <Tooltip label={zoomLabel} side="bottom">
          <IconButton type="button" aria-label={zoomLabel} aria-pressed={maximized} onClick={zoom}>
            <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d={maximized ? "M13 3v8h8M3 13h8v8" : "M13 3h8v8M3 13v8h8"} />
            </svg>
          </IconButton>
        </Tooltip>
      )}
      <IconButton type="button" aria-label="收起工具区" title="收起工具区" onClick={hide}>
        <PanelRight aria-hidden />
      </IconButton>
    </>
  );
  return (
    <ToolToolbar
      data-tool-tab-bar=""
      data-full={full}
      className={styles.bar}
      actions={actions}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        // A fast Escape can arrive before the menu has received initial focus.
        if (moreOpen || opening.current === "pending") {
          event.preventDefault();
          if (!moreOpen) opening.current = "cancelled";
          setMoreOpen(false);
          more.current?.focus({ preventScroll: true });
          return;
        }
        if (event.currentTarget.querySelector('[role="menu"]')) return;
        event.preventDefault();
        hide();
      }}
    >
      <div ref={ghost} className={styles.dragGhost} hidden aria-hidden />
      {bounds.hasOverflow && (
        <IconButton
          type="button"
          className={styles.scrollTabs}
          aria-label="向左滚动标签"
          disabled={!bounds.canScrollStart}
          onClick={() => scrollTabStripByStep(strip.current!, "start")}
        >
          <ChevronLeft aria-hidden />
        </IconButton>
      )}
      <ToolTabs ref={strip} label="工具标签">
        {tabs.map((tab) => {
          const id = tab.id,
            selected = id === activeId,
            label = cloud && tab.kind === "info" ? "摘要" : toolTitle(tab);
          const Icon =
            tab.kind === "browser" && tab.privateMode
              ? EyeOff
              : tab.kind !== "preview" || tab.target.kind === "file"
                ? icons[tab.kind]
                : tab.target.kind === "folder"
                  ? FolderTree
                  : GitCompareArrows;
          return (
            <ContextMenu.Root key={id}>
              <ContextMenu.Trigger
                className={styles.tab}
                data-active={selected}
                data-tool-tab-id={id}
                data-browser-tab-id={tab.kind === "browser" ? id : undefined}
                data-drop={over === id}
                data-paired={split === id}
                onMouseDown={preventMiddleButtonDefault}
                onMouseUp={preventMiddleButtonDefault}
                onAuxClick={(e) => {
                  if (e.button === 1 && enabled) {
                    e.preventDefault();
                    close(tab);
                  }
                }}
                draggable={enabled && tab.kind !== "browser"}
                onDragStart={(e) => {
                  drag.current = id;
                  dragging(id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("application/x-best-tab", id);
                }}
                onDragEnd={() => {
                  drag.current = undefined;
                  dragging();
                  mark(undefined);
                }}
                onDragOver={(e) => {
                  if (drag.current && drag.current !== id) {
                    e.preventDefault();
                    mark(id);
                  }
                }}
                onDrop={(e) => {
                  if (drag.current) {
                    e.preventDefault();
                    reorder(drag.current, id);
                    dragging();
                    mark(undefined);
                  }
                }}
              >
                <ToolTabButton
                  selected={selected}
                  title={
                    tab.kind === "preview"
                      ? tab.target.path
                      : tab.kind === "terminal"
                        ? label +
                          " · " +
                          terminalOwnerHint(tab.owner, currentOwnerContext)
                        : label
                  }
                  disabled={!enabled}
                  onPointerDown={(event) => {
                    suppressClick.current = false;
                    if (!enabled || tab.kind !== "browser" || !event.isPrimary || event.button !== 0) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    pointer.current = {
                      id: event.pointerId, button: event.currentTarget,
                      x: event.clientX, y: event.clientY, moved: false,
                    };
                  }}
                  onPointerMove={(event) => {
                    const current = pointer.current;
                    if (!current || current.id !== event.pointerId || !strip.current) return;
                    if (!current.moved) {
                      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 6) return;
                      current.moved = true;
                      suppressClick.current = true;
                      dragging(id);
                    }
                    const target = tabDropAt(event.nativeEvent, strip.current, id);
                    mark(target?.kind === "tab" ? target.id : undefined);
                    if (ghost.current) {
                      ghost.current.textContent = target?.kind === "window" ? "松开移至新窗口" : label;
                      ghost.current.hidden = false;
                      ghost.current.style.transform = 'translate(' + (event.clientX + 12) + 'px,' + (event.clientY + 10) + 'px)';
                    }
                  }}
                  onPointerCancel={endPointer}
                  onLostPointerCapture={endPointer}
                  onPointerUp={(event) => {
                    const current = pointer.current;
                    if (!current || current.id !== event.pointerId) return;
                    endPointer();
                    if (!current.moved || tab.kind !== "browser" || !enabled || !strip.current || event.button !== 0) return;
                    const target = tabDropAt(event.nativeEvent, strip.current, id);
                    if (target?.kind === "tab") reorder(id, target.id);
                    if (target?.kind === "window") detach(tab, true);
                  }}
                  onClick={(event) => {
                    if (event.detail && suppressClick.current) return;
                    select(tab);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Delete") {
                      e.preventDefault();
                      close(tab);
                    }
                  }}
                >
                  <Icon aria-hidden />
                  <bdi>{label}</bdi>
                  {dirty(tab) && (
                    <i data-state="dirty" aria-label="未保存" title="未保存" />
                  )}
                  {tab.kind === "terminal" && tab.phase === "running" && (
                    <i
                      data-state="running"
                      aria-label="运行中"
                      title="运行中"
                    />
                  )}
                </ToolTabButton>
                <IconButton
                  type="button"
                  disabled={!enabled}
                  aria-label={"关闭标签 " + label}
                  title="关闭标签"
                  className={styles.close}
                  onClick={() => close(tab)}
                >
                  <X aria-hidden />
                </IconButton>
              </ContextMenu.Trigger>
              <ContextMenu.Portal container={portal}>
                <ContextMenu.Positioner
                  className={styles.floating}
                  collisionPadding={8}
                >
                  <ContextMenu.Popup
                    className={styles.menu}
                    aria-label="工具标签操作"
                  >
                    <ContextMenu.Item
                      disabled={!enabled || tabs.length < 2}
                      onClick={() => onSplit(split === id ? undefined : id)}
                    >
                      <SquareSplitHorizontal />
                      {split === id ? "取消分屏" : "与另一标签分屏"}
                    </ContextMenu.Item>
                    {tab.kind === "browser" && (
                      <ContextMenu.Item disabled={!enabled} onClick={() => detach(tab)}>
                        <MoveUpRight />
                        移至新窗口
                      </ContextMenu.Item>
                    )}
                    <ContextMenu.Item
                      disabled={!enabled}
                      onClick={() => close(tab)}
                    >
                      <X />
                      关闭标签
                    </ContextMenu.Item>
                    <ContextMenu.Item
                      disabled={!enabled || tabs.length < 2}
                      onClick={() => closeOthers(tab)}
                    >
                      <ArrowLeftRight />
                      关闭其他标签
                    </ContextMenu.Item>
                  </ContextMenu.Popup>
                </ContextMenu.Positioner>
              </ContextMenu.Portal>
            </ContextMenu.Root>
          );
        })}
      </ToolTabs>
      {bounds.hasOverflow && (
        <IconButton
          type="button"
          className={styles.scrollTabs}
          aria-label="向右滚动标签"
          disabled={!bounds.canScrollEnd}
          onClick={() => scrollTabStripByStep(strip.current!, "end")}
        >
          <ChevronRight aria-hidden />
        </IconButton>
      )}
      <IconButton
        type="button"
        aria-label="新建标签页"
        title="新建工具标签页 (⌘T)"
        disabled={!enabled}
        onClick={create}
      >
        <Plus aria-hidden />
      </IconButton>
      <IconButton
        type="button"
        className={styles.wideAction}
        aria-label="新建无痕标签页"
        title="新建无痕标签页"
        disabled={!enabled}
        onClick={createPrivate}
      >
        <EyeOff aria-hidden />
      </IconButton>
      <div ref={host} />
    </ToolToolbar>
  );
}

"use client";

import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  LogOut,
  MessageCircleDashed,
  PanelLeft,
  PanelRight,
  SquarePen,
} from "lucide-react";
import type { CloudAttachment } from "@best/contracts";
import type { ChatViewProps } from "../_lib/chat-view";
import type { AgentChatSlots } from "../../session";
import { ChatComposer } from "./chat-composer";
import { ChatMessages } from "./chat-messages";
import { History } from "./conversation-history";
import { FileLibrary } from "./file-library";
import { TemporaryChat } from "./temporary-chat";
import { CloudInspectorBlocked } from "./cloud-inspector";
import { WebInspector } from "./web-inspector";
import inspector from "./inspector.module.css";
import styles from "./chat.module.css";

const ResourceSpace = lazy(() =>
  import("./resource-space").then((m) => ({ default: m.ResourceSpace })),
);

const defaultWidth = 252;
const minimumWidth = 188;

function SidebarDivider({
  width,
  max,
  change,
}: {
  width: number;
  max: number;
  change(value: number): void;
}) {
  const start = useRef<number | null>(null);
  function resize(value: number) {
    change(Math.min(max, Math.max(minimumWidth, Math.round(value))));
  }
  return (
    <div
      className={styles.divider}
      role="separator"
      aria-label="调整项目栏宽度"
      aria-orientation="vertical"
      aria-valuemin={minimumWidth}
      aria-valuemax={max}
      aria-valuenow={width}
      title="拖动调整宽度，双击恢复默认"
      tabIndex={0}
      onDoubleClick={() => change(defaultWidth)}
      onPointerDown={(event) => {
        if (event.button || !event.isPrimary) return;
        event.preventDefault();
        start.current = event.clientX - width;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (
          start.current !== null &&
          event.currentTarget.hasPointerCapture(event.pointerId)
        )
          resize(event.clientX - start.current);
      }}
      onLostPointerCapture={() => {
        start.current = null;
      }}
      onKeyDown={(event) => {
        const value = {
          ArrowLeft: width - 12,
          ArrowRight: width + 12,
          Home: minimumWidth,
          End: max,
        }[event.key];
        if (typeof value !== "number") return;
        event.preventDefault();
        resize(value);
      }}
    />
  );
}

export function ChatView({
  visible,
  light,
  mobile,
  desktopBar,
  agentSlots,
  local,
  selectCloud,
  spaceOpen,
  closeSpace,
  ...props
}: ChatViewProps & {
  visible: boolean;
  light: boolean;
  mobile: boolean;
  agentSlots?: AgentChatSlots;
  local?: boolean;
  selectCloud?: () => void;
  spaceOpen: boolean;
  closeSpace: () => void;
  desktopBar?: Readonly<{
    brand: React.ReactNode;
    active: boolean;
  }>;
}) {
  const { conversationId, messages, onNew, onSelect } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const inspectorButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const selected = useRef<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [preferredWidth, setWidth] = useState(defaultWidth);
  const [maxWidth, setMaxWidth] = useState(400);
  const [showResults, setShowResults] = useState(false);
  const [temporary, setTemporary] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const width = Math.min(preferredWidth, maxWidth);
  const desktop = !!desktopBar;
  const cloudBusy = props.sending || !!props.confirmation || !!props.queue?.items.length;
  const scope = conversationId ?? props.draftSlot ?? "";
  const [previousScope, setPreviousScope] = useState(scope);
  // Reset before rendering a different destination. A late picker result
  // must not be delivered to a different draft, even for a single frame.
  if (previousScope !== scope) setPreviousScope(scope);
  if (temporary && (scope !== previousScope || !visible || local || cloudBusy)) {
    setTemporary(false);
  }
  if (libraryOpen && (scope !== previousScope || !visible)) setLibraryOpen(false);
  const temp = temporary && visible && !local;
  const canAttach =
    !cloudBusy && !local && !temp && !props.loadingMessages && !!props.onAttachmentsChange;
  useEffect(() => {
    if (!desktop) return;
    function measure() {
      setMaxWidth(
        Math.max(minimumWidth, Math.min(400, window.innerWidth - 52 - 380)),
      );
    }
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [desktop]);
  const useDrawer = mobile && !desktopBar;
  const compact = useDrawer || (collapsed && !showResults);
  const resourceTarget = String(local) + ":" + String(agentSlots?.resourceReveal);
  const spaceRef = useRef<{ open: boolean; scope: string; target: string }>(
    { open: false, scope, target: resourceTarget },
  );
  useLayoutEffect(() => {
    const previous = spaceRef.current;
    spaceRef.current = { open: spaceOpen, scope, target: resourceTarget };
    if (spaceOpen && !previous.open) {
      drawer.current?.close();
      setShowResults(false);
      setInspecting(false);
    }
    if (
      spaceOpen &&
      previous.open &&
      visible &&
      (previous.scope !== scope || previous.target !== resourceTarget)
    )
      closeSpace();
  }, [spaceOpen, visible, scope, resourceTarget, closeSpace]);
  const welcome =
    !temp && !local && !conversationId && !messages.length && !props.loadingMessages;
  const title = local
    ? agentSlots?.title || "新对话"
    : welcome && !desktopBar
      ? "Best"
      : props.currentTitle || "新对话";

  useEffect(() => {
    if (conversationId && selected.current === conversationId) {
      heading.current?.focus({ preventScroll: true });
    }
    selected.current = null;
  }, [conversationId]);

  function newChat() {
    drawer.current?.close();
    setShowResults(false);
    setTemporary(false);
    setLibraryOpen(false);
    if (spaceOpen) closeSpace();
    selected.current = null;
    if (agentSlots) {
      // The desktop picker lives in the sidebar, including in compact mode.
      setCollapsed(false);
      return agentSlots.onNew();
    }
    onNew();
    input.current?.focus();
  }

  function openTemporary() {
    drawer.current?.close();
    if (temporary || cloudBusy) {
      if (spaceOpen) closeSpace();
      return;
    }
    setInspecting(false);
    if (local) {
      selectCloud?.();
      agentSlots?.revealChat?.();
    }
    setLibraryOpen(false);
    if (spaceOpen && !local) closeSpace();
    setShowResults(false);
    setTemporary(true);
  }

  function toggleLibrary() {
    if (libraryOpen) {
      setLibraryOpen(false);
      return;
    }
    drawer.current?.close();
    setShowResults(false);
    setLibraryOpen(true);
  }

  function attachFiles(files: CloudAttachment[]) {
    if (!files.length || !canAttach || !props.onAttachmentsChange) return;
    props.onAttachmentsChange([...(props.attachments ?? []), ...files]);
    setLibraryOpen(false);
    if (spaceOpen) closeSpace();
    requestAnimationFrame(() => input.current?.focus());
  }

  function select(id: string) {
    if (agentSlots && props.sending && id !== conversationId) return;
    agentSlots?.revealChat?.();
    if (local) selectCloud?.();
    drawer.current?.close();
    setShowResults(false);
    setTemporary(false);
    setLibraryOpen(false);
    if (spaceOpen && !local) closeSpace();
    if (id === conversationId) {
      onSelect(id);
      heading.current?.focus({ preventScroll: true });
      return;
    }
    selected.current = id;
    onSelect(id);
  }

  function toggleSidebar() {
    if (desktopBar) {
      setShowResults(false);
      setCollapsed(!compact);
      requestAnimationFrame(() =>
        (compact ? closeButton : openButton).current?.focus(),
      );
    } else if (mobile) {
      if (drawer.current?.open) drawer.current.close();
      else drawer.current?.showModal();
    } else {
      setCollapsed(!collapsed);
      requestAnimationFrame(() =>
        (collapsed ? closeButton : openButton).current?.focus(),
      );
    }
  }

  function openMessageLink(event: React.MouseEvent<HTMLElement>) {
    if (
      !agentSlots?.openUrl ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      !(event.target instanceof Element)
    )
      return;
    const link = event.target.closest("a[href]");
    if (
      !(link instanceof HTMLAnchorElement) ||
      link.hasAttribute("download") ||
      !link.closest("." + CSS.escape(styles.reply)) ||
      !/^https?:\/\//i.test(link.getAttribute("href") ?? "")
    )
      return;
    event.preventDefault();
    agentSlots.openUrl(link.href);
  }

  const sidebar = (
    <aside
      className={styles.nav}
      aria-label="对话侧栏"
      hidden={!useDrawer && compact}
    >
      {desktopBar ? (
        <header className={styles.captionSide}>
          {agentSlots?.picker ?? desktopBar.brand}
          <button
            ref={closeButton}
            className={styles.icon}
            onClick={toggleSidebar}
            title="收起侧栏"
            aria-label="收起侧栏"
            aria-expanded={true}
          >
            <PanelLeft aria-hidden />
          </button>
        </header>
      ) : (
        <div className={styles.brandbar}>
          <h2>会话</h2>
          <button
            ref={closeButton}
            className={styles.icon}
            onClick={toggleSidebar}
            aria-label="收起侧栏"
            title="收起侧栏"
          >
            <PanelLeft aria-hidden />
          </button>
        </div>
      )}
      <button
        className={styles.newChat}
        onClick={newChat}
        title={agentSlots?.newLabel}
      >
        <SquarePen aria-hidden />
        新对话
      </button>
      <div className={styles.navItems}>
        <button
          type="button"
          className={styles.navItem}
          disabled={cloudBusy}
          aria-current={temp ? "page" : undefined}
          onClick={openTemporary}
        >
          <MessageCircleDashed aria-hidden />
          临时聊天
        </button>
      </div>
      <History
        {...props}
        conversationId={temp ? null : conversationId}
        local={local}
        projects={agentSlots?.projects}
        conversationProjects={agentSlots?.conversationProjects}
        onSelect={select}
        desktopSearch={
          desktopBar && {
            active: desktopBar.active && !props.confirmation,
            reveal: () => setShowResults(true),
            cancel: () => {
              setShowResults(false);
              heading.current?.focus({ preventScroll: true });
            },
          }
        }
      />
      {desktopBar && (
        <SidebarDivider width={width} max={maxWidth} change={setWidth} />
      )}
    </aside>
  );

  const titleLabel = (
    <div className={styles.heading} ref={heading} tabIndex={-1} title={temp ? "临时聊天" : title}>
      {temp ? "临时聊天" : title}
    </div>
  );
  const newButton = compact && (
    <button
      className={styles.icon}
      onClick={newChat}
      title="新对话"
      aria-label="新对话"
    >
      <SquarePen aria-hidden />
    </button>
  );
  const desktopHeading = (
    <div className={styles.desktopHeading}>
      {compact && (
        <button
          ref={openButton}
          className={styles.icon}
          onClick={toggleSidebar}
          title="打开历史对话"
          aria-label="打开历史对话"
          aria-expanded={false}
        >
          <PanelLeft aria-hidden />
        </button>
      )}
      {titleLabel}
      {temp ? (
        <button type="button" className={styles.icon} title="退出临时聊天"
          aria-label="退出临时聊天" onClick={() => setTemporary(false)}>
          <LogOut aria-hidden />
        </button>
      ) : newButton}
    </div>
  );

  const content = (
    <>
      <main
        className={styles.main}
        data-model-pane=""
        hidden={local || temp}
        onClick={desktop ? openMessageLink : undefined}
      >
        {!desktopBar && (
          <header className={styles.header}>
            {compact && (
              <button
                ref={openButton}
                className={styles.icon}
                onClick={toggleSidebar}
                title="打开历史对话"
                aria-label="打开历史对话"
                aria-haspopup={mobile ? "dialog" : undefined}
              >
                <PanelLeft aria-hidden />
              </button>
            )}
            {titleLabel}
            {newButton}
            <button
              type="button"
              ref={inspectorButton}
              className={`${styles.icon} ${inspector.toggle}`}
              aria-expanded={inspecting}
              onClick={() => setInspecting(!inspecting)}
              aria-label="切换右侧栏"
              title={inspecting ? "关闭右侧栏" : "摘要与执行进度"}
            >
              <PanelRight aria-hidden />
            </button>
          </header>
        )}
        {!welcome && (
          <ChatMessages
            key={conversationId}
            {...props}
            active={visible && !temp && !local && !spaceOpen}
          />
        )}
        <ChatComposer
          {...props}
          onNew={agentSlots ? newChat : onNew}
          active={visible && !local && !temp && !spaceOpen}
          welcome={welcome}
          input={input}
        />
      </main>
      {agentSlots && (
        <main
          className={styles.main}
          hidden={!local || temp}
          onClick={desktop ? openMessageLink : undefined}
        >
          {agentSlots.thread}
        </main>
      )}
      {temp && (
        <main className={styles.main} aria-label="临时聊天">
          <TemporaryChat desktopHeader={!!desktopBar} onClose={() => setTemporary(false)} />
        </main>
      )}
    </>
  );

  return (
    <div
      className={styles.chat}
      data-desktop={desktopBar ? true : undefined}
      data-light={light}
      data-welcome={welcome && !spaceOpen}
      data-compact={compact}
      data-unified={!!agentSlots || undefined}
      style={
        desktop
          ? ({ "--history-width": width + "px" } as CSSProperties)
          : undefined
      }
    >
      {useDrawer ? (
        <dialog
          ref={drawer}
          className={styles.drawer}
          aria-label="历史对话"
          onClick={(event) => {
            if (event.target === event.currentTarget) drawer.current?.close();
          }}
        >
          {sidebar}
        </dialog>
      ) : (
        sidebar
      )}
      <div style={{ display: spaceOpen ? "none" : "contents" }}>
        {agentSlots?.workbench ? (
          <CloudInspectorBlocked.Provider value={temp || !visible || spaceOpen}>
            {agentSlots.workbench(content, desktopHeading, spaceOpen)}
          </CloudInspectorBlocked.Provider>
        ) : desktop ? (
          <div className={styles.standalone}>
            <header>{desktopHeading}</header>
            {content}
          </div>
        ) : (
          content
        )}
      </div>
      {/* Native modal dialogs escape an inert ancestor when switching panels. */}
      {!desktopBar && visible && !temp && !spaceOpen && inspecting && (
        <WebInspector
          chat={props}
          onClose={() => {
            setInspecting(false);
            inspectorButton.current?.focus();
          }}
        />
      )}
      {spaceOpen && visible && (
        <Suspense fallback={null}>
          <ResourceSpace
            key={props.userId}
            userId={props.userId}
            projects={agentSlots?.resourceProjects}
            desktop={desktop}
            compact={compact}
            toggleSidebar={toggleSidebar}
            close={closeSpace}
            openLibrary={toggleLibrary}
            attach={canAttach ? attachFiles : undefined}
          />
        </Suspense>
      )}
      {visible && libraryOpen && (
        <FileLibrary
          onClose={() => {
            setLibraryOpen(false);
            if (!temp) input.current?.focus();
          }}
          existing={props.attachments}
          onAttach={canAttach ? attachFiles : undefined}
          conversationId={
            local || temp ? undefined : (conversationId ?? undefined)
          }
        />
      )}
    </div>
  );
}

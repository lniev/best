import { Menu } from "@base-ui/react/menu";
import {
  Settings as SettingsIcon,
  CalendarDays,
  Puzzle,
  FolderOpen,
  LogOut,
  MessageCircleText,
  Moon,
  Sun,
} from "lucide-react";
import {
  memo,
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type { PluginHost } from "../_lib/plugin-host";
import { availablePlugin } from "../_hooks/use-workspace-plugin-view";
import { ChatPluginContext } from "./plugin-workspace/task-context";
import { WorkspaceTaskLayer } from "./plugin-workspace/task-layer";
import { PluginTaskButton } from "./plugin-tasks";
import { PluginNavigation } from "./plugin-workspace/plugin-navigation";
import { LeavePlugin, PluginPanel } from "./plugin-workspace/plugin-panel";
import { usePluginNavigation } from "../_hooks/use-workspace-plugin-navigation";
import { useWorkspace } from "../_hooks/use-workspace";
import { type AgentChatSlots, type ProjectFileAccess, useExtensionSlots } from "../session";
import { BestMark } from "../chat/_components/best-brand";
import { chatPluginTools } from "../chat/_lib/chat-plugins";
import { ChatView } from "../chat/_components/chat-view";
import { CloudInspector } from "../chat/_components/cloud-inspector";
import type { WorkspaceOptions } from "../chat/_hooks/use-chat-workspace";
import { ProjectFilePreferences } from "../chat/_hooks/use-project-file-preference";
import type { McpManagement } from "./mcp/mcp-management";
import { SkillsView } from "./skills/skills-view";
import { Settings, type SettingsSection } from "./settings/settings";
import { AgentManagement } from "./settings/agents";
import styles from "./workspace.module.css";
import { SubscriptionChat } from "./automation/chat-entry";
import { DesktopRunner } from "./automation/desktop-runner";
import type { AutomationInitial } from "./automation";
const Today = lazy(() => import("./automation").then(m => ({default:m.AutomationView})));

const Skills = memo(SkillsView);
const narrowScreen = "(max-width: 729px)";

function subscribeWidth(callback: () => void) {
  const query = window.matchMedia(narrowScreen);
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function useWorkspaceViewport() {
  const platform =
    typeof document === "undefined"
      ? undefined
      : document.documentElement.dataset.bestDesktop;
  const desktop =
    platform === "darwin" || platform === "win32" ? platform : undefined;
  const root = useRef<HTMLDivElement>(null);
  const mobile = useSyncExternalStore(
    subscribeWidth,
    () => window.matchMedia(narrowScreen).matches,
    () => false,
  );

  // Mobile keyboards can shrink the visual viewport without changing dvh.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (desktop || !viewport || !mobile) return;
    const element = root.current;
    function resize() {
      if (!viewport || !element || viewport.scale !== 1) return;
      element.style.height = `${viewport.height}px`;
      element.style.top = `${viewport.offsetTop}px`;
      element.style.setProperty("--drawer-height", `${viewport.height}px`);
      element.style.setProperty("--drawer-top", `${viewport.offsetTop}px`);
    }
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
      element?.style.removeProperty("height");
      element?.style.removeProperty("top");
      element?.style.removeProperty("--drawer-height");
      element?.style.removeProperty("--drawer-top");
    };
  }, [desktop, mobile]);
  return { root, mobile, desktop };
}

const views = [
  { id: "chat", label: "会话", icon: MessageCircleText },
  { id: "today", label: "今日工作台", icon: CalendarDays },
  { id: "resources", label: "资料空间", icon: FolderOpen },
  { id: "skills", label: "插件", icon: Puzzle },
] as const;

function AccountMenu({
  username,
  logoutStatus,
  onLogout,
  onOverlay,
  container,
}: Pick<
  ReturnType<typeof useWorkspace>,
  "username" | "logoutStatus" | "onLogout"
> & {
  onOverlay(open: boolean): void;
  container: RefObject<HTMLElement | null>;
}) {
  const pending = logoutStatus === "pending";
  return (
    <Menu.Root onOpenChange={onOverlay}>
      <Menu.Trigger
        className={`${styles.action} ${styles.accountTrigger}`}
        aria-label={`当前账号：${username}`}
      >
        <bdi className={styles.avatar}>{Array.from(username)[0]}</bdi>
      </Menu.Trigger>
      <Menu.Portal container={container} className="contents">
        <Menu.Positioner
          className={styles.accountPosition}
          side="right"
          align="end"
          sideOffset={10}
          collisionPadding={8}
        >
          <Menu.Popup className={styles.account} aria-label="账号">
            <bdi>{username}</bdi>
            {logoutStatus === "failed" && (
              <p role="alert">退出失败，请重试。</p>
            )}
            <Menu.Item
              onClick={onLogout}
              disabled={pending}
              closeOnClick={false}
            >
              <LogOut size={16} aria-hidden />
              {pending ? "正在退出…" : "退出登录"}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function DesktopBrand() {
  return (
    <span className={styles.desktopBrand}>
      <BestMark />
      Best
    </span>
  );
}

function pageCaption(content: ReactNode) {
  return (
    <div className={styles.caption}>
      <div className={styles.captionRow}>
        <DesktopBrand />
        {content}
      </div>
    </div>
  );
}

function Navigation({
  desktop,
  view,
  lastChat,
  selectView,
  light,
  toggleTheme,
  username,
  logoutStatus,
  onLogout,
  awaitingApproval,
  localAgent,
  apps,
  mobile,
}: {
  desktop: boolean;
  awaitingApproval: boolean;
  localAgent?: { pending: boolean };
  apps: ReturnType<typeof usePluginNavigation>;
  mobile: boolean;
} & Omit<
  ReturnType<typeof useWorkspace>,
  "chat" | "skillsMounted" | "userId"
>) {
  const rail = useRef<HTMLElement>(null);

  return (
    <nav
      inert={apps.full}
      className={styles.rail}
      ref={rail}
      aria-label="工作区"
    >
      {!desktop && (
        <div className={styles.brand} role="img" aria-label="Best">
          <BestMark />
        </div>
      )}
      {views.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          className={styles.action}
          aria-label={
            id === "chat" && (awaitingApproval || localAgent?.pending)
              ? "会话，工具等待确认"
              : label
          }
          aria-current={
            !apps.active &&
            (view === id || (id === "chat" && view === "localAgent"))
              ? "page"
              : undefined
          }
          title={label}
          onClick={() =>
            selectView(
              id === "chat"
                ? localAgent?.pending
                  ? "localAgent"
                  : awaitingApproval
                    ? "chat"
                    : lastChat
                : id,
            )
          }
        >
          <Icon size={id === "chat" ? 19 : 20} aria-hidden />
          {id === "chat" && (awaitingApproval || localAgent?.pending) && (
            <span aria-hidden className={styles.pending} />
          )}
        </button>
      ))}
      {apps.tasks.actions && (
        <PluginTaskButton
          rows={apps.tasks.rows}
          active={apps.tasks.visible}
          className={styles.action}
          open={apps.tasks.showList}
        />
      )}
      {apps.management && (
        <PluginNavigation
          plugins={apps.management}
          current={apps.active?.item.installationId}
          mobile={mobile}
          onOverlay={apps.onOverlay}
        />
      )}
      <button
        type="button"
        className={`${styles.action} ${styles.settings}`}
        aria-label="设置"
        aria-keyshortcuts="Meta+, Control+,"
        aria-current={!apps.active && view === "settings" ? "page" : undefined}
        onClick={() => selectView("settings")}
      >
        <SettingsIcon size={19} aria-hidden />
      </button>
      <button
        type="button"
        className={styles.action}
        aria-label={light ? "切换深色主题" : "切换浅色主题"}
        onClick={toggleTheme}
      >
        {light ? <Moon size={17} aria-hidden /> : <Sun size={17} aria-hidden />}
      </button>
      <AccountMenu
        container={rail}
        username={username}
        logoutStatus={logoutStatus}
        onLogout={onLogout}
        onOverlay={apps.onOverlay}
      />
    </nav>
  );
}

function useAppendQuote(
  chatState: ReturnType<typeof useWorkspace>["chat"] | null,
) {
  // A page selection can outlive its tab. Never reuse the previous tab's
  // callback for a different account, conversation or unsent draft.
  const quoteTarget = useRef<typeof chatState>(null);
  useLayoutEffect(() => {
    quoteTarget.current = chatState;
    return () => {
      quoteTarget.current = null;
    };
  }, [chatState]);
  if (!chatState) return;
  return (text: string) => {
    const target = quoteTarget.current;
    if (
      !target ||
      target.userId !== chatState.userId ||
      target.conversationId !== chatState.conversationId ||
      (!target.conversationId && target.draftSlot !== chatState.draftSlot) ||
      !text.trim()
    )
      return;
    const block = text.trim().replace(/\r\n?/g, "\n").replace(/^/gm, "> ");
    target.onDraftChange(target.draft ? target.draft + "\n\n" + block : block);
  };
}

type WorkspaceProps = WorkspaceOptions & {
  mcpManagement?: McpManagement;
  pluginHost?: PluginHost;
};

export function Workspace(props: WorkspaceProps) {
  const preferences = useState(() => new Set<string>());
  return (
    <ProjectFilePreferences.Provider value={preferences}>
      <WorkspaceContent {...props} />
    </ProjectFilePreferences.Provider>
  );
}

function WorkspaceContent({
  mcpManagement,
  pluginHost,
  ...options
}: WorkspaceProps) {
  const { root, mobile, desktop: platform } = useWorkspaceViewport();
  const { localAgent, localView } = useExtensionSlots() ?? {};
  const desktop = platform ?? (localAgent ? "linux" : undefined);
  const [localPending, setLocalPending] = useState(false);
  const [projectFiles, setProjectFiles] = useState<ProjectFileAccess>();
  const workspace = useWorkspace(
    { ...options, projectFiles: localAgent ? projectFiles : undefined },
    localAgent ? localView : undefined,
  );
  const apps = usePluginNavigation(workspace, pluginHost);
  const { active, management } = apps;
  const pluginReturn = useRef<"plugins" | "apps">("plugins");

  useLayoutEffect(() => {
    if (!active) return;
    const source = active.trigger.closest<HTMLElement>("[data-plugin-section]")
      ?.dataset.pluginSection;
    if (source === "apps" || source === "plugins") {
      pluginReturn.current = source;
    } else if (active.intent && active.intent.kind !== "sidebar") {
      pluginReturn.current = "plugins";
    } else {
      pluginReturn.current = "apps";
    }
  }, [active]);
  const { chat: chatState, skillsMounted, userId, ...navigation } = workspace;
  const { view, light } = navigation;
  const [automation, setAutomation] = useState<AutomationInitial>();
  const covered = mobile && apps.tasks.visible;
  const available = !covered && !active;
  const chatVisible =
    available &&
    (view === "chat" || view === "localAgent" || view === "resources");
  const { cancelQueue } = workspace;
  useEffect(() => {
    const cloudChat =
      view === "chat" ||
      (view === "resources" && workspace.lastChat === "chat");
    if (!chatVisible || !cloudChat) cancelQueue();
  }, [chatVisible, view, workspace.lastChat, cancelQueue]);
  const [section, setSection] = useState<SettingsSection>("general");
  const settingsVisible = available && view === "settings";
  const managing = settingsVisible && section === "agents";
  const enabled =
    !apps.overlay &&
    !apps.leave &&
    !apps.checking &&
    !apps.tasks.visible &&
    !apps.approval &&
    navigation.logoutStatus !== "pending";

  function openAgentSettings() {
    setSection("agents");
    apps.select("settings");
  }

  function openBrowserSettings() {
    setSection("browser");
    apps.select("settings");
  }

  function openComputerSettings() {
    setSection("computer");
    apps.select("settings");
  }

  const settingsKey = useEffectEvent((event: KeyboardEvent) => {
    if (
      !enabled ||
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat ||
      event.altKey ||
      event.shiftKey ||
      document.querySelector(
        'dialog[open], [role="dialog"]:not([hidden]), [role="menu"]',
      )
    )
      return;
    if ((event.metaKey || event.ctrlKey) && event.key === ",") {
      event.preventDefault();
      if (!settingsVisible) apps.select("settings");
    } else if (
      settingsVisible &&
      event.key === "Escape" &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      // Let Escape clear a nonempty search field before leaving settings.
      if (
        event.target instanceof HTMLInputElement &&
        event.target.type === "search" &&
        event.target.value
      )
        return;
      event.preventDefault();
      apps.select(workspace.lastChat);
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => settingsKey(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  function newCloudChat(slot?: string) {
    if (chatState.sending || !enabled) return;
    chatState.openDraft(slot ?? crypto.randomUUID());
    apps.select("chat");
  }

  const canQuote =
    localAgent &&
    chatVisible &&
    view === "chat" &&
    enabled &&
    !chatState.inspectorUnavailable &&
    !chatState.confirmation;
  const appendQuote = useAppendQuote(canQuote ? chatState : null);

  function renderChat(slots?: AgentChatSlots) {
    const local = !!slots && workspace.lastChat === "localAgent";
    return (
      <>
        <div
          className={
            desktop ? `${styles.panel} ${styles.chatPanel}` : styles.panel
          }
          inert={!chatVisible}
        >
          <SubscriptionChat.Provider value={(instruction) => {
            setAutomation({ page:"subscriptions", instruction });
            apps.select("today");
          }}>
          <ChatPluginContext.Provider value={apps.tasks.chatTasks}>
            <ChatView
              {...chatState}
              visible={chatVisible}
              desktopBar={
                desktop
                  ? {
                      brand: <DesktopBrand />,
                      active:
                        chatVisible &&
                        enabled &&
                        (local || !chatState.confirmation),
                    }
                  : undefined
              }
              tools={chatPluginTools(chatState.tools, management)}
              light={light}
              mobile={mobile}
              agentSlots={slots}
              local={local}
              selectCloud={() => apps.select("chat")}
              spaceOpen={view === "resources"}
              closeSpace={() => apps.select(workspace.lastChat)}
            />
          </ChatPluginContext.Provider>
          </SubscriptionChat.Provider>
        </div>
        {settingsVisible && (
          <div className={`${styles.panel} ${styles.settingsPanel}`}>
            {desktop && pageCaption("设置")}
            <Settings
              userId={userId}
              models={chatState.modelOptions}
              desktop={!!localAgent}
              section={section}
              select={setSection}
              back={() => apps.select(workspace.lastChat)}
              username={workspace.username}
              appearance={workspace.appearance}
              setAppearance={workspace.setAppearance}
              logoutStatus={workspace.logoutStatus}
              onLogout={apps.logout}
              browserSettings={localAgent ? slots?.browserSettings : undefined}
              computerSettings={
                localAgent ? slots?.computerSettings : undefined
              }
              manager={
                localAgent ? (
                  slots?.manager
                ) : (
                  <AgentManagement
                    models={chatState.modelOptions}
                    checkingModels={chatState.checkingModels}
                    reloadModels={chatState.refreshForAgent}
                    onChat={() => newCloudChat()}
                    disabled={!enabled}
                    busy={chatState.sending}
                  />
                )
              }
            />
          </div>
        )}
      </>
    );
  }
  return (
    <div
      ref={root}
      className={styles.workspace}
      data-light={light}
      data-caption={desktop}
    >
      <Navigation
        {...navigation}
        desktop={!!desktop}
        apps={apps}
        mobile={mobile}
        selectView={(next) => {
          if(next==="today")setAutomation(undefined);
          apps.select(next);
        }}
        onLogout={apps.logout}
        localAgent={localAgent && { pending: localPending }}
        awaitingApproval={
          !!chatState.confirmation && (!!active || view !== "chat")
        }
      />
      {localAgent && <DesktopRunner key={userId} userId={userId}/>}
      {view==="today" && (
        <div className={styles.panel} inert={!available} hidden={!!active} style={{flexDirection:"column"}}>
          {desktop && pageCaption(<strong>今日工作台</strong>)}
          <Suspense fallback={<p role="status">正在打开今日工作台…</p>}>
            <Today userId={userId} initial={automation}
              onChat={prompt=>{
                chatState.onDraftChange([chatState.draft,prompt].filter(Boolean).join("\n\n"));
                apps.select("chat");
              }}
              onSpace={()=>apps.select("resources")}
            />
          </Suspense>
        </div>
      )}
      {localAgent
        ? localAgent({
            userId: options.user.id,
            active: (managing || chatVisible) && enabled,
            local: workspace.lastChat === "localAgent",
            managing,
            cloudBusy: chatState.sending,
            cloud: {
              setProjectFiles,
              appendQuote,
              inspector: (view) => (
                <CloudInspector view={view} chat={chatState} />
              ),
              current: chatState.conversationId,
              draftSlot: chatState.draftSlot,
              created: chatState.createdChat,
              removed: chatState.removedChat,
              title: chatState.currentTitle,
              history: chatState.conversations,
              select(id) {
                if (!chatState.sending && id !== chatState.conversationId)
                  chatState.openSavedChat(id);
                apps.select("chat");
              },
            },
            render: renderChat,
            openChat: (local) => apps.select(local ? "localAgent" : "chat"),
            openManager: openAgentSettings,
            openBrowserSettings,
            openComputerSettings,
            models: chatState.modelOptions,
            checkingModels: chatState.checkingModels,
            reloadModels: chatState.refreshForAgent,
            newCloudChat: chatState.sending ? undefined : newCloudChat,
            onApprovalChange: setLocalPending,
          })
        : renderChat()}
      {skillsMounted && (
        <div
          className={styles.panel}
          inert={covered}
          hidden={!!active || view !== "skills"}
        >
          <Skills
            renderCaption={desktop ? pageCaption : undefined}
            mcpManagement={mcpManagement}
            plugins={management}
            pluginVisit={apps.visit}
            pluginReturn={pluginReturn}
            userId={userId}
            light={light}
            mobile={mobile}
          />
        </div>
      )}
      {active && apps.view && (
        <PluginPanel
          renderCaption={desktop ? pageCaption : undefined}
          taskOpen={!!desktop && apps.tasks.visible}
          covered={!!desktop && covered}
          active={active}
          view={apps.view}
          full={apps.full}
          toggle={apps.toggle}
          checking={apps.checking}
          obscured={
            apps.overlay ||
            !!apps.leave ||
            apps.checking ||
            apps.tasks.visible ||
            !!apps.approval
          }
          hasChat={apps.hasChat}
          back={apps.back}
          retry={apps.retry}
          available={
            !!pluginHost &&
            ("binding" in active.item ||
              (active.intent
                ? !!apps.tasks.actions
                : !!pluginHost.openPackage)) &&
            availablePlugin(active, management?.data ?? null, Number(userId))
          }
        />
      )}
      <WorkspaceTaskLayer
        apps={apps}
        mobile={mobile}
        renderCaption={desktop && covered ? pageCaption : undefined}
      />
      {apps.leave && <LeavePlugin leave={apps.confirm} cancel={apps.cancel} />}
    </div>
  );
}

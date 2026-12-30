"use client";

import {
  CalendarDays,
  FolderOpen,
  LogIn,
  MessageCircleDashed,
  MessageCircleText,
  Moon,
  PanelLeft,
  Puzzle,
  Search,
  Settings,
  SquarePen,
  Sun,
  X,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { useAppearance } from "../_hooks/use-appearance";
import { useExtensionSlots, type AgentChatSlots } from "../session";
import { BestMark } from "../chat/_components/best-brand";
import { isConversationSearchKey } from "../chat/_components/conversation-search";
import { SidebarDivider, useSidebarWidth } from "../chat/_components/sidebar-divider";
import {
  AppearanceSettings,
  SettingsLayout,
  type SettingsSection,
} from "./settings/settings-layout";
import chat from "../chat/_components/chat.module.css";
import settings from "./settings/settings.module.css";
import styles from "./workspace.module.css";
import local from "./local-workspace.module.css";

type Props = { userId: number; onLogin(): void };
const cloudViews = [
  { label: "今日工作台", icon: CalendarDays },
  { label: "资料空间", icon: FolderOpen },
  { label: "插件", icon: Puzzle },
];
const noCloudHistory = [] as const;
const noCloudRows = () => null;

function overlayOpen() {
  return document.querySelector('dialog[open], [role="dialog"]:not([hidden]), [role="menu"]');
}

function LocalConversation({
  slots,
  platform,
  light,
  active,
  onLogin,
}: {
  slots: AgentChatSlots;
  platform: string;
  light: boolean;
  active: boolean;
  onLogin(): void;
}) {
  const [collapsed, collapse] = useState(false);
  const [query, search] = useState("");
  const sidebar = useSidebarWidth(true);
  const field = useRef<HTMLInputElement>(null);
  const history = useRef<HTMLElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const open = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!active) return;
    let frame = 0;
    function focusSearch(event: KeyboardEvent) {
      if (!isConversationSearchKey(platform, event) || overlayOpen()) return;
      event.preventDefault();
      collapse(false);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        field.current?.focus({ preventScroll: true });
        field.current?.select();
      });
    }
    window.addEventListener("keydown", focusSearch);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", focusSearch);
    };
  }, [active, platform]);

  function changeSearch(value: string) {
    search(value);
    history.current?.scrollTo(0, 0);
  }
  function toggleSidebar() {
    collapse(!collapsed);
    requestAnimationFrame(() => (collapsed ? close : open).current?.focus());
  }
  function newChat() {
    collapse(false);
    slots.onNew();
  }
  function openLink(event: MouseEvent<HTMLElement>) {
    if (
      !slots.openUrl || event.defaultPrevented || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      !(event.target instanceof Element)
    ) return;
    const link = event.target.closest("a[href]");
    if (
      !(link instanceof HTMLAnchorElement) || link.hasAttribute("download") ||
      !link.closest("." + CSS.escape(chat.reply)) ||
      !/^https?:\/\//i.test(link.getAttribute("href") ?? "")
    ) return;
    event.preventDefault();
    slots.openUrl(link.href);
  }

  const title = slots.title || "新对话";
  const caption = (
    <div className={chat.desktopHeading}>
      {collapsed && (
        <button ref={open} type="button" className={chat.icon} aria-expanded={false}
          aria-label="打开历史对话" title="打开历史对话" onClick={toggleSidebar}>
          <PanelLeft aria-hidden />
        </button>
      )}
      <div ref={heading} className={chat.heading} tabIndex={-1} title={title}>{title}</div>
      {collapsed && (
        <button type="button" className={chat.icon} onClick={newChat} aria-label="新对话" title={slots.newLabel}>
          <SquarePen aria-hidden />
        </button>
      )}
    </div>
  );
  const content = <main className={chat.main} onClick={openLink}>{slots.thread}</main>;
  return (
    <div className={chat.chat} data-desktop data-light={light} data-compact={collapsed} data-unified
      style={{ "--history-width": sidebar.width + "px" } as CSSProperties}>
      <aside className={chat.nav} aria-label="对话侧栏" hidden={collapsed}>
        <header className={chat.captionSide}>
          {slots.picker}
          <button ref={close} type="button" className={chat.icon} aria-expanded
            aria-label="收起侧栏" title="收起侧栏" onClick={toggleSidebar}>
            <PanelLeft aria-hidden />
          </button>
        </header>
        <button type="button" className={chat.newChat} title={slots.newLabel} onClick={newChat}>
          <SquarePen aria-hidden />
          新对话
        </button>
        <div className={chat.navItems}>
          <button type="button" className={chat.navItem} onClick={onLogin} title="登录后使用临时聊天">
            <MessageCircleDashed aria-hidden />
            临时聊天
          </button>
        </div>
        <div className={chat.search}>
          <Search aria-hidden />
          <input
            ref={field}
            type="search"
            aria-keyshortcuts={platform === "darwin" ? "Meta+K" : "Control+K"}
            aria-label="搜索项目和会话"
            placeholder="搜索项目和会话"
            autoComplete="off"
            maxLength={200}
            value={query}
            onChange={(event) => changeSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (query) changeSearch("");
              else heading.current?.focus({ preventScroll: true });
            }}
          />
          {query ? (
            <button type="button" className={chat.icon} aria-label="清空搜索"
              onClick={() => { changeSearch(""); field.current?.focus(); }}>
              <X aria-hidden />
            </button>
          ) : (
            <kbd aria-hidden>{platform === "darwin" ? "⌘ K" : "Ctrl K"}</kbd>
          )}
        </div>
        <nav ref={history} className={chat.history} aria-label="历史对话">
          {slots.projects?.(query, noCloudHistory, noCloudRows)}
        </nav>
        <SidebarDivider {...sidebar} />
      </aside>
      {slots.workbench ? slots.workbench(content, caption, !active) : (
        <div className={chat.standalone}>
          <header>{caption}</header>
          {content}
        </div>
      )}
    </div>
  );
}

// A device profile has its own local slots and appearance. Mount no cloud
// chat, user profile, plugin host or background subscription in this shell.
export function LocalWorkspace({ userId, onLogin }: Props) {
  const agent = useExtensionSlots()?.localAgent;
  const appearance = useAppearance(userId);
  const [pending, setPending] = useState(false);
  const [section, select] = useState<SettingsSection>("general");
  const [inSettings, showSettings] = useState(false);
  const [draftSlot] = useState(() => crypto.randomUUID());
  const platform = typeof document === "undefined"
    ? "linux" : document.documentElement.dataset.bestDesktop ?? "linux";
  const managing = inSettings && section === "agents";
  function settingsPage(next: SettingsSection) {
    select(next);
    showSettings(true);
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing ||
          event.altKey || event.shiftKey || overlayOpen()) return;
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        showSettings(true);
      } else if (inSettings && !event.ctrlKey && !event.metaKey && event.key === "Escape") {
        if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value) return;
        event.preventDefault();
        showSettings(false);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [inSettings]);

  function render(slots?: AgentChatSlots) {
    return (
      <>
        <div className={styles.panel + " " + styles.chatPanel} inert={inSettings}>
          {slots && (
            <LocalConversation slots={slots} platform={platform} light={appearance.light}
              active={!inSettings} onLogin={onLogin} />
          )}
        </div>
        {inSettings && (
          <div className={styles.panel + " " + styles.settingsPanel}>
            <div className={styles.caption}>
              <div className={styles.captionRow}>
                <span className={styles.desktopBrand}><BestMark />Best</span>
                设置
              </div>
            </div>
            <SettingsLayout
              section={section}
              select={select}
              back={() => showSettings(false)}
              manager={slots?.manager}
              browserSettings={slots?.browserSettings}
              computerSettings={slots?.computerSettings}
            >
              <section className={settings.general} aria-label="通用设置">
                <div className={settings.content}>
                  <h1>通用</h1>
                  <AppearanceSettings {...appearance} />
                  <section className={settings.account}>
                    <h2>账号</h2>
                    <div className={settings.profile}>
                      <div>
                        <bdi>未登录</bdi>
                        <p>登录后可使用 Best Cloud 和云端服务。</p>
                      </div>
                      <button type="button" onClick={onLogin}><LogIn size={15} aria-hidden />登录</button>
                    </div>
                  </section>
                </div>
              </section>
            </SettingsLayout>
          </div>
        )}
      </>
    );
  }

  return (
    <div className={styles.workspace} data-light={appearance.light} data-caption={platform}>
      <nav className={styles.rail} aria-label="工作区">
        <button type="button" className={styles.action} title="会话"
          aria-label={pending ? "会话，工具等待确认" : "会话"}
          aria-current={inSettings ? undefined : "page"} onClick={() => showSettings(false)}>
          <MessageCircleText size={19} aria-hidden />
          {pending && <span aria-hidden className={styles.pending} />}
        </button>
        {cloudViews.map(({ label, icon: Icon }) => (
          <button key={label} type="button" className={styles.action}
            title={"登录后使用" + label} aria-label={label} onClick={onLogin}>
            <Icon size={20} aria-hidden />
          </button>
        ))}
        <button type="button" className={styles.action + " " + styles.settings} aria-label="设置"
          aria-keyshortcuts="Meta+, Control+," aria-current={inSettings ? "page" : undefined}
          onClick={() => showSettings(true)}>
          <Settings size={19} aria-hidden />
        </button>
        <button type="button" className={styles.action} onClick={appearance.toggleTheme}
          aria-label={appearance.light ? "切换深色主题" : "切换浅色主题"}>
          {appearance.light ? <Moon size={17} aria-hidden /> : <Sun size={17} aria-hidden />}
        </button>
        <button type="button" className={local.login} onClick={onLogin} title="登录 Best">
          登录
        </button>
      </nav>
      {agent?.({
        userId,
        requestLogin: onLogin,
        active: !inSettings || managing,
        local: true,
        managing,
        cloudBusy: false,
        cloud: { current: null, draftSlot, title: null, history: noCloudHistory, select: onLogin },
        render,
        openChat: (useLocal) => useLocal ? showSettings(false) : onLogin(),
        openManager: () => settingsPage("agents"),
        openBrowserSettings: () => settingsPage("browser"),
        openComputerSettings: () => settingsPage("computer"),
        checkingModels: false,
        reloadModels: onLogin,
        newCloudChat: onLogin,
        onApprovalChange: setPending,
      })}
    </div>
  );
}

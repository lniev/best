"use client";

import { LogIn } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { Button } from "@best/ui/button";
import { useAppearance } from "../_hooks/use-appearance";
import { useExtensionSlots, type AgentChatSlots } from "../session";
import { EveronLogo } from "../brand";
import {
  ConversationHeading,
  ConversationSidebar,
  SidebarSearch,
} from "../chat/_components/conversation-sidebar";
import { SidebarDivider, useSidebarWidth } from "../chat/_components/sidebar-divider";
import {
  GeneralSettings,
  SettingsLayout,
  type SettingsSection,
} from "./settings/settings-layout";
import chat from "../chat/_components/chat.module.css";
import styles from "./workspace.module.css";
import { AccountMenu } from "./account-menu";
import { WorkspaceRail } from "./workspace-rail";

type Props = { userId: number; onLogin(): void };
const noCloudHistory = [] as const;
const noCloudRows = () => null;

function overlayOpen() {
  return document.querySelector('dialog[open], [role="dialog"]:not([hidden]), [role="menu"]');
}

function LocalConversation({
  slots,
  light,
  active,
  onLogin,
}: {
  slots: AgentChatSlots;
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
      <ConversationHeading
        compact={collapsed}
        title={title}
        newTitle={slots.newLabel}
        headingRef={heading}
        openRef={open}
        onExpand={toggleSidebar}
        onNew={newChat}
      />
    </div>
  );
  const content = <main className={chat.main} onClick={openLink}>{slots.thread}</main>;
  return (
    <div className={chat.chat} data-desktop data-light={light} data-compact={collapsed} data-unified
      style={{ "--history-width": sidebar.width + "px" } as CSSProperties}>
      <ConversationSidebar
        hidden={collapsed}
        caption={slots.picker}
        density="compact"
        collapseRef={close}
        onCollapse={toggleSidebar}
        newTitle={slots.newLabel}
        onNew={newChat}
        temporaryTitle="登录后使用临时聊天"
        onTemporary={onLogin}
      >
        <SidebarSearch
          field={field}
          query={query}
          onChange={changeSearch}
          projects
          desktop={{
            active,
            reveal: () => collapse(false),
            cancel: () => heading.current?.focus({ preventScroll: true }),
          }}
        />
        <nav ref={history} className={chat.history} aria-label="历史对话">
          {slots.projects?.(query, noCloudHistory, noCloudRows)}
        </nav>
        <SidebarDivider {...sidebar} />
      </ConversationSidebar>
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
  const rail = useRef<HTMLElement>(null);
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
            <LocalConversation slots={slots} light={appearance.light}
              active={!inSettings} onLogin={onLogin} />
          )}
        </div>
        {inSettings && (
          <div className={styles.panel + " " + styles.settingsPanel}>
            <div className={styles.caption}>
              <div className={styles.captionRow}>
                <span className={styles.desktopBrand}><EveronLogo /></span>
                设置
              </div>
            </div>
            <SettingsLayout
              light={appearance.light}
              section={section}
              select={select}
              back={() => showSettings(false)}
              manager={slots?.manager}
              browserSettings={slots?.browserSettings}
              computerSettings={slots?.computerSettings}
            >
              <GeneralSettings
                {...appearance}
                accountAction={
                  <Button variant="outline" onClick={onLogin}><LogIn aria-hidden />登录</Button>
                }
              />
            </SettingsLayout>
          </div>
        )}
      </>
    );
  }

  return (
    <div className={styles.workspace} data-ev-workspace="" data-light={appearance.light} data-caption={platform}>
      <WorkspaceRail
        ref={rail}
        current={inSettings ? undefined : "chat"}
        guest
        pending={pending}
        navigate={id => id === "chat" ? showSettings(false) : onLogin()}
      >
        <AccountMenu
          container={rail}
          onLogin={onLogin}
          onSettings={() => settingsPage("general")}
          inSettings={inSettings}
        />
      </WorkspaceRail>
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

import { useEffect, useEffectEvent, type ReactNode, type Ref, type RefObject } from "react";
import { LogOut, MessageCircleDashed, PanelLeft, Search, SquarePen, X } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import { isConversationSearchKey } from "./conversation-search";
import styles from "./chat.module.css";

export function ConversationSidebar({
  children, picker, collapseRef, hidden, density, newTitle, newDisabled, temporary,
  temporaryDisabled, temporaryTitle, onCollapse, onNew, onTemporary,
}: {
  children: ReactNode;
  picker?: ReactNode;
  collapseRef?: Ref<HTMLButtonElement>;
  hidden?: boolean;
  density?: "compact" | "comfortable";
  newTitle?: string;
  newDisabled?: boolean;
  temporary?: boolean;
  temporaryDisabled?: boolean;
  temporaryTitle?: string;
  onCollapse?(): void;
  onNew(): void;
  onTemporary(): void;
}) {
  const create = (
    <Button type="button" variant={picker ? "ghost" : "outline"} className={styles.newChat}
      onClick={onNew} aria-label="新对话" title={newTitle} disabled={newDisabled}>
      <SquarePen aria-hidden /><span>新对话</span>
    </Button>
  );
  return (
    <aside className={styles.nav} data-density={density} aria-label="对话侧栏" hidden={hidden}>
      {onCollapse && (
        <header className={styles.brandbar}>
          <h2>会话</h2>
          <IconButton
            ref={collapseRef} type="button" className={styles.icon}
            onClick={onCollapse} aria-label="收起侧栏" title="收起侧栏" aria-expanded
          >
            <PanelLeft aria-hidden />
          </IconButton>
        </header>
      )}
      <div className={styles.navItems}>
        {picker ? (
          <div role="group" aria-label="新建对话" className={styles.newGroup}>
            {create}
            {picker}
          </div>
        ) : create}
        <Button
          type="button" variant="ghost" className={styles.navItem} onClick={onTemporary}
          title={temporaryTitle} disabled={temporaryDisabled} aria-current={temporary ? "page" : undefined}
        >
          <MessageCircleDashed aria-hidden />临时聊天
        </Button>
      </div>
      {children}
    </aside>
  );
}

export function ConversationHeading({
  title, newTitle, newDisabled, headingRef, openRef, compact, drawer, onExpand, onNew, onExitTemporary,
}: {
  title: string;
  newTitle?: string;
  newDisabled?: boolean;
  headingRef?: Ref<HTMLDivElement>;
  openRef?: Ref<HTMLButtonElement>;
  compact: boolean;
  drawer?: boolean;
  onExpand?(): void;
  onNew(): void;
  onExitTemporary?(): void;
}) {
  return (
    <>
      {compact && onExpand && (
        <IconButton
          type="button" ref={openRef} className={styles.icon} onClick={onExpand}
          title="打开历史对话" aria-label="打开历史对话"
          aria-expanded={drawer ? undefined : false} aria-haspopup={drawer ? "dialog" : undefined}
        >
          <PanelLeft aria-hidden />
        </IconButton>
      )}
      <div className={styles.heading} ref={headingRef} tabIndex={-1} title={title}>{title}</div>
      {onExitTemporary ? (
        <IconButton type="button" className={styles.icon} onClick={onExitTemporary}
          title="退出临时聊天" aria-label="退出临时聊天">
          <LogOut aria-hidden />
        </IconButton>
      ) : compact && (
        <IconButton type="button" className={styles.icon} onClick={onNew}
          title={newTitle ?? "新对话"} aria-label="新对话" disabled={newDisabled}>
          <SquarePen aria-hidden />
        </IconButton>
      )}
    </>
  );
}

export type DesktopSearch = {
  active: boolean;
  reveal(): void;
  cancel(): void;
};

export function SidebarSearch({
  field, query, onChange, projects, desktop,
}: {
  field: RefObject<HTMLInputElement | null>;
  query: string;
  onChange(value: string): void;
  projects?: boolean;
  desktop?: DesktopSearch;
}) {
  const label = projects ? "搜索项目和会话" : "搜索会话";
  const platform = desktop && typeof document !== "undefined"
    ? document.documentElement.dataset.bestDesktop : undefined;
  const shortcut = platform === "darwin" ? "Meta+K" : platform === "win32" ? "Control+K" : undefined;
  const reveal = useEffectEvent(() => desktop?.reveal());
  const active = desktop?.active;

  useEffect(() => {
    if (!active) return;
    let frame = 0;
    function focusSearch(event: KeyboardEvent) {
      if (!isConversationSearchKey(platform, event)) return;
      const input = field.current;
      if (!input || input.closest("[inert]") ||
          document.querySelector(':modal, [aria-modal="true"], [role="menu"], [role="dialog"]:not([hidden])')) return;
      event.preventDefault();
      reveal();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (input !== field.current || !input.getClientRects().length) return;
        input.focus({ preventScroll: true });
        input.select();
      });
    }
    window.addEventListener("keydown", focusSearch);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", focusSearch);
    };
  }, [active, field, platform]);

  return (
    <InputGroup className={styles.search}>
      <Search aria-hidden />
      <InputGroupInput
        ref={field}
        type="search"
        aria-keyshortcuts={shortcut}
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        maxLength={200}
        value={query}
        onFocus={desktop?.reveal}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (!query && !desktop) return;
          event.preventDefault();
          event.stopPropagation();
          if (query) onChange("");
          else desktop?.cancel();
        }}
      />
      {query ? (
        <IconButton type="button" aria-label="清空搜索" onClick={() => {
          onChange("");
          field.current?.focus({ preventScroll: true });
        }}>
          <X aria-hidden />
        </IconButton>
      ) : shortcut && (
        <kbd aria-hidden>{platform === "darwin" ? "⌘ K" : "Ctrl K"}</kbd>
      )}
    </InputGroup>
  );
}

import {
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Menu } from "@base-ui/react/menu";
import type { Conversation } from "@best/contracts";
import {
  Ellipsis,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { ChatViewProps } from "../_lib/chat-view";
import {
  DeleteConversationDialog,
  RenameConversation,
} from "./conversation-forms";
import { isConversationSearchKey } from "./conversation-search";
import { groupConversations } from "./history-groups";
import styles from "./chat.module.css";

type Action = {
  row: Conversation;
  kind: "pin" | "rename" | "delete";
  error?: string;
  draft?: string;
};

export function History({
  conversations,
  conversationId,
  search,
  onSearchChange,
  loadingConversations,
  hasMoreConversations,
  loadingMoreConversations,
  onMoreConversations,
  conversationsError,
  onReloadConversations,
  onSelect,
  onUpdateConversation,
  onDeleteConversation,
  messages,
  sending,
  desktopSearch,
  local,
  projects,
}: ChatViewProps & {
  local?: boolean;
  projects?: (query: string) => React.ReactNode;
  desktopSearch?: {
    active: boolean;
    reveal: () => void;
    cancel: () => void;
  };
}) {
  const groups = useMemo(
    () => groupConversations(conversations),
    [conversations],
  );
  const [menu] = useState(() => Menu.createHandle<Conversation>());
  const menuScope = useId();
  const [action, setAction] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const history = useRef<HTMLElement>(null);
  // Project and local task searches must never go to the cloud search API.
  const [localQuery, setLocalQuery] = useState("");
  const query = local ? localQuery : search;
  const portal = useRef<HTMLDivElement>(null);
  const searching = !!query.trim();
  const generating =
    action?.row.id === conversationId &&
    (sending || messages.at(-1)?.status === "generating");

  function openRowMenu(event: React.SyntheticEvent, id: string) {
    event.preventDefault();
    event.stopPropagation();
    // Imperative opens bypass the trigger's disabled state.
    if (!pending && !busy.current) menu.open(menuScope + id);
  }

  function changeSearch(value: string) {
    if (!busy.current) setAction(null);
    if (value.trim() !== query.trim()) history.current?.scrollTo(0, 0);
    if (local) setLocalQuery(value);
    else onSearchChange(value);
  }

  function restoreFocus(id: string) {
    requestAnimationFrame(() => {
      // Do not interrupt typing if focus moved while a request was in flight.
      if (document.activeElement !== document.body) return;
      const trigger = history.current?.querySelector<HTMLButtonElement>(
        `[data-manage="${id}"]`,
      );
      (trigger ?? input.current)?.focus();
    });
  }

  function finish(id: string) {
    setAction(null);
    restoreFocus(id);
  }

  async function run(next: Action, submit: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setAction({ ...next, error: undefined });
    try {
      await submit();
      finish(next.row.id);
    } catch (error) {
      setAction({
        ...next,
        error: error instanceof Error ? error.message : "操作失败，请重试。",
      });
      if (next.kind === "pin") restoreFocus(next.row.id);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const platform =
    desktopSearch && typeof document !== "undefined"
      ? document.documentElement.dataset.bestDesktop
      : undefined;
  const active = desktopSearch?.active;
  const reveal = useEffectEvent(() => desktopSearch?.reveal());
  useEffect(() => {
    if (!active) return;
    let frame = 0;
    function focusSearch(event: KeyboardEvent) {
      if (!isConversationSearchKey(platform, event)) return;
      const field = input.current;
      if (
        !field ||
        field.closest("[inert]") ||
        document.querySelector(
          ':modal, [aria-modal="true"], [role="menu"], [role="dialog"]',
        )
      )
        return;
      event.preventDefault();
      // The search box lives in the sidebar, which may still be collapsed.
      reveal();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (field !== input.current || !field.getClientRects().length) return;
        field.focus({ preventScroll: true });
        field.select();
      });
    }
    window.addEventListener("keydown", focusSearch);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", focusSearch);
    };
  }, [active, platform]);

  // Keep the input, list and management focus recovery on one search state.
  const searchField = (
    <div className={styles.search}>
      <Search aria-hidden />
      <input
        ref={input}
        type="search"
        onFocus={desktopSearch?.reveal}
        aria-keyshortcuts={
          platform === "darwin"
            ? "Meta+K"
            : platform === "win32"
              ? "Control+K"
              : undefined
        }
        aria-label={local ? "搜索本机会话" : "搜索会话"}
        placeholder={
          local ? "搜索本机会话" : projects ? "搜索云端会话" : "搜索会话"
        }
        autoComplete="off"
        maxLength={200}
        value={query}
        onChange={(event) => changeSearch(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            (query || desktopSearch) &&
            !event.nativeEvent.isComposing &&
            (!desktopSearch || event.keyCode !== 229)
          ) {
            event.preventDefault();
            if (query) changeSearch("");
            else desktopSearch?.cancel();
          }
        }}
      />
      {desktopSearch && !query && (
        <kbd aria-hidden>{platform === "darwin" ? "⌘ K" : "Ctrl K"}</kbd>
      )}
      {query && (
        <button
          className={styles.icon}
          aria-label="清空搜索"
          onClick={() => {
            changeSearch("");
            input.current?.focus();
          }}
        >
          <X aria-hidden />
        </button>
      )}
    </div>
  );
  return (
    <>
      {searchField}
      <nav
        ref={history}
        className={styles.history}
        aria-label="历史对话"
        aria-busy={loadingConversations || loadingMoreConversations}
      >
        {projects && (local || !searching) && projects(local ? localQuery : "")}
        <div hidden={local && searching}>
          {projects && <h2 className={styles.cloudHeading}>Best Cloud</h2>}
          {groups.map(([label, entries]) => (
            <section className={styles.group} key={label}>
              <h2>{label}</h2>
              {entries.map((row) => {
                const current = action?.row.id === row.id ? action : null;
                const title = row.title || "新对话";
                return current?.kind === "rename" ? (
                  <RenameConversation
                    key={row.id}
                    title={current.draft ?? current.row.title}
                    onChange={(draft) =>
                      setAction({ ...current, draft, error: undefined })
                    }
                    pending={pending}
                    error={current.error}
                    onCancel={() => finish(row.id)}
                    onSave={(title) =>
                      run(current, () =>
                        onUpdateConversation(row.id, { title }),
                      )
                    }
                  />
                ) : (
                  <div key={row.id}>
                    <div
                      className={styles.row}
                      onContextMenu={(event) => openRowMenu(event, row.id)}
                      onKeyDown={(event) => {
                        if (
                          !event.defaultPrevented &&
                          !event.nativeEvent.isComposing &&
                          !event.repeat &&
                          (event.key === "ContextMenu" ||
                            (event.shiftKey && event.key === "F10"))
                        )
                          openRowMenu(event, row.id);
                      }}
                    >
                      <button
                        className={styles.entry}
                        title={title}
                        aria-keyshortcuts="Shift+F10 ContextMenu"
                        aria-current={
                          !local && conversationId === row.id
                            ? "page"
                            : undefined
                        }
                        onClick={() => onSelect(row.id)}
                      >
                        <span>
                          {title}
                          {searching && row.match && <small className={styles.match}>{row.match.snippet}</small>}
                        </span>
                      </button>
                      <Menu.Trigger
                        id={menuScope + row.id}
                        className={styles.manage}
                        data-manage={row.id}
                        handle={menu}
                        payload={row}
                        disabled={pending}
                        aria-label={`管理对话：${title}`}
                        title="更多操作"
                      >
                        {pending && current?.kind === "pin" ? (
                          <LoaderCircle className={styles.spin} aria-hidden />
                        ) : (
                          <Ellipsis aria-hidden />
                        )}
                      </Menu.Trigger>
                    </div>
                    {current?.kind === "pin" && current.error && (
                      <p role="alert" className={styles.historyError}>
                        {current.error}
                      </p>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
          {loadingConversations ? (
            <p role="status" className={styles.historyStatus}>
              {searching ? "正在搜索…" : "正在加载对话…"}
            </p>
          ) : conversationsError ? (
            <div role="alert" className={styles.historyError}>
              {conversationsError}
              <button
                onClick={onReloadConversations}
                disabled={loadingMoreConversations}
              >
                {loadingMoreConversations ? "正在重试…" : "重试"}
              </button>
            </div>
          ) : !groups.length ? (
            <p role="status" className={styles.historyStatus}>
              {searching ? "未找到匹配的对话" : "暂无历史对话"}
            </p>
          ) : (
            hasMoreConversations && (
              <button
                className={styles.more}
                onClick={onMoreConversations}
                disabled={loadingMoreConversations}
              >
                {loadingMoreConversations ? "正在加载…" : "加载更多对话"}
              </button>
            )
          )}
        </div>
      </nav>
      {/* Keep the floating menu inside the modal drawer and its theme. */}
      <div ref={portal} />
      <Menu.Root handle={menu}>
        {({ payload: row }) =>
          row && (
            <Menu.Portal container={portal}>
              <Menu.Positioner
                className={styles.positioner}
                align="end"
                sideOffset={4}
                collisionPadding={8}
              >
                <Menu.Popup className={styles.menu} aria-label="对话操作">
                  <Menu.Item
                    onClick={() =>
                      run({ row, kind: "pin" }, () =>
                        onUpdateConversation(row.id, { pinned: !row.pinnedAt }),
                      )
                    }
                  >
                    {row.pinnedAt ? (
                      <PinOff aria-hidden />
                    ) : (
                      <Pin aria-hidden />
                    )}
                    {row.pinnedAt ? "取消置顶" : "置顶"}
                  </Menu.Item>
                  <Menu.Item onClick={() => setAction({ row, kind: "rename" })}>
                    <Pencil aria-hidden />
                    重命名
                  </Menu.Item>
                  <Menu.Item
                    className={styles.danger}
                    onClick={() => setAction({ row, kind: "delete" })}
                  >
                    <Trash2 aria-hidden />
                    删除
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          )
        }
      </Menu.Root>
      {action?.kind === "delete" && (
        <DeleteConversationDialog
          title={action.row.title}
          pending={pending}
          error={action.error}
          generating={generating}
          onCancel={() => finish(action.row.id)}
          onDelete={() =>
            run(action, () => onDeleteConversation(action.row.id))
          }
        />
      )}
    </>
  );
}

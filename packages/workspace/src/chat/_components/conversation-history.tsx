import {
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "@best/ui/button";
import { Menu } from "@best/ui/menu";
import { SidebarHeading, SidebarRow } from "../../_components/sidebar-list";
import { FeedbackState } from "../../_components/feedback";
import type { Conversation } from "@best/contracts";
import {
  ChevronRight,
  Ellipsis,
  Folder,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import type { AgentChatSlots, ProjectConversationRow } from "../../session";
import type { ChatViewProps } from "../_lib/chat-view";
import {
  DeleteConversationDialog,
  RenameConversation,
} from "./conversation-forms";
import { SidebarSearch, type DesktopSearch } from "./conversation-sidebar";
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
  conversationProjects,
}: ChatViewProps & Pick<AgentChatSlots, "projects" | "conversationProjects"> & {
  local?: boolean;
  desktopSearch?: DesktopSearch;
}) {
  const byProject = !!projects;
  const groups = useMemo(
    () => (byProject ? [] : groupConversations(conversations)),
    [conversations, byProject],
  );
  const [menu] = useState(() => Menu.createHandle<Conversation>());
  const menuScope = useId();
  const [action, setAction] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const history = useRef<HTMLElement>(null);
  // Project queries stay on this device unless the user explicitly searches messages.
  const [localQuery, setLocalQuery] = useState("");
  const query = projects ? localQuery : search;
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
    if (projects) {
      setLocalQuery(value);
      if (search) onSearchChange("");
    } else onSearchChange(value);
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

  const renderRow: ProjectConversationRow = (row, leading, trailing) => {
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
        <SidebarRow
          label={title}
          title={row.match ? title + "\n" + row.match.snippet : title}
          current={!local && conversationId === row.id}
          snippet={searching ? row.match?.snippet : undefined}
          leading={leading ?? (row.pinnedAt && <Pin aria-label="已置顶" />)}
          trailing={trailing}
          onClick={() => onSelect(row.id)}
          onMenuKey={(event) => openRowMenu(event, row.id)}
          containerProps={{ onContextMenu: event => openRowMenu(event, row.id) }}
          actions={
            <Menu.Trigger
              id={menuScope + row.id}
              render={<IconButton aria-label={`管理对话：${title}`} />}
              data-manage={row.id}
              handle={menu}
              payload={row}
              disabled={pending}
              title="更多操作"
            >
              {pending && current?.kind === "pin" ? (
                <LoaderCircle className={styles.spin} aria-hidden />
              ) : (
                <Ellipsis aria-hidden />
              )}
            </Menu.Trigger>
          }
        />
        {current?.kind === "pin" && current.error && (
          <FeedbackState compact tone="error" className={styles.historyStatus} title={current.error} />
        )}
      </div>
    );
  };

  return (
    <>
      <SidebarSearch
        field={input}
        query={query}
        onChange={changeSearch}
        projects={byProject}
        desktop={desktopSearch}
      />
      {projects && searching && !search && (
        <Button
          type="button"
          variant="ghost"
          className={styles.more}
          onClick={() => onSearchChange(query)}
          title="将当前关键词发送到云端，搜索全部历史消息"
        >
          搜索云端消息正文
        </Button>
      )}
      <nav
        ref={history}
        className={styles.history}
        aria-label="历史对话"
        aria-busy={loadingConversations || loadingMoreConversations}
      >
        {projects ? (
          projects(query, conversations, renderRow, local ? undefined : conversationId ?? undefined)
        ) : (
          groups.map(([label, entries]) => (
            <section className={styles.historyGroup} key={label}>
              <SidebarHeading label={label} />
              {entries.map((row) => renderRow(row))}
            </section>
          ))
        )}
        <div>
          {loadingConversations && (!projects || search) ? (
            <FeedbackState compact tone="loading" className={styles.historyStatus}
              title={searching ? "正在搜索…" : "正在加载对话…"} />
          ) : conversationsError ? (
            <FeedbackState compact tone="error" className={styles.historyStatus} title={conversationsError} actions={
              <Button type="button" variant="outline" size="xs" onClick={onReloadConversations}
                loading={loadingMoreConversations}>
                {loadingMoreConversations ? "正在重试…" : "重试"}
              </Button>
            } />
          ) : !projects && !groups.length ? (
            <FeedbackState compact tone="empty" className={styles.historyStatus}
              title={searching ? "未找到匹配的对话" : "暂无历史对话"} />
          ) : (
            hasMoreConversations && (
              <Button
                type="button"
                variant="ghost"
                className={styles.more}
                onClick={onMoreConversations}
                disabled={loadingMoreConversations}
              >
                {loadingMoreConversations ? "正在加载…" : "加载更多对话"}
              </Button>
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
                  {conversationProjects && conversationProjects.choices.length > 0 && (
                    <Menu.SubmenuRoot>
                      <Menu.SubmenuTrigger>
                        <Folder aria-hidden />
                        移至项目
                        <ChevronRight aria-hidden />
                      </Menu.SubmenuTrigger>
                      <Menu.Portal container={portal}>
                        <Menu.Positioner className={styles.positioner} sideOffset={4}>
                          <Menu.Popup className={styles.menu} aria-label="移至项目">
                            {conversationProjects.choices.map((project) => (
                              <Menu.Item
                                key={project.id}
                                disabled={conversationProjects.owners.get(row.id) === project.id}
                                onClick={() => conversationProjects.move(row.id, project.id)}
                              >
                                <bdi>{project.alias || project.name}</bdi>
                              </Menu.Item>
                            ))}
                            {conversationProjects.owners.has(row.id) && (
                              <Menu.Item onClick={() => conversationProjects.move(row.id)}>
                                未分配项目
                              </Menu.Item>
                            )}
                          </Menu.Popup>
                        </Menu.Positioner>
                      </Menu.Portal>
                    </Menu.SubmenuRoot>
                  )}
                  <Menu.Item
                    tone="danger"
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

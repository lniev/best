/// <reference types="vite/client" />
import { HistoryViewport } from "./history-viewport";
import {
  historyRows,
  sessionKey,
  unassigned,
  unassignedConversations,
  type Browse,
  type HistoryRow,
} from "./history-rows";
import type { SidebarSource } from "./sidebar-source";
import {
  memo,
  useDeferredValue,
  useSyncExternalStore,
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { canStart, agentLabel } from "./engine-options";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Menu } from "@base-ui/react/menu";
import {
  Archive,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleAlert,
  Clock3,
  Copy,
  Ellipsis,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  LockKeyhole,
  Plus,
  Pin,
  Settings2,
  SquarePen,
  SquareTerminal,
  Star,
  StarOff,
  Trash2,
  X,
} from "lucide-react";
import type { Conversation } from "@best/contracts";
import type { ProjectConversationRow } from "@best/workspace/session";
import type { DesktopAgentId, LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import { ArchiveList } from "./archive-list";
import { hasConversationBranches } from "./conversation-actions";
import { AgentIcon } from "./management/agent-icon";
import {
  createProjectListing,
  type ProjectSession,
  type Thread,
} from "./project-groups";
import { statusLabels } from "./transcript";

import styles from "./project-history.module.css";

export type { ProjectSession } from "./project-groups";

type Props = {
  source: SidebarSource;
  dispatch: (invoke: (actions: ProjectActions) => void) => void;
  query: string;
  active: boolean;
  disabled: boolean;
  projectId?: string;
  conversationId?: string;
  sessions: readonly ProjectSession[];
  activeSession?: string;
  cloud: readonly Conversation[];
  owners: ReadonlyMap<string, string>;
  currentCloud?: string;
  cloudBusy: boolean;
};
export type ProjectActions = {
  onAdd(): void;
  onNew(projectId: string, agentId: DesktopAgentId): void;
  onManage(): void;
  onTerminal(projectId: string): void;
  onCloseTerminal(id: string): void;
  onConversation(
    op: "archiveConversation" | "restoreConversation" | "removeConversation",
    conversationId: string,
  ): void;
  onSession(id: string): void;
  onFavorite(project: LocalProject): void;
  select(projectId: string, conversationId?: string, settings?: boolean, term?: string): void;
};

const date = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
});
const stamp = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
function elapsed(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + "分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + "小时前";
  if (minutes < 10080) return Math.floor(minutes / 1440) + "天前";
  return date.format(time);
}

function Status({ status }: { status?: Thread["status"] }) {
  return (
    <span
      className={styles.status}
      data-status={status}
      aria-label={status ? statusLabels[status] : undefined}
    >
      {status === "completed" ? (
        <CheckCircle2 />
      ) : status === "failed" ||
        status === "interrupted" ||
        status === "waiting" ? (
        <CircleAlert />
      ) : status === "queued" || status === "scheduled" ? (
        <Clock3 />
      ) : (
        <i />
      )}
    </span>
  );
}

const terminalLabels = {
  idle: "待启动",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  exited: "已退出",
};

const MAX_INDENT = 2;
function branchLabel(title: string, kind: "branch" | "side", empty: boolean) {
  const prefix = kind === "side" ? "协作" : "分支";
  return empty ? prefix + " · " + title : title;
}

function BranchMarker({ kind }: { kind: Thread["branchKind"] }) {
  if (!kind) return null;
  const side = kind === "side";
  return (
    <span
      className={styles.branch}
      data-kind={kind}
      title={side ? "协作（侧聊）分支" : "分支"}
      aria-label={side ? "协作分支" : "分支"}
    >
      {side ? <GitFork /> : <GitBranch />}
    </span>
  );
}

const Clock = createContext(0);
function VisibleTimes({ children }: { children: React.ReactNode }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  return <Clock.Provider value={now}>{children}</Clock.Provider>;
}
function Elapsed({ time }: { time: number }) {
  return (
    <time dateTime={new Date(time).toISOString()}>
      {elapsed(time, useContext(Clock))}
    </time>
  );
}

// Only mounted cloud rows need the shared menu, inline editor and selection.
// Streaming updates must not invalidate the memoized project tree.
export const CloudRowContext = createContext<ProjectConversationRow | null>(null);
function CloudRow({ row }: { row: Conversation }) {
  const render = useContext(CloudRowContext);
  return render?.(
    row,
    <>
      <span className={styles.status}>{row.pinnedAt && <Pin aria-label="已置顶" />}</span>
      <span className={styles.agent} aria-label="Best Cloud">
        <AgentIcon agent="cloud" size={13} />
      </span>
    </>,
    <Elapsed time={Date.parse(row.updatedAt)} />,
  );
}

type Target = {
  key: string;
  mode: "pointer" | "keyboard" | "more";
  anchor: HTMLElement;
};
function rowTitle(item: Thread | ProjectSession) {
  if (!("first" in item)) return item.title;
  return item.branchKind
    ? branchLabel(item.first.prompt, item.branchKind, !item.first.events.length)
    : item.first.prompt;
}
function agentIndex(snapshot: LocalSnapshot) {
  const agents = new Map(snapshot.agents.map((a) => [a.id, a]));
  const choices = new Map<string, LocalTask["agentId"]>();
  for (const b of snapshot.branches ?? []) choices.set(b.id, b.agentId);
  for (const t of snapshot.tasks)
    if (t.agentId) choices.set(t.conversationId, t.agentId);
  for (const c of snapshot.agentChoices ?? [])
    choices.set(c.conversationId, c.agentId);
  return (item: Thread | ProjectSession) => {
    const id =
      "first" in item
        ? item.first.agentId === "best-local"
          ? "best-local"
          : (choices.get(item.first.conversationId) ?? item.latest.agentId)
        : item.agentId;
    return { id, agent: id && id !== "cloud" ? agents.get(id) : undefined };
  };
}
const SessionRow = memo(function SessionRow({
  actions,
  showMenu,
  rowKey,
  owner,
  conversation,
  term,
  status,
  time,
  kind,
  title,
  agentId,
  name,
  sessionId,
  terminal,
  phase = "idle",
  selected,
  disabled,
  moreOpen,
  copyFailed,
}: {
  actions: ProjectActions;
  showMenu: (target: Target) => void;
  rowKey: string;
  owner: string;
  conversation?: string;
  term?: string;
  status?: Thread["status"];
  time?: number;
  kind?: Thread["branchKind"];
  title: string;
  agentId?: DesktopAgentId;
  name: string;
  sessionId?: string;
  terminal: boolean;
  phase?: ProjectSession["phase"];
  selected: boolean;
  disabled: boolean;
  moreOpen: boolean;
  copyFailed: boolean;
}) {
  const label =
    status && time !== undefined
      ? [name, statusLabels[status], stamp.format(time)].join(" · ")
      : terminal
        ? terminalLabels[phase]
        : name + " · 草稿";
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        data-history-key={rowKey}
        className={styles.thread}
        data-session={sessionId}
        aria-haspopup="menu"
        aria-keyshortcuts="Shift+F10 ContextMenu"
        aria-current={selected ? "page" : undefined}
        title={label + "\n" + title}
        onKeyDown={(event) => {
          if (
            event.key === "ContextMenu" ||
            (event.shiftKey && event.key === "F10")
          ) {
            event.preventDefault();
            event.stopPropagation();
            showMenu({
              key: rowKey,
              mode: "keyboard",
              anchor: event.currentTarget,
            });
          }
        }}
        onClick={() =>
          conversation
            ? actions.select(owner, conversation, false, term)
            : sessionId && actions.onSession(sessionId)
        }
      >
        {status ? (
          <Status status={status} />
        ) : (
          <span
            className={styles.status}
            data-status={terminal ? phase : "draft"}
          >
            <i />
          </span>
        )}
        {kind && <BranchMarker kind={kind} />}
        <span className={styles.agent} aria-label={terminal ? "终端" : name}>
          {terminal ? (
            <SquareTerminal />
          ) : agentId ? (
            <AgentIcon agent={agentId} size={13} />
          ) : (
            <SquarePen />
          )}
        </span>
        <bdi>{title}</bdi>
        {time !== undefined ? (
          <Elapsed time={time} />
        ) : (
          <small>{terminal ? terminalLabels[phase] : "草稿"}</small>
        )}
      </button>
      {conversation && (
        <button
          type="button"
          className={styles.more}
          disabled={disabled}
          title="会话操作"
          aria-label={"管理会话 " + title}
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={(e) =>
            showMenu({
              key: rowKey,
              mode: "more",
              anchor: e.currentTarget,
            })
          }
        >
          <Ellipsis />
        </button>
      )}
      {copyFailed && (
        <small className={styles.error} role="status">
          复制失败，请检查剪贴板权限
        </small>
      )}
    </>
  );
});

function SessionMenu({
  target,
  item,
  actions,
  disabled,
  snapshot,
  lookup,
  popup,
  setFailure,
}: {
  target: Target;
  item: Thread | ProjectSession;
  actions: ProjectActions;
  disabled: boolean;
  snapshot: LocalSnapshot;
  lookup: ReturnType<typeof agentIndex>;
  popup: RefObject<HTMLDivElement | null>;
  setFailure: (key?: string) => void;
}) {
  const open = target.mode;
  const title = rowTitle(item);
  const thread = "first" in item ? item : undefined;
  const session = "kind" in item ? item : undefined;
  const terminal = session?.kind === "terminal";
  const owner = "first" in item ? item.first.projectId : item.projectId;
  const { id: agentId, agent } = lookup(item);
  const name = agentLabel(agentId, agent?.name);
  const phase = session?.phase ?? "idle";
  async function copyTitle() {
    try {
      await navigator.clipboard.writeText(title);
      setFailure();
    } catch {
      setFailure(target.key);
    }
  }

  const pending =
    thread?.status === "running" ||
    thread?.status === "waiting" ||
    thread?.status === "queued" ||
    thread?.status === "scheduled";
  const conversation = thread?.first.conversationId;
  const branches =
    !!conversation && hasConversationBranches(snapshot, conversation);

  return (
    <ContextMenu.Portal container={popup}>
      <ContextMenu.Positioner
        anchor={open === "pointer" ? undefined : target.anchor}
        side={open === "more" ? "right" : undefined}
        align={open === "more" ? "start" : undefined}
        sideOffset={open === "more" ? 5 : undefined}
        collisionPadding={8}
        className={styles.float}
      >
        <ContextMenu.Popup
          finalFocus={() => (open === "pointer" ? true : target.anchor)}
          className={styles.menu}
          aria-label={terminal ? "终端操作" : "会话操作"}
        >
          {terminal ? (
            <>
              <ContextMenu.Item
                disabled={disabled}
                onClick={() => actions.onTerminal(owner)}
              >
                <SquareTerminal />
                新建终端
              </ContextMenu.Item>
              <ContextMenu.Item
                disabled={
                  disabled || phase === "starting" || phase === "stopping"
                }
                onClick={() => actions.onCloseTerminal(session.id)}
              >
                <X />
                关闭终端
              </ContextMenu.Item>
            </>
          ) : (
            <>
              {agentId !== "best-local" && (
                <ContextMenu.Item
                  disabled={disabled || (agentId !== "cloud" && (!agent || !canStart(agent)))}
                  onClick={() => agentId && actions.onNew(owner, agentId)}
                >
                  <Plus />用 {name} 新建对话
                </ContextMenu.Item>
              )}
              <ContextMenu.Item onClick={copyTitle}>
                <Copy />
                复制标题
              </ContextMenu.Item>
              {thread && (
                <>
                  <ContextMenu.Item
                    disabled={disabled}
                    onClick={() =>
                      actions.select(owner, thread.first.conversationId, true)
                    }
                  >
                    <Settings2 />
                    项目设置
                  </ContextMenu.Item>
                  <ContextMenu.Separator />
                  <ContextMenu.Item
                    disabled={disabled || pending}
                    onClick={() =>
                      conversation &&
                      actions.onConversation(
                        "archiveConversation",
                        conversation,
                      )
                    }
                  >
                    <Archive />
                    {branches ? "归档会话及分支" : "归档会话"}
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    disabled={disabled || pending}
                    data-danger=""
                    onClick={() =>
                      conversation &&
                      actions.onConversation("removeConversation", conversation)
                    }
                  >
                    <Trash2 />
                    {branches ? "删除会话及分支" : "删除会话"}
                  </ContextMenu.Item>
                </>
              )}
            </>
          )}
        </ContextMenu.Popup>
      </ContextMenu.Positioner>
    </ContextMenu.Portal>
  );
}

export const ProjectHistory = memo(function ProjectHistory(props: Props) {
  const query = useDeferredValue(props.query);
  return <ConnectedList {...props} query={query} />;
});
const ConnectedList = memo(function ConnectedList(props: Props) {
  const { dispatch, source, query } = props;
  const reader = useMemo(() => source.select(query), [source, query]);
  const view = useSyncExternalStore(reader.subscribe, reader.get);
  const actions = useMemo<ProjectActions>(
    () => ({
      onAdd: (...args) => dispatch((a) => a.onAdd(...args)),
      onNew: (...args) => dispatch((a) => a.onNew(...args)),
      onManage: (...args) => dispatch((a) => a.onManage(...args)),
      onTerminal: (...args) => dispatch((a) => a.onTerminal(...args)),
      onCloseTerminal: (...args) => dispatch((a) => a.onCloseTerminal(...args)),
      onConversation: (...args) => dispatch((a) => a.onConversation(...args)),
      onSession: (...args) => dispatch((a) => a.onSession(...args)),
      onFavorite: (...args) => dispatch((a) => a.onFavorite(...args)),
      select: (...args) => dispatch((a) => a.select(...args)),
    }),
    [dispatch],
  );
  return view ? <ProjectList {...props} {...view} callbacks={actions} /> : null;
});
// Adapted from Orca 1.4.214 sidebar/worktree-list/rows/ProjectHeaderActions
// (MIT, desktop/third-party/orca-LICENSE.txt).
// Keep action triggers separate from the fold target so keyboard activation never toggles both.
function ProjectList(
  props: Props & {
    snapshot: LocalSnapshot;
    hits?: ReadonlySet<string>;
    callbacks: ProjectActions;
  },
) {
  const {
    snapshot,
    query,
    active,
    disabled,
    projectId,
    conversationId,
    sessions,
    activeSession,
    cloud,
    owners,
    currentCloud,
    cloudBusy,
    callbacks,
    hits,
  } = props;
  const { onAdd, onNew, onManage, onTerminal, onFavorite, select } =
    callbacks;
  const listing = useMemo(() => createProjectListing(snapshot), [snapshot]);
  const groups = useMemo(
    () => listing(query, sessions, hits, cloud, owners),
    [listing, query, sessions, hits, cloud, owners],
  );
  const others = useMemo(
    () => unassignedConversations(cloud, owners, query),
    [cloud, owners, query],
  );
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [menu] = useState(() => Menu.createHandle<string>());
  const [create] = useState(() => Menu.createHandle<string>());
  const scope = useId();
  const popup = useRef<HTMLDivElement>(null);
  const [browsing, setBrowsing] = useState<Browse>();

  const search = !!query.trim();
  const selectedCloud = !activeSession ? currentCloud : undefined;
  const selectedId = sessions.find((s) => s.id === activeSession)?.projectId ??
    (selectedCloud ? owners.get(selectedCloud) ?? unassigned : projectId);
  const current = snapshot.projects.find((p) => p.id === selectedId);
  const groupId = current?.parentProjectId || selectedId;
  const groupIds = groups.map((g) => g.root.id);
  if (others.length) groupIds.push(unassigned);
  const allClosed = groupIds.length > 0 && groupIds.every((id) => closed.has(id));
  const parents = useMemo(
    () =>
      new Map(snapshot.branches?.map((b) => [b.id, b.parentConversationId])),
    [snapshot.branches],
  );
  // Open only ancestors of a newly selected chat. Manually folded
  // groups stay folded on unrelated status and title updates.
  const selection =
    active && selectedId
      ? [groupId, selectedId, conversationId, selectedCloud, activeSession].join("/")
      : "";
  const [previous, rememberSelection] = useState(selection);
  if (previous !== selection) {
    rememberSelection(selection);
    if (browsing && (selectedCloud || activeSession)) setBrowsing(undefined);
    if (active && groupId && selectedId && closed.size) {
      const next = new Set(closed);
      next.delete(groupId);
      next.delete("tree:" + selectedId);
      const visited = new Set<string>();
      for (
        let cursor = conversationId;
        cursor && !visited.has(cursor);
        cursor = parents.get(cursor)
      ) {
        visited.add(cursor);
        next.delete("chat:" + cursor);
      }
      if (next.size !== closed.size) setClosed(next);
    }
  }

  function toggle(id: string) {
    setClosed((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function open(p: LocalProject, settings = false) {
    const latest = groups
      .flatMap((g) => g.workspaces)
      .find((w) => w.project.id === p.id)?.threads[0];
    select(
      p.id,
      p.id === projectId ? conversationId : latest?.first.conversationId,
      settings,
    );
  }

  function actions(p: LocalProject) {
    const label = p.alias || p.name;
    return (
      <div className={styles.actions}>
        <Menu.Trigger
          id={scope + p.id}
          handle={menu}
          payload={p.id}
          disabled={disabled}
          aria-label={"管理项目 " + label}
          title="项目操作"
        >
          <Ellipsis />
        </Menu.Trigger>
        <Menu.Trigger
          handle={create}
          payload={p.id}
          disabled={disabled}
          aria-label={"在 " + label + " 新建对话"}
          title="新建终端或 Agent 会话"
        >
          <Plus />
        </Menu.Trigger>
      </div>
    );
  }
  function context(p: LocalProject) {
    return (event: React.MouseEvent) => {
      if (disabled) return;
      event.preventDefault();
      menu.open(scope + p.id);
    };
  }

  const rows = useMemo(
    () => historyRows(groups, conversationId, browsing, closed, search, others),
    [groups, conversationId, browsing, closed, search, others],
  );
  const [target, setTarget] = useState<Target | null>(null);
  const [failed, setFailure] = useState<string>();
  const pointer = useRef<Target | null>(null);
  // One trigger for the viewport avoids adding document listeners for
  // every row entering the overscan range. Project headers have their own menu.
  function prepareMenu(event: {
    target: EventTarget;
    preventBaseUIHandler: () => void;
  }) {
    const button =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>("button[data-history-key]")
        : null;
    const key = button?.dataset.historyKey;
    if (!key || !button || button.disabled) {
      pointer.current = null;
      event.preventBaseUIHandler();
      return;
    }
    pointer.current = { key, mode: "pointer", anchor: button };
  }
  const pointed =
    target && !disabled
      ? rows.find((row) => row.key === target.key)
      : undefined;
  const item =
    pointed?.kind === "session"
      ? pointed.session
      : pointed?.kind === "thread"
        ? pointed.entry.thread
        : undefined;
  // A search, fold or removal can invalidate an open menu.
  if (target && !item) setTarget(null);
  const lookup = useMemo(() => agentIndex(snapshot), [snapshot]);
  const reveal = !active
    ? undefined
    : activeSession
      ? "session:" + activeSession
      : selectedCloud
        ? "cloud:" + selectedCloud
      : conversationId
        ? "chat:" + conversationId
        : selectedId
          ? (groups.find((g) => g.root.id === groupId)?.nested
              ? "tree:"
              : "project:") + selectedId
          : undefined;
  function sessionRow(item: Thread | ProjectSession) {
    const rowKey = sessionKey(item);
    const { id: agentId, agent } = lookup(item);
    const thread = "first" in item ? item : undefined;
    const session = "kind" in item ? item : undefined;
    const terminal = session?.kind === "terminal";
    const owner = "first" in item ? item.first.projectId : item.projectId;
    const name = agentLabel(agentId, agent?.name);
    const selected = thread
      ? !activeSession &&
        owner === projectId &&
        thread.first.conversationId === conversationId
      : activeSession === session?.id;
    return (
      <SessionRow
        actions={callbacks}
        showMenu={setTarget}
        rowKey={rowKey}
        owner={owner}
        conversation={thread?.first.conversationId}
        term={thread && hits?.has(thread.first.conversationId) ? query.trim() : undefined}
        status={thread?.status}
        time={thread?.latest.createdAt}
        kind={thread?.branchKind}
        title={rowTitle(item)}
        agentId={agentId}
        name={name}
        sessionId={session?.id}
        terminal={terminal}
        phase={session?.phase}
        selected={selected}
        disabled={disabled || (agentId === "cloud" && cloudBusy)}
        moreOpen={target?.key === rowKey && target.mode === "more"}
        copyFailed={failed === rowKey}
      />
    );
  }
  function renderRow(row: HistoryRow) {
    if (row.kind === "unassigned") {
      return (
        <div className={styles.row} data-current={!row.expanded && selectedId === unassigned}>
          <button
            className={styles.group}
            aria-expanded={row.expanded}
            disabled={search}
            onClick={() => toggle(unassigned)}
          >
            <Folder className={styles.mark} />
            <ChevronDown className={styles.chevron} />
            未分配项目
          </button>
        </div>
      );
    }
    if (row.kind === "group") {
      const {
        group: { root, nested },
        hasChildren,
        expanded,
        status,
      } = row;
      const label = root.alias || root.name;
      const Icon = root.isLinkedWorktree
        ? GitBranch
        : root.kind === "worktree"
          ? FolderGit2
          : Folder;
      const here = groupId === root.id;
      return (
        <section key={root.id} aria-label={label}>
          <div
            className={styles.row}
            data-current={
              here &&
              (!expanded || (!nested && !conversationId && !selectedCloud && !activeSession))
            }
            onContextMenu={context(root)}
          >
            <button
              type="button"
              className={styles.group}
              disabled={disabled}
              aria-expanded={hasChildren && !search ? expanded : undefined}
              aria-current={
                selectedId === root.id &&
                !conversationId &&
                !selectedCloud &&
                !activeSession &&
                !nested
                  ? "page"
                  : undefined
              }
              title={
                root.name +
                " · " +
                (root.authorized ? "本机" : "只读") +
                " · " +
                stamp.format(root.lastOpenedAt)
              }
              onClick={() =>
                hasChildren && !search ? toggle(root.id) : open(root)
              }
            >
              <Icon className={styles.mark} />
              <ChevronDown className={styles.chevron} />
              <bdi>{label}</bdi>
              {root.favorite && <Star className={styles.star} />}
              {!root.authorized && (!nested || !expanded) && (
                <LockKeyhole aria-label="只读" />
              )}
              {status && <Status status={status} />}
            </button>
            {actions(root)}
          </div>
        </section>
      );
    }
    if (row.kind === "workspace") {
      const {
        workspace: { project: p },
        main,
        key,
        expanded,
        count,
      } = row;
      const title = main ? "主工作树" : p.alias || p.name;
      const selected = selectedId === p.id;
      return (
        <div
          key={p.id}
          className={styles.tree}
          style={{ marginBlock: 0 }}
          data-selected={selected}
        >
          <div className={styles.row} onContextMenu={context(p)}>
            <button
              type="button"
              className={styles.checkout}
              title={p.name}
              aria-current={
                selected && !conversationId && !selectedCloud && !activeSession
                  ? "page"
                  : undefined
              }
              disabled={disabled}
              onClick={() => open(p)}
            >
              <GitBranch />
              <bdi>{title}</bdi>
              {!p.authorized && <LockKeyhole aria-label="只读" />}
              {!main && p.favorite && <Star className={styles.star} />}
            </button>
            {!main && actions(p)}
          </div>
          {count > 0 && (
            <div className={styles.children}>
              {count > 1 && !search && (
                <button
                  type="button"
                  className={styles.count}
                  aria-label={title + "的会话"}
                  aria-expanded={expanded}
                  onClick={() => toggle(key)}
                >
                  {count} 个会话
                  <ChevronDown />
                </button>
              )}
            </div>
          )}
        </div>
      );
    }
    const go = (root: string | null) =>
      setBrowsing({ projectId: row.project, selected: conversationId, root });
    const body = () => {
      if (row.kind === "cloud") return <CloudRow row={row.conversation} />;
      if (row.kind === "session") return sessionRow(row.session);
      if (row.kind === "trail") {
        const { branch } = row;
        const root = branch.root;
        if (!root) return null;
        return (
          <div key="scope-bar" className={styles.scopeBar} title={branch.trail}>
            {branch.root && (
              <button
                type="button"
                className={styles.scopeButton}
                aria-label="上一级分支"
                onClick={() => go(branch.up)}
              >
                <ChevronLeft size={14} aria-hidden />
              </button>
            )}
            <bdi className={styles.scopeLevel} title={branch.trail}>
              第{root.depth + 1}层
            </bdi>
            <button
              type="button"
              className={styles.scopeButton}
              aria-label="回到项目"
              onClick={() => go(null)}
            >
              回到项目
            </button>
          </div>
        );
      }
      const { thread, enter, collapsed, children, path } = row.entry;
      const foldKey = `chat:${thread.first.conversationId}`;
      const depth = Math.min(row.entry.depth, MAX_INDENT);
      const Chevron = collapsed ? ChevronRight : ChevronDown;
      return (
        <div
          key={thread.first.conversationId}
          className={depth > 0 ? styles.nested : undefined}
          data-depth={depth > 0 ? depth : undefined}
        >
          {depth > 0 && <span aria-hidden className={styles.guide} />}
          {search && thread.depth > 0 && typeof path === "string" && path ? (
            <div className={styles.hitPath} title={path}>
              {path}
            </div>
          ) : null}
          <div className={styles.threadRow}>
            {enter ? (
              <span className={styles.foldSpace} aria-hidden />
            ) : !search && thread.hasChildren ? (
              <button
                type="button"
                className={styles.fold}
                aria-label={collapsed ? "展开子会话" : "收起子会话"}
                aria-expanded={!collapsed}
                onClick={() => toggle(foldKey)}
              >
                <Chevron size={14} aria-hidden />
              </button>
            ) : (
              <span className={styles.foldSpace} aria-hidden />
            )}
            {sessionRow(thread)}
            {enter ? (
              <button
                type="button"
                className={styles.dive}
                title={`进入子分支 · ${children} 个`}
                aria-label={`进入子分支 · ${children} 个`}
                onClick={() => go(thread.first.conversationId)}
              >
                <span>{children}</span>
                <ChevronRight size={14} aria-hidden />
              </button>
            ) : null}
          </div>
        </div>
      );
    };
    return row.tree ? (
      <div className={styles.tree} style={{ marginBlock: 0 }}>
        <div className={styles.children} style={{ marginTop: 0 }}>
          {body()}
        </div>
      </div>
    ) : (
      <div className={styles.flat}>{body()}</div>
    );
  }
  // Orca's TabBarNewTabMenuContent groups terminal and Agent launch actions
  // and keeps the management entry available even when no agent is enabled.
  function createMenu(projectId: string) {
    const agents = [
      { id: "cloud" as const, name: "Best Cloud" },
      ...snapshot.agents.filter(canStart),
    ];
    return (
      <Menu.Portal container={popup}>
        <Menu.Positioner
          side="right"
          align="start"
          sideOffset={5}
          collisionPadding={8}
          className={styles.float}
        >
          <Menu.Popup className={styles.menu} aria-label="新建会话">
            <Menu.Item
              disabled={disabled}
              onClick={() => onTerminal(projectId)}
            >
              <SquareTerminal />
              新建终端
            </Menu.Item>
            <Menu.Separator />
            <Menu.Group>
              <Menu.GroupLabel className={styles.sectionLabel}>
                Agent 会话
              </Menu.GroupLabel>
              {agents.map((agent) => (
                <Menu.Item
                  disabled={disabled || (agent.id === "cloud" && cloudBusy)}
                  key={agent.id}
                  onClick={() => onNew(projectId, agent.id)}
                >
                  <AgentIcon agent={agent.id} size={15} />
                  <bdi>{agent.name}</bdi>
                </Menu.Item>
              ))}
            </Menu.Group>
            <Menu.Separator />
            <Menu.Item disabled={disabled} onClick={onManage}>
              <Bot />
              Agent 管理
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    );
  }

  return (
    <div className={styles.history}>
      <div className={styles.heading}>
        <span>项目</span>
        {!!snapshot.archivedConversations?.length && (
          <ArchiveList
            snapshot={snapshot}
            disabled={disabled}
            onConversation={callbacks.onConversation}
            popup={popup}
          />
        )}
        {!search && !!groupIds.length && (
          <button
            type="button"
            onClick={() =>
              setClosed(
                allClosed ? new Set() : new Set(groupIds),
              )
            }
            aria-label={allClosed ? "展开全部项目" : "折叠全部项目"}
            title={allClosed ? "展开全部项目" : "折叠全部项目"}
          >
            {allClosed ? <ChevronsUpDown /> : <ChevronsDownUp />}
          </button>
        )}
        <button
          type="button"
          title="添加文件夹"
          aria-label="添加项目"
          disabled={disabled}
          onClick={onAdd}
        >
          <FolderPlus />
        </button>
      </div>
      {!groupIds.length && (
        <p className={styles.empty}>
          {search ? "未找到匹配的项目或会话" : "尚未添加项目"}
        </p>
      )}
      <ContextMenu.Root
        disabled={disabled}
        open={!!item}
        onOpenChange={(open) => {
          setTarget(open ? pointer.current : null);
          pointer.current = null;
        }}
      >
        <ContextMenu.Trigger
          onContextMenu={prepareMenu}
          onTouchStart={prepareMenu}
        >
          <VisibleTimes>
            <HistoryViewport
              rows={rows}
              render={renderRow}
              reveal={reveal}
              search={search}
              pinned={target?.key}
            />
          </VisibleTimes>
        </ContextMenu.Trigger>
        {target && item && (
          <SessionMenu
            item={item}
            target={target}
            disabled={disabled}
            actions={callbacks}
            lookup={lookup}
            setFailure={setFailure}
            popup={popup}
            snapshot={snapshot}
          />
        )}
      </ContextMenu.Root>
      <div ref={popup} />
      <Menu.Root handle={create}>
        {({ payload: id }) =>
          id && snapshot.projects.some((p) => p.id === id)
            ? createMenu(id)
            : null
        }
      </Menu.Root>
      <Menu.Root handle={menu}>
        {({ payload: id }) => {
          const p = snapshot.projects.find((item) => item.id === id);
          if (!p) return null;
          return (
            <Menu.Portal container={popup}>
              <Menu.Positioner
                side="right"
                align="start"
                sideOffset={5}
                collisionPadding={8}
                className={styles.float}
              >
                <Menu.Popup className={styles.menu} aria-label="项目操作">
                  <Menu.Item disabled={disabled} onClick={() => open(p, true)}>
                    <Settings2 />
                    项目设置
                  </Menu.Item>
                  <Menu.Item disabled={disabled} onClick={() => open(p)}>
                    <FolderOpen />
                    打开项目
                  </Menu.Item>
                  <Menu.SubmenuRoot>
                    <Menu.SubmenuTrigger disabled={disabled}>
                      <Plus />
                      新建对话
                      <ChevronRight className={styles.arrow} />
                    </Menu.SubmenuTrigger>
                    {createMenu(p.id)}
                  </Menu.SubmenuRoot>
                  <Menu.Separator />
                  <Menu.Item disabled={disabled} onClick={() => onFavorite(p)}>
                    {p.favorite ? <StarOff /> : <Star />}
                    {p.favorite ? "取消收藏" : "收藏项目"}
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          );
        }}
      </Menu.Root>
    </div>
  );
}

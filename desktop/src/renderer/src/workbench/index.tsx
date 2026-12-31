import {
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  PanelRight,
  MessageCircleQuestion,
  ShieldQuestion,
  ArrowRight,
  SquareTerminal,
  ListChecks,
  Ellipsis,
  FolderTree,
  GitCompareArrows,
  Settings2,
  Info,
  BookOpenText,
  Plus,
  Monitor,
  ListTree,
} from "lucide-react";
import { Menu } from "@best/ui/menu";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { useExtensionSlots } from "@best/workspace/session";
import { GuideContext, resolveGuideSource } from "./guide-context";
import { useLearning } from "./code-guide/use-learning";
import { useStableAction } from "../agent/use-turn-actions";
import { ToolPane, type ToolPatch } from "./tool-pane";
import type { ReviewProps } from "./browser-review";
import { ChatLinks } from "./chat-links";
import { display } from "../review/review";
import { LiveApproval } from "../agent/task-approval";
import { approvalLocation } from "./approval-location";
import { selectedAgentId } from "../agent/selection";
import { SideChat } from "./side-chat";
import {
  toolTitle as toolTitleForPanel,
  saveGroups,
  restoreGroups,
  emptyGroup,
  cloudScope,
  addTool,
  createGuideTab,
  selectTool,
  previewTab,
  removeTools,
  pruneGroups,
  reorderTools,
  browserWindowEvent,
  dockMenuIntent,
  sideTab,
  type BrowserTab,
  type BrowserWindowEvent,
  type DockMenuRequest,
  type ToolTab,
  type ToolGroup,
  type ToolKind,
} from "./tool-groups";
import { latestForkPoint } from "../agent/branch-state";
import { ComputerButton } from "../computer-use/surfaces";

import type {
  BranchCommand,
  LocalContext,
  GitCommand,
  LocalAgentBridge,
  LocalProject,
  LocalSnapshot,
  LocalTask,
} from "@best/desktop-sdk";
import type {
  CodeGuidePosition,
  CodeGuideRequest,
  CodeGuideSummary,
} from "@best/contracts";
import type { ReviewTarget } from "../review";
import { TerminalPanel } from "../terminal";
import {
  sessionList,
  type SessionActions,
  type SessionList,
} from "./project-sessions";
import { useEditors } from "../editor";
import { ProjectTools } from "./tools";
import {
  keyOf,
  openTab,
  tabExists,
  type ChatTab,
  type Tab,
  type Cloud,
} from "./tabs";
import { TabStrip } from "./tab-strip";
import styles from "./workbench.module.css";

type Props = {
  sessionActions: Ref<SessionActions>;
  onSessions(list: SessionList): void;
  current: ChatTab;
  quote(
    projectId: string,
    item: Extract<LocalContext, { kind: "selection" }>,
  ): Promise<boolean>;
  cloud: Cloud;
  cloudProjects: ReadonlyMap<string, string>;
  cloudProject?: string;
  onCloudCreated(conversationId: string, projectId: string): void;
  reveal: number;
  active: boolean;
  changeBranch(command: BranchCommand): Promise<void>;
  git(command: GitCommand, opened: readonly Tab[]): Promise<string>;
  stopTask(taskId: string): void;
  pending: boolean;
  snapshot: LocalSnapshot;
  bridge: LocalAgentBridge;
  project?: LocalProject;
  models?: readonly { id: string; name: string }[];
  agentName?: string;
  children: ReactNode;
  activate(tab: ChatTab): Promise<boolean>;
  heading: ReactNode;
  settings?: () => void;
  openBrowserSettings?: () => void;
  openComputerSettings?: () => void;
  send: React.ComponentProps<typeof SideChat>["send"];
  onQuote(text: string): void;
  pick(): Promise<LocalProject | undefined>;
  authorize(projectId: string): Promise<boolean>;
  undo(taskId: string, changeId: string): void;
  terminalLive(value: boolean): void;
  onFork(task: LocalTask): void;
  onAddSource?(): void;
  onGuideInput(
    projectId: string,
    conversationId: string | undefined,
    text: string,
    request: boolean,
  ): Promise<boolean>;
} & ReviewProps;

export function Workbench({
  sessionActions,
  onSessions,
  bridge,
  snapshot,
  project,
  models,
  agentName,
  children,
  active,
  current,
  quote,
  cloud,
  cloudProjects,
  cloudProject,
  onCloudCreated,
  changeBranch,
  git,
  stopTask,
  pending,
  reveal,
  heading,
  settings,
  openBrowserSettings,
  openComputerSettings,
  send,
  onQuote,
  activate,
  pick,
  undo,
  authorize,
  terminalLive,
  onFork,
  onAddSource,
  onGuideInput,
  onReview,
  reviewImages,
}: Props) {
  const requestLogin = useExtensionSlots()?.requestLogin;
  // Choosing a checkout for a local tool must not replace the cloud conversation.
  const [linkedProject, linkProject] = useState(cloudProject);
  const cloudScopeKey = current.kind === "cloud"
    ? [current.conversationId ?? current.draftId, cloudProject].join("/")
    : undefined;
  const [toolOwner, setToolOwner] = useState(cloudScopeKey);
  if (toolOwner !== cloudScopeKey) {
    setToolOwner(cloudScopeKey);
    linkProject(cloudProject);
  }
  const [chooser, chooseProject] = useState<
    "home" | "terminal" | "side" | "changes" | "files" | "bottom"
  >();
  const focused =
    current.kind === "local"
      ? project
      : snapshot.projects.find((p) => !p.projectless && p.id === linkedProject);
  const scope = focused?.id ?? cloudScope;
  const [groups, setGroups] = useState(() => restoreGroups(snapshot));
  const [chats, setChats] = useState<Tab[]>([current]);
  const [last, setLast] = useState({ current, reveal });
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [maximized, maximize] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [warning, warn] = useState("");
  const [commitMessages, setMessages] = useState<Record<string, string>>({});
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [dragging, setDragging] = useState<string>();
  const [incoming, setIncoming] = useState<BrowserWindowEvent>();
  const [dockMenu, setDockMenu] = useState<DockMenuRequest>();
  const detaching = useRef(new Set<string>());
  const [height, setHeight] = useState(snapshot.layout?.height ?? 224);
  const [sessions, setSessions] = useState<string[]>([]);
  const [running, setRunning] = useState<string[]>([]);
  const [terminalId, showTerminal] = useState<string>();
  const [summaryReview, setSummaryReview] = useState<{
    id: string;
    conversationId: string;
  }>();
  const terminalNumber = useRef(0);
  const launching = useRef(false);
  const guideSeen = useRef<Set<string>>(new Set());
  const recentPages = useRef<Record<string, string[]>>({});
  const lastUrls = useRef<
    Record<string, { url?: string; privateMode?: boolean }>
  >({});
  const urlScopes = useRef<Record<string, string>>({});
  const toggle = useRef<HTMLButtonElement>(null);
  const [confirmation, confirmClose] = useState<{
    scope: string;
    ids: string[];
  }>();
  const [retiring, setRetiring] = useState(false);
  const guideHop = useRef<symbol | undefined>(undefined);
  const [pendingGuideHop, setPendingGuideHop] = useState<{
    token: symbol;
    userId: number;
    from: string;
    request: CodeGuideRequest;
    jump: Partial<CodeGuidePosition>;
  }>();
  const blocked = !active || pending || retiring;
  if (chooser && (!active || current.kind !== "cloud"))
    chooseProject(undefined);
  const group = groups[scope] ?? emptyGroup;
  const right = group.open && group.tabs.length > 0;
  // Also reset when the last tab disappears through an Agent or window event.
  if (!right && maximized) maximize(false);
  const narrow = frameWidth > 0 && frameWidth < 680;
  const full = right && (maximized || narrow);
  const ratio = group.ratio / 1000;
  const size = full
    ? frameWidth
    : Math.max(310, Math.min(frameWidth - 342, Math.round(frameWidth * ratio)));
  const selected = group.tabs.find((t) => t.id === group.active);
  const paired = group.tabs.find((t) => t.id === group.split);
  const splitDrag = dragging && group.tabs.length > 1 &&
    group.tabs.some((tab) => tab.id === dragging && tab.kind !== "browser");
  const dual = right && !!paired && size >= 580;
  const documentTab =
    selected?.kind === "preview"
      ? selected
      : paired?.kind === "preview" && dual
        ? paired
        : undefined;
  const terminal = !!focused?.authorized && terminalId === focused.id;
  const activeKey = keyOf(current);
  const allTools = useMemo(
    () => Object.values(groups).flatMap((g) => g.tabs),
    [groups],
  );
  const terminals = useMemo(
    () => allTools.filter((t) => t.kind === "terminal"),
    [allTools],
  );
  const live =
    running.length > 0 ||
    terminals.some((t) => !!t.terminalId || t.phase === "starting");
  const activeTerminal =
    right && selected?.kind === "terminal" ? keyOf(selected) : undefined;
  const allowed = useMemo(
    () =>
      new Set(snapshot.projects.filter((p) => p.authorized).map((p) => p.id)),
    [snapshot.projects],
  );
  const archivedIds = useMemo(
    () =>
      new Set(
        (snapshot.archivedConversations ?? []).map((item) => item.conversationId),
      ),
    [snapshot.archivedConversations],
  );
  const canOpenGuide =
    current.kind === "local" &&
    current.projectId === scope &&
    !!focused &&
    focused.id === scope &&
    focused.id === current.projectId &&
    focused.authorized &&
    !(
      (current.conversationId &&
        selectedAgentId(snapshot, current.conversationId) === "best-local") ||
      snapshot.agents.every((a) => a.id === "best-local")
    ) &&
    !(current.conversationId && archivedIds.has(current.conversationId));
  function refreshProject(id: string) {
    setVersions((old) => ({ ...old, [id]: (old[id] ?? 0) + 1 }));
  }
  const editors = useEditors(bridge, refreshProject);
  const learning = useLearning(
    bridge,
    scope,
    Boolean(active && canOpenGuide),
    snapshot,
  );
  const dueCount = learning.overview?.due ?? 0;
  const dueBadge =
    Number.isFinite(dueCount) && dueCount > 0
      ? dueCount > 9
        ? "9+"
        : String(Math.floor(dueCount))
      : undefined;
  const computerUse = !!bridge.computerUse || !!requestLogin;
  const guideHint = dueBadge ? `${dueCount} 个知识点待复习` : "";
  const computerTab = right && selected?.kind === "computer";
  const infoOpen = right && selected?.kind === "info";
  const infoAction = !blocked || infoOpen;
  // The summary view only acts on the focused, authorized project conversation.
  const localSummary =
    current.kind === "local" &&
    !!focused &&
    focused.id === scope &&
    focused.id === current.projectId &&
    focused.authorized &&
    !(current.conversationId && archivedIds.has(current.conversationId));
  const infoLocal = infoOpen && localSummary;
  const [summaryBranch, setSummaryBranch] = useState<{ projectId: string; name?: string }>();
  const branchOwner =
    current.kind === "local" &&
    (infoLocal || (dual && paired?.kind === "info")) &&
    focused?.kind === "worktree" &&
    focused.id === current.projectId
      ? focused.id
      : undefined;
  const branchName =
    summaryBranch?.projectId === branchOwner ? summaryBranch?.name : undefined;
  const sessionItems = [
    <Menu.Item
      key="info"
      disabled={blocked}
      onClick={() => (infoOpen ? closeSide() : void launch("info"))}
    >
      <Info />
      摘要
    </Menu.Item>,
    <Menu.Item
      key="progress"
      disabled={blocked}
      onClick={() => void launch("progress")}
    >
      <ListChecks />
      执行进度
    </Menu.Item>,
    sideForkPoint() && (
      <Menu.Item
        key="side"
        disabled={blocked}
        onClick={() => void launch("side")}
      >
        侧边协作
      </Menu.Item>
    ),
  ].filter(Boolean);
  const toolItems = [
    <Menu.Item key="home" disabled={blocked} onClick={showHome}>
      <Plus />
      新建工具标签页
    </Menu.Item>,
    focused && (
      <Menu.Item
        key="files"
        disabled={blocked}
        onClick={() => void launch("files")}
      >
        <FolderTree />
        文件树
      </Menu.Item>
    ),
    focused && (
      <Menu.Item
        key="changes"
        disabled={blocked}
        onClick={() => void launch("changes")}
      >
        <GitCompareArrows />
        变更
      </Menu.Item>
    ),
    canOpenGuide && (
      <Menu.Item
        key="guide"
        disabled={blocked}
        onClick={() => void launch("guide")}
        title={dueBadge ? `代码导读 · ${guideHint}` : "代码导读"}
        aria-label={dueBadge ? `代码导读 · ${guideHint}` : "代码导读"}
      >
        <BookOpenText />
        代码导读
        {dueBadge && (
          <span className={styles.menuBadge} aria-hidden="true">
            {dueBadge}
          </span>
        )}
      </Menu.Item>
    ),
    computerUse && (
      <Menu.Item
        key="computer"
        disabled={blocked && !computerTab}
        onClick={() => (computerTab ? closeSide() : void launch("computer"))}
      >
        <Monitor />
        {computerTab ? "收起电脑面板" : "电脑操作"}
      </Menu.Item>
    ),
  ].filter(Boolean);
  const projectItems = [
    current.kind === "cloud" && (
      <Menu.Item
        key="tool-project"
        disabled={blocked}
        onClick={() => chooseProject("home")}
      >
        <FolderTree />
        {linkedProject ? "切换工具项目" : "选择工具项目"}
      </Menu.Item>
    ),
    current.kind === "cloud" && focused && (
      <Menu.Item
        key="cloud-tools"
        disabled={blocked}
        onClick={() => linkProject(undefined)}
      >
        返回云端工具区
      </Menu.Item>
    ),
    focused && settings && (
      <Menu.Item
        key="project"
        disabled={blocked || !settings}
        onClick={settings}
      >
        <Settings2 />
        项目设置
      </Menu.Item>
    ),
  ].filter(Boolean);

  function update(id: string, fn: (current: ToolGroup) => ToolGroup) {
    setGroups((stored) => {
      const before = stored[id] ?? emptyGroup;
      const next = fn(before);
      return before === next ? stored : { ...stored, [id]: next };
    });
  }
  function changeTab(key: string, id: string, patch: ToolPatch) {
    update(key, (old) => {
      const tab = old.tabs.find((t) => t.id === id);
      if (
        !tab ||
        Object.entries(patch).every(([k, v]) => Reflect.get(tab, k) === v)
      )
        return old;
      return {
        ...old,
        tabs: old.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)),
      };
    });
  }
  function closeSide() {
    update(scope, (g) => ({ ...g, open: false }));
    // In full-width mode the chat caption is hidden until the next render.
    if (full) requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }));
    else toggle.current?.focus({ preventScroll: true });
  }
  function revealTool(key: string, tab: ToolTab, replace?: string) {
    update(key, (g) => addTool(g, tab, replace));
    warn("");
  }
  function showHome() {
    revealTool(scope, {
      kind: "home",
      id: crypto.randomUUID(),
      projectId: focused?.id,
    });
  }
  function openSide() {
    if (!group.tabs.length) showHome();
    else update(scope, (g) => ({ ...g, open: true }));
  }
  function openGuide(
    task: LocalTask,
    guide: CodeGuideSummary,
    jump?: Partial<CodeGuidePosition>,
  ) {
    if (blocked) return;
    if (
      task.projectId !== scope &&
      jump &&
      (jump.view === "learn" || jump.view === "source")
    ) {
      const ref = {
        projectId: task.projectId,
        conversationId: task.conversationId,
        taskId: task.id,
        guideId: guide.id,
      } satisfies CodeGuideRequest;
      const target = resolveGuideSource(snapshot, ref);
      if (
        !focused?.authorized ||
        !target ||
        target.summary.id !== guide.id ||
        typeof jump.step !== "number" ||
        !Number.isInteger(jump.step) ||
        jump.step < 0 ||
        jump.step >= target.summary.steps
      )
        return;
      const token = Symbol();
      guideHop.current = token;
      const { userId } = snapshot;
      const from = scope;
      // 切换成功后用目标会话的最新快照校验来源，只保存定位信息。
      void activate({
        kind: "local",
        projectId: task.projectId,
        conversationId: task.conversationId,
        agentId: selectedAgentId(snapshot, task.conversationId),
      }).then(
        (ok) => {
          if (guideHop.current !== token) return;
          if (ok) setPendingGuideHop({ token, userId, from, request: ref, jump });
          else warn("无法打开来源项目或会话");
        },
        () => {
          if (guideHop.current === token) warn("无法打开来源项目或会话");
        },
      );
      return;
    }
    if (!focused?.authorized || focused.id !== task.projectId) return;
    if (focused.id !== scope) return;
    const found = snapshot.tasks.find(
      (t) => t.id === task.id && t.projectId === scope,
    );
    if (
      !found ||
      found.conversationId !== task.conversationId ||
      found.projectId !== task.projectId ||
      found.status !== "completed" ||
      !found.guideSummaries?.some((item) => item.id === guide.id)
    )
      return;
    if (archivedIds.has(found.conversationId)) return;
    const tab = createGuideTab(
      found.projectId,
      found.conversationId,
      found.id,
      guide,
      jump,
    );
    // A jump is an explicit request for this guide's exact step from another
    // surface (the knowledge map). Open it as its own bound tab and keep the
    // unbound entry untouched, so the map itself is not lost.
    const replace = jump
      ? undefined
      : group.tabs.find(
          (item) =>
            item.kind === "guide" &&
            !item.taskId &&
            !item.guideId &&
            item.projectId === found.projectId &&
            (item.conversationId === undefined ||
              item.conversationId === found.conversationId) &&
            item.id !== tab.id,
        );
    revealTool(scope, tab, replace?.id);
  }
  const openGuideStable = useStableAction(openGuide);
  useLayoutEffect(
    () => () => {
      guideHop.current = undefined;
    },
    [active, snapshot.userId, bridge],
  );
  useEffect(() => {
    const hop = pendingGuideHop;
    if (
      !hop ||
      blocked ||
      guideHop.current !== hop.token
    )
      return;
    guideHop.current = undefined;
    const found = resolveGuideSource(snapshot, hop.request);
    if (
      !found ||
      hop.userId !== snapshot.userId ||
      !allowed.has(hop.from) ||
      !focused?.authorized ||
      focused.id !== hop.request.projectId ||
      scope !== hop.request.projectId ||
      current.kind !== "local" ||
      current.projectId !== hop.request.projectId ||
      current.conversationId !== hop.request.conversationId
    )
      return;
    if (
      typeof hop.jump.step !== "number" ||
      !Number.isInteger(hop.jump.step) ||
      hop.jump.step < 0 ||
      hop.jump.step >= found.summary.steps
    )
      return;
    openGuideStable(found.task, found.summary, hop.jump);
  }, [
    pendingGuideHop,
    blocked,
    snapshot,
    allowed,
    focused,
    current,
    scope,
    guideHop,
    openGuideStable,
  ]);
  useEffect(() => {
    const owner =
      focused && focused.id === scope && focused.authorized ? focused : undefined;
    const seen = guideSeen.current;
    if (!owner) {
      seen.clear();
      return;
    }
    const tasks = snapshot.tasks.filter((task) => task.projectId === owner.id);
    const ids = new Set(tasks.map((task) => task.id));
    for (const id of [...seen]) if (!ids.has(id)) seen.delete(id);
    const finished: LocalTask[] = [];
    for (const task of tasks) {
      if (task.guide !== true) {
        seen.delete(task.id);
        continue;
      }
      if (["running", "queued", "waiting"].includes(task.status)) {
        seen.add(task.id);
      } else if (["failed", "cancelled", "interrupted"].includes(task.status)) {
        seen.delete(task.id);
      } else if (
        task.status === "completed" &&
        task.guideSummaries?.length &&
        seen.has(task.id)
      ) {
        if (!archivedIds.has(task.conversationId)) finished.push(task);
      } else {
        seen.delete(task.id);
      }
    }
    if (blocked) return;
    for (const task of finished) {
      const main =
        current.kind === "local" &&
        current.projectId === task.projectId &&
        !!current.conversationId &&
        current.conversationId === task.conversationId;
      const side = group.tabs.some(
        (t) =>
          t.kind === "side" &&
          t.projectId === task.projectId &&
          t.conversationId === task.conversationId,
      );
      const already = group.tabs.some(
        (t) =>
          t.kind === "guide" &&
          t.projectId === task.projectId &&
          t.taskId === task.id,
      );
      if ((!main && !side) || already) continue;
      seen.delete(task.id);
      for (const guide of task.guideSummaries ?? []) openGuideStable(task, guide);
    }
  }, [
    snapshot.tasks,
    blocked,
    group,
    current,
    focused,
    scope,
    archivedIds,
    openGuideStable,
  ]);
  // The middle chat never enters the tool strip. Keep unsent local drafts accessible from Projects.
  if (
    keyOf(last.current) !== activeKey ||
    last.reveal !== reveal ||
    (current.kind === "local" &&
      last.current.kind === "local" &&
      (current.agentId !== last.current.agentId ||
        current.modelId !== last.current.modelId ||
        current.projectDraft !== last.current.projectDraft))
  ) {
    const before = last.current;
    const promotion =
      current.kind === "local" &&
      before.kind === "local" &&
      !before.conversationId &&
      current.conversationId &&
      current.draftId === before.draftId;
    setLast({ current, reveal });
    const keep = chats.filter(
      (t) =>
        t.kind === "local" &&
        t.projectDraft &&
        !t.conversationId &&
        tabExists(t, snapshot),
    );
    setChats(openTab(keep, current, promotion ? keyOf(before) : undefined));
    if (last.reveal !== reveal || keyOf(before) !== activeKey) {
      if (maximized) maximize(false);
      if (narrow && right && last.reveal !== reveal && !promotion)
        update(scope, (g) => ({ ...g, open: false }));
      warn("");
    }
  }
  const safeGroups = pruneGroups(groups, snapshot);
  if (safeGroups !== groups) setGroups(safeGroups);
  if (sessions.some((id) => !allowed.has(id)))
    setSessions(sessions.filter((id) => allowed.has(id)));
  if (running.some((id) => !allowed.has(id)))
    setRunning(running.filter((id) => allowed.has(id)));
  if (terminalId && !allowed.has(terminalId)) showTerminal(undefined);
  if (Object.keys(commitMessages).some((id) => !allowed.has(id)))
    setMessages(
      Object.fromEntries(
        Object.entries(commitMessages).filter(([id]) => allowed.has(id)),
      ),
    );
  if (confirmation && (!active || confirmation.scope !== scope))
    confirmClose(undefined);
  useLayoutEffect(() => {
    editors.prune(allowed);
  }, [editors, allowed]);
  // Only unsent drafts and terminal tabs appear here. A text frame
  // changes snapshot.tasks, but cannot change the session list.
  const lastSessions = useRef<SessionList | undefined>(undefined);
  useLayoutEffect(() => {
    const next = sessionList(
      [
        ...chats.filter(
          (t) =>
            t.kind === "local" &&
            t.projectDraft &&
            !t.conversationId &&
            snapshot.projects.some((p) => p.id === t.projectId),
        ),
        ...terminals,
      ],
      activeTerminal ?? activeKey,
      snapshot.agents,
    );
    const prev = lastSessions.current;
    if (
      prev &&
      prev.activeSession === next.activeSession &&
      prev.sessions.length === next.sessions.length &&
      next.sessions.every((s, i) => {
        const old = prev.sessions[i];
        return (
          old.id === s.id &&
          old.kind === s.kind &&
          old.projectId === s.projectId &&
          old.phase === s.phase &&
          old.title === s.title &&
          old.agentId === s.agentId
        );
      })
    )
      return;
    lastSessions.current = next;
    onSessions(next);
  }, [
    chats,
    terminals,
    activeTerminal,
    activeKey,
    snapshot.projects,
    snapshot.agents,
    onSessions,
  ]);
  useLayoutEffect(() => {
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setFrameWidth(entry.contentRect.width);
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);
  useEffect(() => {
    terminalLive(live);
    return () => terminalLive(false);
  }, [live, terminalLive]);
  const durable = useMemo(
    () => JSON.stringify({
      ...saveGroups(groups, scope, height),
      ...(cloudProjects.size && { cloudProjects: Object.fromEntries(cloudProjects) }),
    }),
    [groups, scope, height, cloudProjects],
  );
  const saved = useRef<string | undefined>(JSON.stringify(snapshot.layout));
  useEffect(() => {
    if (measure || durable === saved.current) return;
    saved.current = durable;
    void bridge.saveLayout(JSON.parse(durable)).catch(() => {
      if (saved.current === durable) {
        saved.current = undefined;
        warn("无法保存会话分组和工具布局，请检查本机存储。");
      }
    });
  }, [bridge, durable, measure]);

  // Mirror main-process browser requests in the same project tool strip. No
  // web contents are created until an active, authorized workbench accepts.
  useLayoutEffect(() => {
    void bridge.browser({ op:"browserScope",scope }).catch(()=>{});
  },[scope,bridge]);
  // A detached page still belongs to its original tool group. Keep listening
  // even if the last tab left the strip or another project became active.
  const canShowDockMenu =
    !blocked && !confirmation && !chooser && !dragging &&
    (current.kind === "local" ? localSummary : !focused || focused.authorized);
  const intent = dockMenu && canShowDockMenu
    ? dockMenuIntent(dockMenu, { userId: snapshot.userId, chatKey: activeKey, scope, group })
    : undefined;
  if (dockMenu && !intent) setDockMenu(undefined);
  const onWindowEvent = useStableAction((event: BrowserWindowEvent) => {
    const { op, projectId, pageId } = event;
    if (op === "settings") {
      openBrowserSettings?.();
      return;
    }
    if (op === "dragStart") {
      setIncoming(event);
      return;
    }
    setIncoming((held) => held?.pageId === pageId ? undefined : held);
    if (op === "dragEnd") return;
    const owner = snapshot.projects.find((item) => item.id === projectId);
    if (op === "dock" && projectId !== cloudScope && !owner) {
      warn("原项目已移除，无法接回网页标签。");
      return;
    }
    setGroups((old) => browserWindowEvent(old, event));
    if (op === "dock") {
      if (scope !== projectId) {
        const name = owner?.workspaceName || owner?.alias || owner?.name || "Everon Cloud";
        const guide = event.intent ? "请切换到该工作区，从网页的「更多」菜单继续。" : "";
        warn("网页标签已接回「" + name + "」的工具区。" + guide);
      } else if (event.intent && !canShowDockMenu) {
        warn("网页已接回。请在当前聊天可用后，从网页的「更多」菜单继续。");
      } else {
        warn("");
        setDockMenu(event.intent && {
          pageId, projectId, intent: event.intent, userId: snapshot.userId, chatKey: activeKey,
        });
      }
    } else {
      // Unlike close(), this never adds an entry to reopenLast().
      delete urlScopes.current[pageId];
      delete lastUrls.current[pageId];
    }
  });
  useLayoutEffect(() => bridge.onBrowser(({ tabWindow }) => {
    if (tabWindow) onWindowEvent(tabWindow);
  }), [bridge, onWindowEvent]);

  async function detachBrowser(tab: BrowserTab, fromDrag?: true) {
    if (blocked || confirmation || chooser || detaching.current.has(tab.id) ||
        !group.tabs.some((item) => item.kind === "browser" && item.id === tab.id)) return;
    detaching.current.add(tab.id);
    try {
      const state = await bridge.browser({
        op: "detachTab", pageId: tab.id,
        ...(tab.projectId && { projectId: tab.projectId }),
        ...(fromDrag && { fromDrag }),
      });
      // Only Main's detached event removes the tab. A refusal leaves it live.
      if (state.error) warn(state.error);
    } catch {
      warn("无法将网页标签移至新窗口，请稍后重试。");
    } finally {
      detaching.current.delete(tab.id);
    }
  }

  useLayoutEffect(() => bridge.onBrowser(({ agentTab }) => {
    if (!agentTab || !active || (scope!==cloudScope && !focused?.authorized) || scope !== agentTab.projectId ||
        confirmation || chooser || retiring) return;
    const { pageId, projectId, op } = agentTab;
    if (op === "open") {
      update(projectId, (currentGroup) => {
        if (currentGroup.tabs.some((t) => t.id === pageId)) return currentGroup;
        const result = addTool(currentGroup, { id: pageId, kind: "browser", projectId:projectId===cloudScope?undefined:projectId });
        const side = currentGroup.tabs.find((t) => t.id === currentGroup.active && t.kind === "side");
        return side ? { ...result, split: side.id } : result;
      });
      void bridge.browser({ op: "mountAgentTab", pageId, projectId }).catch(() => {
        update(projectId, (old) => removeTools(old, [pageId]));
      });
    } else {
      update(projectId, (old) => old.tabs.some((t) => t.id === pageId && t.kind === "browser" && !t.privateMode)
        ? op === "switch" ? selectTool(old, pageId) : removeTools(old, [pageId])
        : old);
    }
  }), [bridge, active, scope, focused?.authorized, confirmation, chooser, retiring]);

  function reopenLast() {
    if (blocked || !active) return;
    const list = recentPages.current[scope];
    if (!list?.length) return;
    recentPages.current[scope] = list.slice(1);
    revealTool(scope, {
      kind: "browser",
      id: list[0],
      restoreId: list[0],
      projectId: focused?.id,
    });
  }
  // The main process already created this page id; just adopt it in this scope.
  function adoptPage(
    pageId: string,
    projectId?: string,
    privateMode?: boolean,
  ) {
    const key = projectId ?? scope;
    const existing = (groups[key]?.tabs ?? []).find(
      (t) => t.kind === "browser" && t.id === pageId,
    );
    if (existing) {
      if (key === scope) warn("");
      return;
    }
    revealTool(key, {
      kind: "browser",
      id: pageId,
      projectId: projectId ?? focused?.id,
      ...(privateMode ? { privateMode: true } : {}),
    });
  }
  async function focusProject(projectId: string) {
    if (focused?.id === projectId) return true;
    if (current.kind === "cloud") {
      linkProject(projectId);
      return true;
    }
    const task = snapshot.tasks.findLast((t) => t.projectId === projectId);
    const previous = chats.findLast(
      (t) => t.kind === "local" && t.projectId === projectId,
    );
    return activate(
      previous?.kind === "local"
        ? previous
        : {
            kind: "local",
            projectId,
            agentId: task
              ? selectedAgentId(snapshot, task.conversationId)
              : undefined,
            conversationId: task?.conversationId,
            draftId: crypto.randomUUID(),
          },
    );
  }
  function open(target: ReviewTarget, replace?: string) {
    if (!focused || !active) return;
    revealTool(scope, previewTab(focused.id, target), replace);
  }
  // The summary view only acts on the focused, authorized project conversation.
  function showSide(id: string) {
    if (
      blocked ||
      !localSummary ||
      current.kind !== "local" ||
      !focused ||
      !current.conversationId ||
      archivedIds.has(id)
    )
      return;
    const branch = snapshot.branches?.find(
      (item) =>
        item.id === id &&
        item.projectId === focused.id &&
        item.parentConversationId === current.conversationId &&
        item.kind === "side",
    );
    if (!branch) return;
    const tab = sideTab(crypto.randomUUID(), focused.id, id, snapshot);
    if (tab) revealTool(scope, tab);
  }
  const infoSummaryActions = localSummary
    ? {
        onShowChanges: blocked
          ? undefined
          : (recorded: boolean) => {
              const conversationId =
                current.kind === "local" ? current.conversationId : undefined;
              if (recorded && conversationId)
                setSummaryReview({
                  id: crypto.randomUUID(),
                  conversationId,
                });
              else setSummaryReview(undefined);
              void launch("changes");
            },
        onNewSide:
          !blocked && sideForkPoint() ? () => void launch("side") : undefined,
        onShowSide: blocked ? undefined : showSide,
        onOpenSource: blocked
          ? undefined
          : (path: string) => open({ kind: "file", path }),
        onAddSource:
          !blocked && onAddSource
            ? () => {
                onAddSource();
                if (full) closeSide();
              }
            : undefined,
        branchName:
          (infoLocal || (dual && paired?.kind === "info")) &&
          focused?.kind === "worktree"
            ? branchName
            : undefined,
      }
    : {};
  async function guideInput(
    projectId: string,
    conversationId: string | undefined,
    text: string,
    request: boolean,
  ): Promise<boolean> {
    if (
      blocked ||
      !focused?.authorized ||
      focused.id !== projectId ||
      focused.id !== scope
    )
      return false;
    const ok = await onGuideInput(
      projectId,
      conversationId,
      text,
      request,
    ).catch(() => false);
    if (ok && full) closeSide();
    return ok;
  }
  function createShellTab(projectId: string, replace?: string) {
    const sessionId = crypto.randomUUID();
    revealTool(
      projectId,
      {
        kind: "terminal",
        id: sessionId,
        sessionId,
        projectId,
        title: "终端 " + ++terminalNumber.current,
        phase: "idle",
      },
      replace,
    );
  }
  async function createTerminal(projectId: string, replace?: string) {
    if (snapshot.projects.some(p => p.id === projectId && p.projectless)) {
      warn("请先选择项目文件夹再打开终端");
      return;
    }
    if (blocked || launching.current) return;
    const owner = snapshot.projects.find((p) => p.id === projectId);
    if (!owner) return;
    launching.current = true;
    try {
      if (!owner.authorized && !(await authorize(projectId))) return;
      if (!(await focusProject(projectId))) return;
      createShellTab(projectId, replace);
    } finally {
      launching.current = false;
    }
  }
function sideForkPoint(): LocalTask | undefined {
  if (current.kind !== "local" || !current.conversationId) return undefined;
  if (!focused?.authorized || focused.id !== current.projectId) return undefined;
  return latestForkPoint(snapshot, current.conversationId);
}

async function forkSide(task: LocalTask, replace?: string): Promise<void> {
  const preferredId = selectedAgentId(snapshot, task.conversationId);
  const isEligible = (agent: (typeof snapshot.agents)[number]): boolean =>
    agent.enabled !== false && agent.available && agent.id !== "best-local";
  const matched = snapshot.agents.find((agent) => agent.id === preferredId && isEligible(agent));
  const agent = matched ?? snapshot.agents.find(isEligible);
  if (!agent || agent.id === "best-local") {
    warn("请先启用本机 Agent");
    return;
  }
  const id = crypto.randomUUID();
  const result = await send({
    op: "forkConversation",
    kind: "side",
    id,
    projectId: task.projectId,
    parentConversationId: task.conversationId,
    throughTaskId: task.id,
    agentId: agent.id,
  });
  if (
    result?.userId === snapshot.userId && result.branches?.some((branch) => branch.id === id) &&
    focused?.authorized &&
    focused.id === task.projectId
  ) {
    revealTool(task.projectId, {
      kind: "side",
      id: crypto.randomUUID(),
      projectId: task.projectId,
      conversationId: id,
      title: "侧边协作",
    }, replace);
  } else {
    warn("侧边协作创建失败，请稍后重试");
  }
}

  function openConversation(id: string) {
    if (current.kind !== "local") return;
    void activate({
      kind: "local",
      projectId: current.projectId,
      conversationId: id,
      agentId: selectedAgentId(snapshot, id),
    }).then((ok) => {
      if (ok) closeSide();
    });
  }
  async function launch(
    kind: Exclude<ToolKind, "preview">,
    url?: string,
    replace?: string,
    privateMode?: boolean,
  ) {
    if (blocked) return;
    if (kind === "computer" && requestLogin) return requestLogin();
    if (kind === "guide") {
      if (!canOpenGuide || !focused) return;
      revealTool(
        scope,
        createGuideTab(focused.id, current.conversationId),
        replace,
      );
      return;
    }
    if (kind === "home") return showHome();
    if (
      kind === "browser" ||
      kind === "info" ||
      kind === "progress" ||
      kind === "computer"
    ) {
      const id = crypto.randomUUID();
      revealTool(
        scope,
        kind === "browser"
          ? privateMode
            ? {
                kind,
                id,
                projectId: focused?.id,
                url,
                privateMode: true,
                title: "无痕浏览",
              }
            : { kind, id, projectId: focused?.id, url }
          : { kind, id, projectId: focused?.id },
        privateMode ? undefined : replace,
      );
      return;
    }
    if (!focused && current.kind === "cloud") {
      chooseProject(kind);
      return;
    }
    if (kind === "side") {
      const fork = sideForkPoint();
      if (fork) return forkSide(fork, replace);
    }
    const owner = focused ?? (await pick());
    if (!owner) return;
    if (kind === "terminal") return createTerminal(owner.id, replace);
    if (kind === "side" && !owner.authorized && !(await authorize(owner.id)))
      return;
    revealTool(
      owner.id,
      { kind, id: crypto.randomUUID(), projectId: owner.id },
      replace,
    );
  }
  function select(tab: ToolTab) {
    if (blocked) return;
    update(scope, (g) => selectTool(g, tab.id));
    warn("");
  }
  function dirty(tab: ToolTab) {
    return (
      tab.kind === "preview" &&
      tab.target.kind === "file" &&
      editors.dirty(tab.projectId, tab.target.path)
    );
  }
  async function close(ids: string[], confirmed = false) {
    if (blocked) return;
    const items = group.tabs.filter((t) => ids.includes(t.id));
    if (
      items.some(
        (t) =>
          t.kind === "terminal" &&
          (t.phase === "starting" || t.phase === "stopping"),
      )
    ) {
      warn("请等终端启动或停止后再关闭。");
      return;
    }
    if (
      items.some(
        (t) =>
          t.kind === "preview" &&
          t.target.kind === "file" &&
          editors.saving(t.projectId, t.target.path),
      )
    ) {
      warn("请等待保存完成。");
      return;
    }
    if (
      !confirmed &&
      items.some(
        (t) =>
          dirty(t) ||
          (t.kind === "terminal" && t.terminalId) ||
          t.kind === "side",
      )
    ) {
      confirmClose({ scope, ids });
      return;
    }
    setRetiring(true);
    try {
      for (const tab of items)
        if (tab.kind === "terminal" && tab.terminalId)
          await bridge.terminal({
            op: "stop",
            projectId: tab.projectId,
            terminalId: tab.terminalId,
          });
      for (const tab of items)
        if (tab.kind === "preview" && tab.target.kind === "file")
          editors.close(tab.projectId, tab.target.path);
      update(scope, (g) => removeTools(g, ids));
      for (const tab of items) {
        const target = urlScopes.current[tab.id];
        if (
          target &&
          tab.kind === "browser" &&
          !tab.privateMode &&
          lastUrls.current[tab.id]?.url
        )
          recentPages.current[target] = [
            tab.id,
            ...(recentPages.current[target] ?? []).filter((x) => x !== tab.id),
          ].slice(0, 10);
        delete urlScopes.current[tab.id];
        delete lastUrls.current[tab.id];
      }
    } catch {
      warn("终端停止失败，请核对状态后重试。");
    } finally {
      setRetiring(false);
    }
  }
  function split(id?: string) {
    if (!id) {
      update(scope, (g) => ({ ...g, split: undefined }));
      return;
    }
    const peer =
      group.active === id ? group.tabs.find((t) => t.id !== id)?.id : id;
    if (peer) {
      if (size < 580 && !narrow) maximize(true);
      update(scope, (g) => ({ ...g, split: peer }));
    }
  }
  useImperativeHandle(sessionActions, () => ({
    createTerminal,
    openUrl(url) {
      void launch("browser", url);
    },
    openPreview(target) {
      open(target);
    },
    select(id) {
      const shell = terminals.find((t) => keyOf(t) === id);
      if (shell) {
        void focusProject(shell.projectId).then((ok) => {
          if (ok) update(shell.projectId, (g) => selectTool(g, shell.id));
        });
        return;
      }
      const draft = chats.find((t) => keyOf(t) === id);
      if (draft?.kind === "local") void activate(draft);
    },
    close(id) {
      const shell = terminals.find((t) => keyOf(t) === id);
      if (shell && shell.projectId === scope) void close([shell.id]);
      else if (shell)
        void focusProject(shell.projectId).then((ok) => {
          if (ok) confirmClose({ scope: shell.projectId, ids: [shell.id] });
        });
    },
  }));
  useEffect(() => {
    if (!active) return;
    const shortcut = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "t"
      ) {
        if (
          event.defaultPrevented ||
          event.isComposing ||
          event.repeat ||
          document.querySelector(":modal,[role=menu],[data-ev-popup=popover]")
        )
          return;
        event.preventDefault();
        reopenLast();
        return;
      }
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        document.querySelector(":modal,[role=menu],[data-ev-popup=popover]")
      )
        return;
      const key = event.key.toLowerCase();
      if (key === "t") {
        event.preventDefault();
        showHome();
      }
      if (key === "w" && right && selected) {
        event.preventDefault();
        void close([selected.id]);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  async function branch(command: BranchCommand) {
    const id = command.projectId;
    if (
      editors.saving(id) ||
      (command.op !== "createWorktree" && editors.dirty(id))
    )
      throw new Error("请先处理编辑器中的修改。");
    await changeBranch(command);
    if (command.op !== "createWorktree") {
      setMessages((old) => ({ ...old, [id]: "" }));
      for (const tab of allTools) {
        if (
          tab.kind === "preview" &&
          tab.projectId === id &&
          tab.target.kind === "file" &&
          !editors.dirty(id, tab.target.path) &&
          !editors.saving(id, tab.target.path)
        )
          editors.close(id, tab.target.path);
      }
    }
    refreshProject(id);
  }

  async function performGit(command: GitCommand) {
    const id = command.projectId;
    if (blocked || !focused?.authorized || focused.id !== id) return false;
    const all =
      command.op === "merge" ||
      command.op === "abortMerge" ||
      command.op === "recycle";
    if (
      editors.saving(id) ||
      (all && editors.dirty(id)) ||
      ((command.op === "resolve" || command.op === "stage") &&
        editors.dirty(id, command.path))
    ) {
      warn("请先保存或放弃编辑器中的修改。");
      return false;
    }
    warn("");
    try {
      const message = await git(command, [
        ...chats,
        ...allTools.filter(
          (t): t is Extract<ToolTab, { kind: "preview" }> =>
            t.kind === "preview",
        ),
      ]);
      if (
        command.op === "commit" ||
        command.op === "abortMerge" ||
        command.op === "recycle"
      )
        setMessages((old) => ({ ...old, [id]: "" }));
      if (command.op === "merge")
        revealTool(id, {
          kind: "changes",
          id: crypto.randomUUID(),
          projectId: id,
        });
      if (documentTab?.target.kind === "diff" && command.op !== "recycle") {
        // A stage moves the path between views. Keep a matching diff open,
        // including deletions and newly untracked files after an unstage.
        const path = documentTab.target.path;
        const status = await bridge
          .review({ op: "status", projectId: id })
          .catch(() => undefined);
        if (status?.op === "status" && !status.truncated) {
          const matches = status.files.filter((file) => file.path === path);
          const stage = documentTab.target.stage;
          const match =
            matches.find((file) => file.stage === stage) ?? matches[0];
          const before = documentTab.id;
          const next: ToolTab | undefined = match && {
            id: crypto.randomUUID(),
            kind: "preview",
            projectId: id,
            target: { kind: "diff", path, stage: match.stage },
          };
          if (!match || stage !== match.stage) {
            update(id, (g) => {
              if (!g.tabs.some((tab) => tab.id === before)) return g;
              return next ? addTool(g, next, before) : removeTools(g, [before]);
            });
          }
        }
      }
      warn(message);
      return true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message.replace(/^Error: /, "") : "";
      warn(
        message && !/[\p{Cc}\p{Cf}]/u.test(message) && message.length < 360
          ? message
          : "Git 操作未完成，请检查工作区。",
      );
      return false;
    } finally {
      refreshProject(id);
    }
  }

  async function chooseToolProject(owner?: LocalProject) {
    if (!chooser || blocked) return;
    let target = owner;
    if (!target) {
      const result = await send({ op: "pick" });
      if (!result || result.revision === snapshot.revision) return;
      target = result.projects.find((p) => p.id === result.activeProjectId);
    }
    if (!target) return;
    const id = target.id;
    if (!target.authorized && !(await authorize(id))) return;
    chooseProject(undefined);
    linkProject(id);
    if (chooser === "terminal") {
      createShellTab(id);
    } else if (chooser === "bottom") {
      setSessions((old) => (old.includes(id) ? old : [...old, id]));
      showTerminal(id);
      if (narrow) update(id, (g) => ({ ...g, open: false }));
    } else
      revealTool(id, { kind: chooser, id: crypto.randomUUID(), projectId: id });
  }
  async function toggleTerminal() {
    if (focused?.projectless) return;
    if (!focused && current.kind === "cloud") {
      chooseProject("bottom");
      return;
    }
    const target = focused ?? (await pick());
    if (!target || (!target.authorized && !(await authorize(target.id))))
      return;
    setSessions((old) => (old.includes(target.id) ? old : [...old, target.id]));
    showTerminal(terminal ? undefined : target.id);
    if (narrow) closeSide();
  }
  const projectTasks = snapshot.tasks.filter(
    (task) => task.projectId === focused?.id,
  );
  // Reread after a turn ends or a change is undone, never on each stream delta.
  const completed = projectTasks.filter(
    (task) =>
      !["running", "waiting", "scheduled", "queued"].includes(task.status),
  );
  const fileVersion = focused
    ? [
        versions[focused.id] ?? 0,
        completed.length,
        completed.at(-1)?.id,
        completed.reduce(
          (total, task) =>
            total + task.changes.filter((change) => change.undone).length,
          0,
        ),
      ].join("/")
    : "";
  const branchKey = branchOwner ? branchOwner + "|" + fileVersion : "";
  useEffect(() => {
    if (!active || !branchOwner) return;
    let stale = false;
    const owner = branchOwner;
    const timer = window.setTimeout(() => {
      void bridge.branches(owner).then(
        (list) => {
          if (!stale)
            setSummaryBranch({ projectId: owner, name: list.current ?? "分离 HEAD" });
        },
        () => {
          if (!stale)
            setSummaryBranch((old) => (old?.projectId === owner ? undefined : old));
        },
      );
    }, 120);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [branchOwner, branchKey, bridge, active]);
  const reviewContext = focused && {
    project: focused,
    summaryReview:
      current.kind === "local" &&
      current.conversationId === summaryReview?.conversationId &&
      focused.id === current.projectId
        ? summaryReview
        : undefined,
    quote:
      !blocked && focused.authorized && current.kind === "local"
        ? async (item: Extract<LocalContext, { kind: "selection" }>) => {
            if (await quote(focused.id, item)) {
              if (full) closeSide();
            } else warn("未能加入选区。请检查同项目会话、授权和附件数量。");
          }
        : undefined,
    busy:
      pending ||
      projectTasks.some(
        (t) => t.status === "running" || t.status === "waiting",
      ),
    active,
    tasks: projectTasks,
    fileVersion,
    review: bridge.review,
    git: performGit,
    message: commitMessages[focused.id] ?? "",
    editMessage: (message: string) =>
      setMessages((old) => ({ ...old, [focused.id]: message })),
    undo,
  };

  const toolTitle = focused?.alias || focused?.name || "选择本机项目";
  const modalItems = confirmation
    ? group.tabs.filter((t) => confirmation.ids.includes(t.id))
    : [];
  const modalTerminal = modalItems.some(
    (t) => t.kind === "terminal" && t.terminalId,
  );
  const modalDirty = modalItems.some(dirty);
  const modalSide = modalItems.some((t) => t.kind === "side");
  const title = modalTerminal
    ? "关闭终端"
    : modalDirty
      ? "放弃未保存的修改"
      : "关闭侧边聊天";
  async function showTask(task: LocalTask) {
    if (blocked) return false;
    const side = group.tabs.find(
      (tab) =>
        tab.kind === "side" &&
        tab.projectId === task.projectId &&
        tab.conversationId === task.conversationId,
    );
    if (side) {
      select(side);
      return true;
    }
    const ok = await activate({
      kind: "local",
      projectId: task.projectId,
      agentId: selectedAgentId(snapshot, task.conversationId),
      conversationId: task.conversationId,
    });
    if (ok && (narrow || full)) closeSide();
    return ok;
  }
  const approval = active
    ? approvalLocation(snapshot, current, group, full)
    : undefined;
  const waitingForAnswer = !!approval?.request.questions;
  const RequestIcon = waitingForAnswer ? MessageCircleQuestion : ShieldQuestion;
  const approvalHint = approval && !approval.visible && (
    <Button variant="ghost" size="sm"
      type="button"
      className={styles.approvalHint}
      aria-label={waitingForAnswer ? "前往待回答的会话" : "前往待确认的会话"}
      onClick={() => void showTask(approval.task)}
      disabled={blocked}
    >
      <RequestIcon size={16} aria-hidden />
      <span>{approval.side ? "侧边聊天" : "会话"}{waitingForAnswer ? "待回答" : "待确认"}</span>
      <bdi>{display(approval.request.source)}</bdi>
      <span>前往</span>
      <ArrowRight size={14} aria-hidden />
    </Button>
  );
  const textQuote = (text: string) => {
    if (!active || pending) return;
    if (current.kind === "cloud") cloud.appendQuote?.(text);
    else onQuote(text);
    if (full) closeSide();
  };
  return (
    <GuideContext.Provider value={openGuideStable}>
      <div
        className={styles.root}
        ref={setFrame}
        data-narrow={narrow}
        data-open={right}
        data-full={full}
      >
      {active && incoming && (
        <div className={styles.dockHint} role="status">
          <PanelRight size={15} aria-hidden />
          {incoming.projectId === scope ? "松开鼠标，接回网页标签" : "松开鼠标，接回原工作区"}
        </div>
      )}
      <div className={styles.center} hidden={full}>
        <header className={styles.chatBar}>
          <div className={styles.titleGroup}>
            {heading}
            <Menu.Root>
              <Menu.Trigger
                render={<IconButton aria-label="会话操作" />}
                className={styles.sessionTrigger}
                data-due={canOpenGuide && dueBadge ? true : undefined}
                title="会话操作"
              >
                <Ellipsis />
              </Menu.Trigger>
              <Menu.Portal container={frame}>
                <Menu.Positioner
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  collisionPadding={8}
                  collisionAvoidance={{ side: "flip", align: "shift" }}
                  className={styles.floating}
                >
                  <Menu.Popup
                    className={styles.menu}
                    aria-label="主聊天操作"
                  >
                    {sessionItems.length > 0 && (
                      <Menu.Group>
                        <Menu.GroupLabel className={styles.menuGroupLabel}>
                          会话
                        </Menu.GroupLabel>
                        {sessionItems}
                      </Menu.Group>
                    )}
                    {toolItems.length > 0 && (
                      <>
                        <Menu.Separator />
                        <Menu.Group>
                          <Menu.GroupLabel className={styles.menuGroupLabel}>
                            工具
                          </Menu.GroupLabel>
                          {toolItems}
                        </Menu.Group>
                      </>
                    )}
                    {projectItems.length > 0 && (
                      <>
                        <Menu.Separator />
                        <Menu.Group>
                          <Menu.GroupLabel className={styles.menuGroupLabel}>
                            项目
                          </Menu.GroupLabel>
                          {projectItems}
                        </Menu.Group>
                      </>
                    )}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
          <div className={styles.dragArea} aria-hidden="true" />
          <div className={styles.tools} data-density="compact">
            {active && (
              <ProjectTools
                frame={frame}
                snapshot={snapshot}
                project={current.kind === "local" && !focused?.projectless ? focused : undefined}
                bridge={bridge}
                blocked={blocked}
                dirty={
                  !!focused &&
                  (editors.dirty(focused.id) || editors.saving(focused.id))
                }
                terminal={
                  !!focused &&
                  (running.includes(focused.id) ||
                    terminals.some(
                      (t) => t.projectId === focused.id && !!t.terminalId,
                    ))
                }
                onChange={branch}
                onGit={performGit}
                onStop={stopTask}
                onSelect={showTask}
              />
            )}
            <IconButton
              type="button"
              aria-pressed={terminal}
              aria-label="切换内置终端"
              title={focused?.projectless ? "请先选择项目文件夹再打开终端" : "终端 · " + toolTitle}
              disabled={blocked || focused?.projectless}
              onClick={toggleTerminal}
            >
              <SquareTerminal aria-hidden />
              {running.length > 0 && <i />}
            </IconButton>
            <IconButton
              type="button"
              aria-label="摘要"
              aria-pressed={infoOpen}
              title={infoOpen ? "收起摘要" : "摘要"}
              disabled={!infoAction}
              onClick={() => (infoOpen ? closeSide() : void launch("info"))}
            >
              <ListTree aria-hidden />
            </IconButton>

            <ComputerButton
              open={() =>
                right && selected?.kind === "computer"
                  ? closeSide()
                  : void launch("computer")
              }
              selected={right && selected?.kind === "computer"}
              cloudOnly={current.kind === "cloud"}
            />
            <span className={styles.toolsDivider} aria-hidden="true" />
            <IconButton
              type="button"
              ref={toggle}
              aria-label="切换工具区"
              title={right ? "收起工具区" : "打开工具区 (⌘T)"}
              aria-expanded={right}
              onClick={right ? closeSide : openSide}
            >
              <PanelRight aria-hidden />
            </IconButton>
          </div>
        </header>
        {!full && approvalHint}
        <div className={styles.content}>
          <ChatLinks
            project={focused}
            bridge={bridge}
            active={active && !full}
            blocked={blocked}
            version={fileVersion}
            onPreview={open}
            onWeb={(url) => void launch("browser", url)}
          >
            <LiveApproval.Provider
              value={approval?.main ? approval.request : undefined}
            >
              {children}
            </LiveApproval.Provider>
          </ChatLinks>
        </div>
        <div className={styles.terminal} style={{ height }} hidden={!terminal}>
          <Divider
            axis="y"
            size={height}
            min={120}
            max={640}
            change={setHeight}
            onResize={setMeasure}
          />
          {sessions.map((id) => {
            const owner = snapshot.projects.find(
              (p) => p.id === id && p.authorized,
            );
            return (
              owner && (
                <TerminalPanel
                  key={id}
                  project={owner}
                  active={!!(terminal && active && focused?.id === id && !full)}
                  bridge={bridge}
                  onClose={() => showTerminal(undefined)}
                  onRunning={(started) =>
                    setRunning((old) =>
                      started
                        ? old.includes(id)
                          ? old
                          : [...old, id]
                        : old.includes(id)
                          ? old.filter((s) => s !== id)
                          : old,
                    )
                  }
                />
              )
            );
          })}
        </div>
      </div>
      <aside
        className={styles.side}
        aria-label="工具区"
        hidden={!right}
        style={{ width: full ? "100%" : size }}
      >
        {right && !full && (
          <Divider
            axis="x"
            size={size}
            min={Math.max(310, frameWidth * 0.2)}
            max={Math.min(frameWidth - 342, frameWidth * 0.8)}
            change={(v) =>
              update(scope, (g) => ({
                ...g,
                ratio: Math.max(
                  200,
                  Math.min(800, Math.round((v / frameWidth) * 1000)),
                ),
              }))
            }
            onResize={setMeasure}
          />
        )}
        {right && (
          <TabStrip
            tabs={group.tabs}
            activeId={group.active}
            enabled={!blocked}
            dirty={dirty}
            select={select}
            close={(t) => void close([t.id])}
            detach={detachBrowser}
            closeOthers={(t) =>
              void close(
                group.tabs
                  .filter((other) => t.id !== other.id)
                  .map((t) => t.id),
              )
            }
            reorder={(a, b) => update(scope, (g) => reorderTools(g, a, b))}
            create={showHome}
            createPrivate={() =>
              void launch("browser", undefined, undefined, true)
            }
            full={full}
            maximized={maximized}
            split={paired?.id}
            onSplit={split}
            dragging={setDragging}
            zoom={narrow ? undefined : () => maximize((v) => !v)}
            hide={closeSide}
            cloud={current.kind === "cloud"}
          />
        )}
        {full && approvalHint}
        <div
          className={styles.panes}
          data-dual={dual}
          data-stacked={!!paired && !dual}
        >
          {splitDrag && (
            <div
              className={styles.splitTarget}
              data-split-target={dragging}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                if (
                  event.dataTransfer.getData("application/x-best-tab") ===
                  dragging
                )
                  split(dragging);
                setDragging(undefined);
              }}
            >
              拖到这里分屏
            </div>
          )}
          {allTools.map((tab) => {
            const column =
              tab.id === group.active ? 1 : tab.id === group.split ? 2 : 0;
            const shown = right && column !== 0;
            const needsGrant =
              (tab.kind === "preview" && tab.target.kind !== "change") ||
              tab.kind === "files" ||
              tab.kind === "changes";
            return (
              <div
                key={tab.id}
                hidden={!shown}
                className={styles.pane}
                data-column={column}
                data-kind={tab.kind}
                aria-label={tab.kind === "info" || tab.kind === "progress" ? undefined : toolTitleForPanel(tab)}
                role={tab.kind === "info" || tab.kind === "progress" ? undefined : "tabpanel"}
              >
                {shown && needsGrant && focused && !focused.authorized && (
                  <Button variant="outline" size="sm"
                    className={styles.unlock}
                    onClick={() => authorize(focused.id)}
                  >
                    重新授权 · {toolTitle}
                  </Button>
                )}
                <LiveApproval.Provider
                  value={
                    shown &&
                    approval &&
                    !approval.main &&
                    approval.side?.id === tab.id
                      ? approval.request
                      : undefined
                  }
                >
                  <ToolPane
                    tab={tab}
                    shown={shown}
                    live={
                      shown && active && !confirmation && !dragging && !chooser
                    }
                    primary={tab.id === group.active}
                    dockIntent={tab.id === dockMenu?.pageId ? intent : undefined}
                    onDockIntentHandled={() => setDockMenu((held) => held === dockMenu ? undefined : held)}
                    bridge={bridge}
                    current={current}
                    snapshot={snapshot}
                    blocked={blocked}
                    focused={focused}
                    cloud={cloud}
                    onCloudCreated={onCloudCreated}
                    cloudProjects={cloudProjects}
                    models={models}
                    agentName={agentName}
                    send={send}
                    reviewContext={reviewContext}
                    editors={editors}
                    changeTab={changeTab}
                    showHome={showHome}
                    close={close}
                    textQuote={textQuote}
                    launch={launch}
                    open={open}
                    canOpenGuide={canOpenGuide}
                    onComputer={
                      current.kind === "cloud" || current.kind === "local"
                        ? () => void launch("computer")
                        : undefined
                    }
                    onReview={onReview}
                    reviewImages={reviewImages}
                    onGuideInput={guideInput}
                    onPopup={(pageId, privateMode) =>
                      adoptPage(pageId, undefined, privateMode)
                    }
                    onReopen={reopenLast}
                    onFork={onFork}
                    summaryActions={tab.kind === "info" ? infoSummaryActions : undefined}
                    currentConversationId={
                      current.kind === "local"
                        ? current.conversationId
                        : undefined
                    }
                    onOpenConversation={openConversation}
                    onOpenBrowserSettings={openBrowserSettings}
                    onOpenComputerSettings={openComputerSettings}
                    onUrl={(pageId, url, priv) => {
                      if (!shown || !active) return;
                      if (tab.kind !== "browser") return;
                      const clean = cleanHistoryUrl(url ?? "");
                      if (priv) {
                        delete urlScopes.current[pageId];
                        delete lastUrls.current[pageId];
                        return;
                      }
                      lastUrls.current[pageId] = {
                        url: clean,
                        privateMode: false,
                      };
                      urlScopes.current[pageId] = tab.projectId ?? cloudScope;
                    }}
                  />
                </LiveApproval.Provider>
              </div>
            );
          })}
        </div>
      </aside>
      {chooser && (
        <Dialog
          size="sm"
          title="选择工具项目"
          description="工具在所选目录中运行，主对话仍在 Everon Cloud。"
          onClose={() => chooseProject(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => chooseProject(undefined)}>取消</Button>
              <Button disabled={blocked} onClick={() => void chooseToolProject()}>
                选择文件夹
              </Button>
            </>
          }
        >
          {snapshot.projects.filter(p => !p.projectless).map((p) => (
            <Button
              key={p.id}
              className={styles.toolProject}
              variant="ghost"
              disabled={blocked}
              onClick={() => void chooseToolProject(p)}
            >
              <FolderTree aria-hidden />
              <bdi>{p.alias || p.name}</bdi>
              {!p.authorized && " · 需授权"}
            </Button>
          ))}
        </Dialog>
      )}
      {warning && (
        <Button variant="ghost" size="sm"
          className={styles.warning}
          onClick={() => warn("")}
          role="alert"
        >
          {warning}
        </Button>
      )}
      {confirmation && (
        <Dialog
          size="sm"
          title={title}
          onClose={() => confirmClose(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => confirmClose(undefined)}>取消</Button>
              <Button
                variant="destructive"
                disabled={blocked}
                onClick={() => {
                  confirmClose(undefined);
                  void close(confirmation.ids, true);
                }}
              >
                {modalTerminal ? "终止并关闭" : modalDirty ? "放弃并关闭" : "确认关闭"}
              </Button>
            </>
          }
        >
          {modalTerminal && <p>正在运行的终端命令将停止。</p>}
          {modalDirty && <p>以下文件的未保存修改将丢失。</p>}
          {modalSide && (
            <p>关闭后会丢弃未发送的侧边草稿，已发送的对话保留在项目历史中。</p>
          )}
          <p>{modalItems.map(toolTitleForPanel).join("、")}</p>
        </Dialog>
      )}
      </div>
    </GuideContext.Provider>
  );
}

function Divider({
  axis,
  size,
  min,
  max,
  change,
  onResize,
}: {
  axis: "x" | "y";
  size: number;
  min: number;
  max: number;
  change(n: number): void;
  onResize(value: boolean): void;
}) {
  const drag = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (drag.current !== undefined) onResize(false);
    },
    [onResize],
  );
  const horizontal = axis === "x";
  function update(next: number) {
    change(Math.min(max, Math.max(min, Math.round(next))));
  }
  return (
    <div
      className={styles.divider}
      tabIndex={0}
      role="separator"
      aria-label={horizontal ? "调整右侧栏宽度" : "调整终端高度"}
      aria-orientation={horizontal ? "vertical" : "horizontal"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const box = e.currentTarget.parentElement!.getBoundingClientRect();
        drag.current = horizontal
          ? e.clientX + box.width
          : e.clientY + box.height;
        onResize(true);
      }}
      onPointerMove={(e) => {
        if (drag.current !== undefined)
          update(drag.current - (horizontal ? e.clientX : e.clientY));
      }}
      onLostPointerCapture={() => {
        drag.current = undefined;
        onResize(false);
      }}
      onKeyDown={(e) => {
        if (e.key === (horizontal ? "ArrowLeft" : "ArrowUp")) {
          update(size + 20);
          e.preventDefault();
        }
        if (e.key === (horizontal ? "ArrowRight" : "ArrowDown")) {
          update(size - 20);
          e.preventDefault();
        }
      }}
    />
  );
}

// Strip credentials and tokens so history entries stay non-sensitive.
function cleanHistoryUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.username = "";
  url.password = "";
  url.hash = "";
  const sensitive =
    /token|secret|passw|auth|session|sig|key|code|credential|cookie|jwt/i;
  for (const key of [...url.searchParams.keys()]) {
    if (sensitive.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

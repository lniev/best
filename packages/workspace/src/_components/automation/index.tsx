"use client";

import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  ListChecks,
  Pause,
  Plus,
  PanelLeft,
  PanelRight,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Star,
  Sun,
  FolderOpen,
  Menu as MenuIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type {
  AutomationCommand,
  AutomationProposal,
  AutomationRun,
  AutomationSnapshot,
} from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Menu } from "@best/ui/menu";
import { SidebarHeading, SidebarRow } from "../sidebar-list";
import { ToolToolbar } from "../tool-panel";
import { ManagementNotice, ManagementPage } from "../management";
import { FeedbackState } from "../feedback";
import { Assistant, type AssistantRequest } from "./assistant";
import { Dialogs } from "./dialogs";
import {
  BoardContext,
  dayOf,
  SymbolBox,
  useBoard,
  type Modal,
  type Page,
} from "./model";
import { Catalog, Issue, Saved, SubscriptionPage, Today } from "./pages";
import { Tasks } from "./tasks";
import { useAutomation } from "./use-automation";
import css from "./automation.module.css";

export type AutomationInitial = {
  page: "today" | "subscriptions" | "tasks";
  draft?: AutomationProposal;
  instruction?: string;
};
type Props = {
  userId: string;
  initial?: AutomationInitial;
  onSpace?: () => void;
  onChat: (prompt: string) => void;
};

const empty: AutomationSnapshot = { subscriptions: [], templates: [], items: [], runs: [] };

function Nav({ hide, floating }: { hide(): void; floating: boolean }) {
  const { page, go, modal, data, today } = useBoard();
  const open = data.items.filter(item => item.status === "open");
  const pending = new Set(open.map(item => item.subscriptionId));
  const run = page.page === "run" ? data.runs.find(item => item.id === page.id) : undefined;
  const selected = page.page === "subscription" ? page.id : run?.subscriptionId;
  const entries = (
    <nav className={css.navScroll} aria-label="今日工作台导航" data-density={floating ? "comfortable" : "standard"}>
      <SidebarRow label="今日工作台" leading={<Sun aria-hidden />} current={page.page === "today"}
        onClick={() => go({ page: "today", day: today })} />
      <SidebarRow label="待我处理" leading={<ListChecks aria-hidden />} current={page.page === "tasks"}
        trailing={open.length > 0 ? open.length : undefined} onClick={() => go({ page: "tasks" })} />
      <SidebarRow label="我的收藏" leading={<Star aria-hidden />} current={page.page === "saved"}
        onClick={() => go({ page: "saved" })} />
      <div className={css.subList} data-density={floating ? "comfortable" : "compact"}>
        <SidebarHeading
          label="我的订阅"
          actions={
            <>
              <IconButton
                aria-label="管理订阅" title="管理订阅"
                aria-pressed={page.page === "subscriptions"} onClick={() => go({ page: "subscriptions" })}
              >
                <SlidersHorizontal aria-hidden />
              </IconButton>
              <IconButton aria-label="添加订阅" title="添加订阅" onClick={() => modal({ type: "new" })}>
                <Plus aria-hidden />
              </IconButton>
            </>
          }
        />
        {data.subscriptions.map(s => (
          <SidebarRow
            key={s.id}
            label={s.name}
            leading={<SymbolBox kind={s.kind} plain />}
            current={selected === s.id}
            onClick={() => go({ page: "subscription", id: s.id })}
            trailing={
              !s.enabled ? <Pause aria-label="已暂停" /> :
              pending.has(s.id) ? <span className={css.pending}>待处理</span> : undefined
            }
          />
        ))}
        {!data.subscriptions.length && (
          <Button type="button" variant="ghost" className={css.create} onClick={() => modal({ type: "new" })}>
            <Plus aria-hidden />新建订阅
          </Button>
        )}
        <SidebarRow label="全部订阅" current={page.page === "subscriptions"}
          trailing={<ChevronRight aria-hidden />} onClick={() => go({ page: "subscriptions" })} />
      </div>
    </nav>
  );
  if (floating) return (
    <Dialog title="个人工作台" size="drawer" className={css.navDrawer}
      closeLabel="收起左侧栏" onClose={hide} dismissOnBackdrop>
      {entries}
    </Dialog>
  );
  return (
    <aside className={css.nav}>
      <ToolToolbar actions={<IconButton aria-label="收起左侧栏" title="收起左侧栏" onClick={hide}><PanelLeft aria-hidden /></IconButton>}>
        <strong>个人工作台</strong>
      </ToolToolbar>
      {entries}
    </aside>
  );
}

function title(page: Page, data: AutomationSnapshot) {
  switch (page.page) {
    case "today":
      return "今日工作台";
    case "tasks":
      return "待我处理";
    case "saved":
      return "我的收藏";
    case "subscriptions":
      return "我的订阅";
    case "subscription":
      return data.subscriptions.find((s) => s.id === page.id)?.name ?? "订阅历史";
    case "run":
      return data.runs.find((r) => r.id === page.id)?.output?.title ?? "执行记录";
  }
}

function renderPage(page: Page): ReactNode {
  switch (page.page) {
    case "today":
      return <Today day={page.day} />;
    case "tasks":
      return <Tasks />;
    case "saved":
      return <Saved />;
    case "subscriptions":
      return <Catalog />;
    case "subscription":
      return <SubscriptionPage id={page.id} />;
    case "run":
      return <Issue id={page.id} />;
  }
}

export function AutomationView({ userId, initial, onChat, onSpace }: Props) {
  const api = useAutomation(userId);
  const data = api.data ?? empty;
  const [now, setNow] = useState(() => new Date());
  const today = dayOf(now);
  const [nav, setNav] = useState(true);
  const [right, setRight] = useState<boolean | undefined>(
    initial?.instruction !== undefined ? true : undefined,
  );
  // A docked panel must not become a blocking dialog when the window shrinks.
  const [drawer, setDrawer] = useState<"nav" | "assistant" | null>(
    initial?.instruction !== undefined ? "assistant" : null,
  );
  const [assistant, request] = useState<AssistantRequest>({
    instruction: initial?.instruction,
    focus: initial?.instruction !== undefined,
  });
  const [generation, reset] = useState(0);
  const [width, resize] = useState(1100);
  const expandNav = useRef<HTMLButtonElement>(null);
  const showAssistant = useRef<HTMLButtonElement>(null);
  const shell = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const [modal, setModal] = useState<Modal | null>(
    initial?.draft ? { type: "editor", proposal: initial.draft } : null,
  );
  const [flash, notify] = useState("");
  const timer = useRef<number | null>(null);
  const [history, navigate] = useState<{ pages: Page[]; i: number }>(() => ({
    pages: [
      initial?.page && initial.page !== "today"
        ? { page: initial.page }
        : { page: "today", day: today },
    ],
    i: 0,
  }));
  const page = history.pages[history.i];
  const name = title(page, data);
  const compact = width <= 780;
  const floatAssistant = width < 1020;
  const assistantOpen = floatAssistant ? drawer === "assistant" : (right ?? width >= 1120);
  const sidebar = compact ? drawer === "nav" : nav;
  const assistantLabel = assistantOpen ? "收起订阅助手" : "打开订阅助手";

  function closeNav() {
    if (compact) setDrawer(null);
    else setNav(false);
    requestAnimationFrame(() => expandNav.current?.focus({ preventScroll: true }));
  }
  function closeAssistant() {
    if (floatAssistant) setDrawer(null);
    else setRight(false);
    requestAnimationFrame(() => showAssistant.current?.focus({ preventScroll: true }));
  }
  useLayoutEffect(() => {
    const root = shell.current;
    if (!root) return;
    const measure = () => {
      const width = root.clientWidth;
      resize(width);
      setDrawer(current => {
        if (current === "nav" && width > 780) return null;
        if (current === "assistant" && width >= 1020) return null;
        return current;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const tick = () => {
      const next = new Date();
      const day = dayOf(next);
      if (day !== today) {
        navigate((prev) => {
          const active = prev.pages[prev.i];
          if (active.page !== "today" || active.day !== today) return prev;
          const pages = prev.pages.slice();
          pages[prev.i] = { page: "today", day };
          return { ...prev, pages };
        });
      }
      setNow(next);
    };
    const id = window.setInterval(tick, 60000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", tick);
    };
  }, [today]);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );
  useLayoutEffect(() => {
    if (section.current) section.current.scrollTop = 0;
  }, [page]);
  function go(next: Page) {
    setDrawer(null);
    navigate((prev) => {
      const pages = prev.pages.slice(0, prev.i + 1);
      if (JSON.stringify(next) === JSON.stringify(pages[pages.length - 1])) return prev;
      return { pages: [...pages.slice(-49), next], i: Math.min(49, pages.length) };
    });
  }
  function step(delta: number) {
    navigate((prev) => ({
      ...prev,
      i: Math.max(0, Math.min(prev.pages.length - 1, prev.i + delta)),
    }));
  }
  function open(run: AutomationRun) {
    go({ page: "run", id: run.id });
    if (!run.read && run.output && !api.busy)
      void api.command({ op: "mark", id: run.id, read: true });
  }
  function ask(instruction = "", draft?: AutomationProposal) {
    setModal(null);
    if (floatAssistant) setDrawer("assistant");
    request({ instruction, draft, focus: true });
    reset((v) => v + 1);
    setRight(true);
  }
  function toggle(open: Modal | null) {
    if (open && drawer === "nav") setDrawer(null);
    setModal(open);
  }
  async function send(c: AutomationCommand, message?: string) {
    if (api.busy) return false;
    const ok = await api.command(c);
    if (ok && message) {
      if (timer.current) window.clearTimeout(timer.current);
      notify(message);
      timer.current = window.setTimeout(() => notify(""), 2600);
    }
    if (ok && (c.op === "create" || c.op === "update")) {
      request({ focus: false });
      reset((v) => v + 1);
      setDrawer(null);
    }
    return ok;
  }

  return (
    <BoardContext.Provider
      value={{
        page,
        today,
        now,
        data,
        api,
        go,
        open,
        ask,
        onSpace,
        onChat,
        modal: toggle,
        send,
      }}
    >
      <div
        className={css.shell}
        ref={shell}
      >
        {sidebar && <Nav hide={closeNav} floating={compact} />}
        <div className={css.main}>
          <ToolToolbar
            className={css.header}
            actions={
              <>
                {page.page === "today" && (
                  <Button type="button" variant="ghost" className={css.manage}
                    onClick={() => go({ page: "subscriptions" })}>
                    <CalendarClock aria-hidden />管理订阅
                  </Button>
                )}
                <div className={css.wideActions}>
                  {onSpace && (
                    <IconButton aria-label="资料空间" title="资料空间" onClick={onSpace}>
                      <FolderOpen aria-hidden />
                    </IconButton>
                  )}
                  <IconButton aria-label="刷新工作台" title="刷新工作台" disabled={api.loading || api.busy}
                    onClick={() => void api.refresh()}
                  >
                    <RefreshCw aria-hidden />
                  </IconButton>
                </div>
                <Menu.Root>
                  <Menu.Trigger
                    render={<IconButton type="button" className={css.more} aria-label="更多工作台操作" />}
                  >
                    <Ellipsis aria-hidden />
                  </Menu.Trigger>
                  <Menu.Content aria-label="工作台操作" positioner={{ align: "end" }}>
                    <Menu.Item disabled={api.loading || api.busy} onClick={() => void api.refresh()}>
                      <RefreshCw aria-hidden />刷新工作台
                    </Menu.Item>
                    {onSpace && (
                      <Menu.Item onClick={onSpace}><FolderOpen aria-hidden />资料空间</Menu.Item>
                    )}
                    <Menu.Item onClick={() => go({ page: "subscriptions" })}>
                      <CalendarClock aria-hidden />管理订阅
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Root>
                <IconButton
                  ref={showAssistant}
                  aria-label={assistantLabel} title={assistantLabel}
                  aria-pressed={assistantOpen}
                  onClick={() => floatAssistant ? setDrawer("assistant") : setRight(!assistantOpen)}
                >
                  {assistantOpen ? <PanelRight aria-hidden /> : <Sparkles aria-hidden />}
                </IconButton>
              </>
            }
          >
            {!sidebar && (
              <IconButton ref={expandNav}
                aria-label="展开左侧栏" title="展开左侧栏" onClick={() => compact ? setDrawer("nav") : setNav(true)}
              >
                {compact ? <MenuIcon aria-hidden /> : <PanelLeft aria-hidden />}
              </IconButton>
            )}
            <IconButton aria-label="后退" title="后退" disabled={!history.i} onClick={() => step(-1)}>
              <ChevronLeft aria-hidden />
            </IconButton>
            <IconButton aria-label="前进" title="前进"
              disabled={history.i === history.pages.length - 1} onClick={() => step(1)}
            >
              <ChevronRight aria-hidden />
            </IconButton>
            {page.page === "subscription" && (
              <Button type="button" variant="ghost" className={css.crumb}
                onClick={() => go({ page: "subscriptions" })}>
                我的订阅 <ChevronRight aria-hidden />
              </Button>
            )}
            <strong className={css.title} title={name}>{name}</strong>
          </ToolToolbar>
          {compact && (
            <nav className={css.shortcuts} aria-label="工作台快捷导航" data-density="compact">
              <Button variant="ghost" aria-pressed={page.page === "today"}
                onClick={() => go({ page: "today", day: today })}>今日</Button>
              <Button variant="ghost" aria-pressed={page.page === "tasks"}
                onClick={() => go({ page: "tasks" })}>待我处理</Button>
              <Button variant="ghost" aria-pressed={page.page === "subscriptions"}
                onClick={() => go({ page: "subscriptions" })}>我的订阅</Button>
              <Button variant="ghost" onClick={() => toggle({ type: "new" })}>
                <Plus aria-hidden />新建
              </Button>
            </nav>
          )}
          <ManagementPage as="main" ref={section} aria-label={name}>
            {api.data && api.error && !modal && (
              <ManagementNotice tone="danger">{api.error}</ManagementNotice>
            )}
            {api.data ? (
              <div key={JSON.stringify(page)}>{renderPage(page)}</div>
            ) : api.loading ? (
              <FeedbackState tone="loading" title="正在加载工作台…" />
            ) : (
              <FeedbackState
                tone="error"
                title="暂时无法加载工作台"
                description={!modal && api.error}
                actions={
                  <Button type="button" variant="outline" onClick={() => void api.refresh()}>
                    重新加载
                  </Button>
                }
              />
            )}
          </ManagementPage>
        </div>
        <Assistant key={generation} start={assistant} visible={assistantOpen}
          floating={floatAssistant} close={closeAssistant} />
        {modal && <Dialogs state={modal} />}
        {flash && (
          <div role="status" className={css.toast}>
            {flash}
          </div>
        )}
      </div>
    </BoardContext.Provider>
  );
}

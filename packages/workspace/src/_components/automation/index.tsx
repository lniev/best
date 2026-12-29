"use client";

import {
  CalendarClock,
  ChevronLeft,
  ChevronRight,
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
  Menu,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type {
  AutomationCommand,
  AutomationProposal,
  AutomationRun,
  AutomationSnapshot,
} from "@best/contracts";
import { Assistant, type AssistantRequest } from "./assistant";
import { Dialogs } from "./dialogs";
import {
  BoardContext,
  dayOf,
  Empty,
  IconButton,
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

function Nav({ hide }: { hide: () => void }) {
  const { page, go, modal, data, today } = useBoard();
  const open = data.items.filter((i) => i.status === "open");
  const run = page.page === "run" ? data.runs.find((r) => r.id === page.id) : null;
  const selected = page.page === "subscription" ? page.id : run?.subscriptionId;
  return (
    <nav className={css.nav} aria-label="今日工作台导航">
      <header>
        <strong>个人工作台</strong>
        <IconButton label="收起左侧栏" Icon={PanelLeft} onClick={hide} />
      </header>
      <div className={css.navScroll}>
        <button
          className={css.navItem}
          aria-current={page.page === "today" ? "page" : undefined}
          onClick={() => go({ page: "today", day: today })}
        >
          <Sun />
          今日工作台
        </button>
        <button
          className={css.navItem}
          aria-current={page.page === "tasks" ? "page" : undefined}
          onClick={() => go({ page: "tasks" })}
        >
          <ListChecks />
          待我处理{!!open.length && <small className={css.number}>{open.length}</small>}
        </button>
        <button
          className={css.navItem}
          aria-current={page.page === "saved" ? "page" : undefined}
          onClick={() => go({ page: "saved" })}
        >
          <Star />
          我的收藏
        </button>
        <div className={css.navGroup}>
          <button onClick={() => go({ page: "subscriptions" })}>我的订阅</button>
          <span className={css.spacer} />
          <IconButton
            label="管理订阅"
            Icon={SlidersHorizontal}
            pressed={page.page === "subscriptions"}
            onClick={() => go({ page: "subscriptions" })}
          />
          <IconButton label="添加订阅" Icon={Plus} onClick={() => modal({ type: "new" })} />
        </div>
        {data.subscriptions.map((s) => (
          <button
            key={s.id}
            type="button"
            className={css.navItem}
            aria-current={selected === s.id ? "page" : undefined}
            title={s.name}
            onClick={() => go({ page: "subscription", id: s.id })}
          >
            <SymbolBox kind={s.kind} plain />
            <span className={css.cut}>{s.name}</span>
            {!s.enabled ? (
              <Pause aria-label="已暂停" className={css.pause} />
            ) : open.some((item) => item.subscriptionId === s.id) ? (
              <i className={css.flag} title="待处理" />
            ) : null}
          </button>
        ))}
        {!data.subscriptions.length && (
          <button className={css.create} onClick={() => modal({ type: "new" })}>
            <Plus />
            新建订阅
          </button>
        )}
        <button className={css.all} onClick={() => go({ page: "subscriptions" })}>
          全部订阅 <ChevronRight />
        </button>
      </div>
    </nav>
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
  const [nav, setNav] = useState<boolean>();
  const [right, setRight] = useState<boolean | undefined>(
    initial?.instruction !== undefined ? true : undefined,
  );
  const [assistant, request] = useState<AssistantRequest>({
    instruction: initial?.instruction,
    focus: initial?.instruction !== undefined,
  });
  const [generation, reset] = useState(0);
  const [width, resize] = useState(1100);
  const shell = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLDivElement>(null);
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
  const sidebar = nav ?? !compact;
  const assistantOpen = right ?? width >= 1120;
  const overlay = (compact && sidebar) || (assistantOpen && width < 1020);
  useLayoutEffect(() => {
    const root = shell.current;
    if (!root) return;
    const measure = () => resize(root.clientWidth);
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
  function hideOverlays() {
    if (compact) setNav(false);
    if (width < 1020) setRight(false);
  }
  function go(next: Page) {
    hideOverlays();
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
    if (compact) setNav(false);
    request({ instruction, draft, focus: true });
    reset((v) => v + 1);
    setRight(true);
  }
  function toggle(open: Modal | null) {
    if (open && compact) setNav(false);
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
      if (width < 1020) setRight(false);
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
        data-compact={compact}
        data-overlay={width < 1020}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !modal && overlay) hideOverlays();
        }}
      >
        {sidebar && <Nav hide={() => setNav(false)} />}
        <div className={css.main} inert={overlay}>
          <header className={css.header}>
            {!sidebar && (
              <IconButton
                Icon={compact ? Menu : PanelLeft}
                label="展开左侧栏"
                onClick={() => {
                  if (compact) setRight(false);
                  setNav(true);
                }}
              />
            )}
            <IconButton
              Icon={ChevronLeft}
              label="后退"
              disabled={!history.i}
              onClick={() => step(-1)}
            />
            <IconButton
              Icon={ChevronRight}
              label="前进"
              disabled={history.i === history.pages.length - 1}
              onClick={() => step(1)}
            />
            <span className={css.divider} />
            {page.page === "subscription" && (
              <button className={css.link} onClick={() => go({ page: "subscriptions" })}>
                我的订阅 /
              </button>
            )}
            <strong className={css.cut}>{name}</strong>
            <span className={css.spacer} />
            {page.page === "today" && (
              <button
                className={css.manage}
                title="管理订阅"
                onClick={() => go({ page: "subscriptions" })}
              >
                <CalendarClock />
                <span>管理订阅</span>
              </button>
            )}
            {onSpace && <IconButton Icon={FolderOpen} label="资料空间" onClick={onSpace} />}
            <IconButton
              Icon={RefreshCw}
              label="刷新工作台"
              disabled={api.loading || api.busy}
              onClick={() => void api.refresh()}
            />
            <IconButton
              Icon={assistantOpen ? PanelRight : Sparkles}
              label={assistantOpen ? "收起订阅助手" : "打开订阅助手"}
              pressed={assistantOpen}
              onClick={() => setRight(!assistantOpen)}
            />
          </header>
          {compact && (
            <div className={css.shortcuts}>
              <button
                aria-pressed={page.page === "today"}
                onClick={() => go({ page: "today", day: today })}
              >
                今日
              </button>
              <button aria-pressed={page.page === "tasks"} onClick={() => go({ page: "tasks" })}>
                待我处理
              </button>
              <button
                aria-pressed={page.page === "subscriptions"}
                onClick={() => go({ page: "subscriptions" })}
              >
                我的订阅
              </button>
              <button onClick={() => toggle({ type: "new" })}>
                <Plus />
                新建
              </button>
            </div>
          )}
          <div ref={section} className={css.scroll}>
            <div className={css.content}>
              {api.error && !modal && (
                <p role="alert" className={css.error}>
                  {api.error}
                </p>
              )}
              {api.data ? (
                <div key={JSON.stringify(page)}>{renderPage(page)}</div>
              ) : api.loading ? (
                <p role="status" className={css.meta}>
                  正在加载工作台…
                </p>
              ) : (
                <Empty title="暂时无法加载工作台">
                  <button className={css.small} onClick={() => void api.refresh()}>
                    重新加载
                  </button>
                </Empty>
              )}
            </div>
          </div>
        </div>
        {overlay && <button className={css.mask} onClick={hideOverlays} aria-label="关闭侧栏" />}
        <div className={css.assistantSlot} hidden={!assistantOpen}>
          <Assistant key={generation} start={assistant} close={() => setRight(false)} />
        </div>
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

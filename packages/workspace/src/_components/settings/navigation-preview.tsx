import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Check, CircleDashed, Folder, PanelRight, Pin, PinOff, Plus } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { EveronMark } from "../../brand";
import { ConversationHeading, ConversationSidebar, SidebarSearch } from "../../chat/_components/conversation-sidebar";
import { InspectorHeader } from "../../chat/_components/inspector-header";
import { ChatQuestion, ChatReplyMeta } from "../../chat/_components/message-view";
import { WorkspaceRail, type RailView } from "../workspace-rail";
import { SidebarHeading, SidebarRow } from "../sidebar-list";
import { ToolPanel, PanelFacts, PanelSteps } from "../tool-panel";
import { TurnChangePreview } from "./turn-change-preview";
import styles from "./navigation-preview.module.css";

const samples = [
  { id: 1, title: "优化图表筛选", question: "修复空分类的图表颜色。",
    answer: "空分类现在使用默认颜色，已补上回归测试。", time: "刚刚" },
  { id: 2, title: "检查右侧工具栏在不同窗口宽度下的布局", question: "窄屏时把工具栏间距缩小。",
    answer: "已将窄屏工具栏的按钮间距减半。", time: "昨天" },
  { id: 3, title: "梳理项目结构", question: "更新组件迁移后的引用。",
    answer: "已更新五个文件的组件路径。", time: "周一" },
];
const sections = {
  today: ["今日工作台", "今天有 1 项检查等待处理。"],
  resources: ["资料空间", "会话列表设计.md"],
  skills: ["插件", "代码导读"],
};

// Local state only. The example uses the real navigation, list and inspector
// without registering workspace shortcuts or mounting an Agent or plugin.
export function NavigationPreview() {
  const [view, navigate] = useState<RailView>("chat");
  const [rows, setRows] = useState(samples);
  const [current, select] = useState(samples[0].id);
  const [pinned, setPinned] = useState<number[]>([]);
  const [undone, setUndone] = useState<number[]>([]);
  const [expanded, expand] = useState(true);
  const [query, search] = useState("");
  const [collapsed, collapse] = useState(false);
  const [details, showDetails] = useState<boolean>();
  const [tab, switchTab] = useState<"info" | "progress">("info");
  const [width, measure] = useState(900);
  const layout = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const openList = useRef<HTMLButtonElement>(null);
  const closeList = useRef<HTMLButtonElement>(null);
  const openDetails = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const panelId = useId();
  const wide = width >= 780;
  const narrow = width < 500;
  const inspecting = details ?? wide;
  const list = !collapsed && (wide || !inspecting);
  const chat = !narrow || (!list && !inspecting);
  const selected = rows.find(row => row.id === current);
  const title = selected?.title ?? "临时聊天";
  const term = query.trim().toLowerCase();
  const matches = rows.filter(row => ("everon " + row.title).toLowerCase().includes(term));

  useLayoutEffect(() => {
    const host = layout.current;
    if (!host) return;
    const resize = () => measure(host.clientWidth);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  function showConversation(id: number) {
    select(id);
    if (!wide) showDetails(false);
    if (narrow) {
      collapse(true);
      requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    }
  }

  function create() {
    const id = rows.length + 1;
    setRows([{ id, title: "新对话 " + (id - samples.length), time: "刚刚", question: "", answer: "" }, ...rows]);
    search("");
    expand(true);
    showConversation(id);
  }

  function toggleList() {
    if (!wide) showDetails(false);
    collapse(list);
    requestAnimationFrame(() => (list ? openList : closeList).current?.focus({ preventScroll: true }));
  }

  function toggleDetails(open: boolean) {
    if (!open && narrow) collapse(true);
    showDetails(open);
    requestAnimationFrame(() => {
      const target = open
        ? panel.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
        : openDetails.current;
      target?.focus({ preventScroll: true });
    });
  }

  return (
    <div ref={layout} className={styles.layout} data-navigation-preview="">
      <WorkspaceRail label="示例工作区" current={view} navigate={navigate} />
      {view !== "chat" ? (
        <div className={styles.destination}>
          <h3>{sections[view][0]}</h3>
          <p>{sections[view][1]}</p>
          <Button variant="outline" onClick={() => navigate("chat")}><ArrowLeft aria-hidden />返回示例会话</Button>
        </div>
      ) : (
        <>
          {list && (
            <ConversationSidebar
              collapseRef={closeList} onCollapse={toggleList} onNew={create}
              temporary={!selected} onTemporary={() => showConversation(0)}
            >
              <SidebarSearch projects field={field} query={query} onChange={search} />
              <nav className={styles.history} aria-label="示例历史对话">
                <SidebarHeading label="项目" />
                <SidebarRow
                  kind="project" label="Everon" leading={<Folder aria-hidden />}
                  expanded={expanded} containsCurrent={!expanded && !!selected}
                  onClick={() => expand(!expanded)}
                  actions={
                    <IconButton aria-label="在示例项目新建对话" onClick={create}>
                      <Plus aria-hidden />
                    </IconButton>
                  }
                />
                {expanded && (
                  <div className={styles.rows}>
                    {!matches.length && <p>未找到匹配的会话</p>}
                    {matches.toSorted((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id))).map(row => (
                      <SidebarRow
                        key={row.id} label={row.title} trailing={row.time} current={current === row.id}
                        leading={pinned.includes(row.id) ? <Pin aria-hidden /> : undefined}
                        onClick={() => showConversation(row.id)}
                        actions={
                          <IconButton
                            aria-label={(pinned.includes(row.id) ? "取消置顶" : "置顶") + row.title}
                            onClick={() => setPinned(ids => ids.includes(row.id)
                              ? ids.filter(id => id !== row.id) : [...ids, row.id])}
                          >
                            {pinned.includes(row.id) ? <PinOff aria-hidden /> : <Pin aria-hidden />}
                          </IconButton>
                        }
                      />
                    ))}
                  </div>
                )}
              </nav>
            </ConversationSidebar>
          )}
          {chat && (
            <div className={styles.conversation}>
              <header>
                <ConversationHeading
                  title={title} compact={!list} headingRef={heading} openRef={openList}
                  onExpand={toggleList} onNew={create}
                />
                <IconButton
                  ref={openDetails} aria-expanded={inspecting} aria-label="切换示例右侧栏"
                  onClick={() => toggleDetails(!inspecting)}
                >
                  <PanelRight aria-hidden />
                </IconButton>
              </header>
              {selected?.question ? (
                <div className={styles.messages}>
                  <ChatQuestion content={selected.question} />
                  <ChatReplyMeta agent="Everon Cloud" icon={<EveronMark />} />
                  <p>{selected.answer}</p>
                  <TurnChangePreview key={current} conversation={current} undone={undone.includes(current)}
                    onUndo={() => setUndone(ids => [...ids, current])} />
                </div>
              ) : (
                <div className={styles.destination}>
                  <CircleDashed aria-hidden />
                  <p>{selected ? "暂无消息" : "临时聊天不会出现在会话列表中。"}</p>
                </div>
              )}
            </div>
          )}
          {inspecting && (
            <aside
              ref={panel} className={styles.details} aria-label="示例右侧栏"
              onKeyDown={event => {
                if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                toggleDetails(false);
              }}
            >
              <InspectorHeader
                view={tab} panelId={panelId} density="inherit" onClose={() => toggleDetails(false)}
                onChange={value => { if (value === "info" || value === "progress") switchTab(value); }}
              />
              <ToolPanel id={panelId} label={tab === "info" ? "摘要" : "执行进度"}>
                {tab === "info" ? (
                  <>
                    <h3>{title}</h3>
                    <PanelFacts>
                      {selected && <><dt>项目</dt><dd>Everon</dd></>}
                      <dt>Agent</dt><dd>Everon Cloud</dd>
                      <dt>消息</dt><dd>{selected?.question ? 2 : 0} 条</dd>
                    </PanelFacts>
                  </>
                ) : selected?.question ? (
                  <PanelSteps>
                    <li data-state="completed"><Check aria-hidden />读取项目资料</li>
                    <li data-state="completed"><Check aria-hidden />整理回答</li>
                  </PanelSteps>
                ) : <p>暂无执行记录</p>}
              </ToolPanel>
            </aside>
          )}
        </>
      )}
    </div>
  );
}

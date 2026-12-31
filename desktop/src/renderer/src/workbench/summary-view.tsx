/// <reference types="vite/client" />
import { useMemo, useState, type ReactNode } from "react";
import type {
  LocalProject,
  LocalSnapshot,
  LocalTask,
} from "@best/desktop-sdk";
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  GitBranch,
  Image,
  MessageSquare,
  Plus,
  Search,
  Slice,
  Sparkles,
  TextCursorInput,
  Wrench,
} from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { statusLabels } from "@best/workspace/subagents";
import { DiffLineCounts } from "../review/diff";
import {
  sideChats,
  summarize,
  type SummaryAgent,
  type SummarySource,
} from "./summary-model";
import {
  agentTitle,
  displayResult,
  providerLabel,
  stageText,
} from "../agent/subagents";
import styles from "./summary-view.module.css";

export type SummaryActions = {
  onShowChanges?(recorded: boolean): void;
  onShowSide?(conversationId: string): void;
  onNewSide?(): void;
  onOpenSource?(path: string): void;
  branchName?: string;
  onAddSource?(): void;
};

type Props = {
  tasks: LocalTask[];
  snapshot: LocalSnapshot;
  project?: LocalProject;
  conversationId?: string;
  children: ReactNode;
} & SummaryActions;

const agentColors = [
  "var(--ev-avatar-1)",
  "var(--ev-avatar-2)",
  "var(--ev-avatar-3)",
  "var(--ev-avatar-4)",
  "var(--ev-avatar-5)",
  "var(--ev-avatar-6)",
  "var(--ev-avatar-7)",
  "var(--ev-avatar-8)",
];

const sourceIcons = {
  file: FileText,
  directory: Folder,
  selection: Slice,
  image: Image,
  text: TextCursorInput,
  search: Search,
  tool: Wrench,
  read: Sparkles,
} as const;

const sourceLabels: Record<SummarySource["kind"], string> = {
  file: "文件",
  directory: "目录",
  selection: "选区",
  image: "图片",
  text: "文本",
  search: "搜索",
  tool: "工具",
  read: "读取",
};

function cleanSideTitle(text: string): string {
  return Array.from(
    text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").replace(/\s+/g, " ").trim(),
  )
    .slice(0, 80)
    .join("")
    .trim();
}

function sideChatTitles(
  snapshot: LocalSnapshot,
  projectId: string | undefined,
  chats: { id: string; title: string }[],
): Map<string, string> {
  const firstPrompt = new Map<string, string>();
  for (const task of snapshot.tasks) {
    if (task.projectId !== projectId || task.compact) continue;
    const title = cleanSideTitle(task.prompt);
    if (!title) continue;
    const previous = firstPrompt.get(task.conversationId);
    if (!previous) firstPrompt.set(task.conversationId, title);
  }
  const titles = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const chat of chats) {
    const base = firstPrompt.get(chat.id) ?? cleanSideTitle(chat.title) ?? "";
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    titles.set(chat.id, count > 1 ? `${base || chat.title} · ${count}` : base || chat.title);
  }
  return titles;
}

function SectionTitle({
  title,
  onAdd,
  addLabel,
}: {
  title: string;
  onAdd?(): void;
  addLabel?: string;
}) {
  return (
    <div className={styles.head}>
      <h3>{title}</h3>
      {onAdd && (
        <IconButton
          type="button"
          aria-label={addLabel ?? title}
          title={addLabel}
          onClick={onAdd}
        >
          <Plus aria-hidden />
        </IconButton>
      )}
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className={styles.empty}>{children}</p>;
}

function Ellipsis({ text }: { text: string }) {
  return (
    <span className={styles.label} title={text}>
      {text}
    </span>
  );
}

function Changes({
  changes,
  project,
  branchName,
  onShowChanges,
}: {
  changes: ReturnType<typeof summarize>["changes"];
  project?: LocalProject;
  branchName?: string;
  onShowChanges?(recorded: boolean): void;
}) {
  const { files, additions, deletions, partial } = changes;
  if (!project) return <Empty>未选择项目</Empty>;
  const recorded = files > 0 || partial;
  const title = !recorded
    ? "本会话没有可统计的差异，可在项目变更中核对"
    : (partial
        ? "已记录的未撤销文件变更（部分已撤销或未记录）"
        : "本会话累计未撤销的文件变更") + (files > 0 ? `，共 ${files} 个文件` : "");
  const label = project?.authorized
    ? project.alias || project.name
    : "未授权目录";
  const content = (
    <>
      <GitBranch aria-hidden />
      <span className={styles.grow}>
        <Ellipsis
          text={
            branchName && project.authorized ? label + ' · ' + branchName : label
          }
        />
      </span>
      {!recorded ? (
        onShowChanges ? (
          <span className={styles.files}>查看项目变更</span>
        ) : (
          <span className={styles.files}>暂无变更记录</span>
        )
      ) : files > 0 && !partial ? (
        <DiffLineCounts additions={additions} deletions={deletions} />
      ) : (
        <span className={styles.files}>
          {partial ? "统计不完整" : "暂无更改"}
        </span>
      )}
    </>
  );
  if (!onShowChanges)
    return (
      <div className={styles.row} title={title}>
        {content}
      </div>
    );
  return (
    <Button variant="ghost"
      type="button"
      className={styles.row}
      title={recorded ? title + "，查看更改" : title}
      onClick={() => onShowChanges(recorded)}
    >
      {content}
      <ChevronRight aria-hidden />
    </Button>
  );
}

function SideList({
  snapshot,
  projectId,
  conversationId,
  onShowSide,
}: {
  snapshot: LocalSnapshot;
  projectId?: string;
  conversationId?: string;
  onShowSide?(id: string): void;
}) {
  const chats = sideChats(snapshot, projectId, conversationId);
  const titles = sideChatTitles(snapshot, projectId, chats);
  const [all, setAll] = useState(false);
  if (!chats.length) return <Empty>暂无侧边聊天</Empty>;
  const shown = all ? chats : chats.slice(0, 5);
  return (
    <>
      <ul className={styles.list}>
        {shown.map((chat) => {
          const title = titles.get(chat.id) ?? chat.title;
          return (
          <li key={chat.id}>
            {onShowSide ? (
              <Button variant="ghost"
                type="button"
                className={styles.row}
                title={title}
                onClick={() => onShowSide(chat.id)}
              >
                <MessageSquare aria-hidden />
                <Ellipsis text={title} />
              </Button>
            ) : (
              <div className={styles.row} title={title}>
                <MessageSquare aria-hidden />
                <Ellipsis text={title} />
              </div>
            )}
          </li>
          );
        })}
      </ul>
      {chats.length > 5 && (
        <Button variant="ghost"
          type="button"
          className={styles.more}
          onClick={() => setAll(!all)}
        >
          {all ? "收起" : `查看更多（${chats.length - 5}）`}
        </Button>
      )}
    </>
  );
}

function Agents({
  agents,
  authorized,
}: {
  agents: SummaryAgent[];
  authorized: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<string>();
  if (!agents.length) return <Empty>暂无子智能体</Empty>;
  const selected = detail ? agents.find((a) => a.id === detail) : undefined;
  if (selected)
    return (
      <AgentDetail
        agent={selected}
        authorized={authorized}
        onBack={() => setDetail(undefined)}
      />
    );
  const counts = {
    live: agents.filter((a) => a.state === "running" || a.state === "pending")
      .length,
    completed: agents.filter((a) => a.state === "completed").length,
    failed: agents.filter((a) => a.state === "failed").length,
    stopped: agents.filter(
      (a) => a.state === "cancelled" || a.state === "interrupted",
    ).length,
  };
  const summary = [
    counts.live && `${counts.live} 进行中`,
    counts.completed && `${counts.completed} 已完成`,
    counts.failed && `${counts.failed} 失败`,
    counts.stopped && `${counts.stopped} 已停止`,
  ].filter(Boolean);
  return (
    <>
      <Button variant="ghost"
        type="button"
        className={styles.row}
        aria-expanded={open}
        aria-label={`子智能体，${summary.join(" · ")}`}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.icons}>
          {agents.slice(0, 4).map((agent, index) => (
            <Bot
              key={agent.id}
              aria-hidden
              style={{ color: agentColors[index % agentColors.length] }}
            />
          ))}
        </span>
        <span className={styles.grow}>
          <span className={styles.summary}>{summary.join(" · ")}</span>
        </span>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </Button>
      {open && (
        <ul className={styles.list}>
          {agents.map((agent) => (
            <li key={agent.id}>
              <Button variant="ghost"
                type="button"
                className={styles.row}
                title={agentTitle(agent)}
                onClick={() => setDetail(agent.id)}
              >
                <span
                  className={styles.dot}
                  data-state={agent.state}
                  aria-hidden
                />
                <Ellipsis text={agentTitle(agent)} />
                <span className={styles.state}>
                  {statusLabels[agent.state]}
                </span>
                <ChevronRight aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AgentDetail({
  agent,
  authorized,
  onBack,
}: {
  agent: SummaryAgent;
  authorized: boolean;
  onBack(): void;
}) {
  const rows: [string, ReactNode][] = [
    ["状态", statusLabels[agent.state]],
  ];
  if (agent.model) rows.push(["模型", agent.model]);
  if (agent.provider) rows.push(["来源 Agent", providerLabel(agent.provider)]);
  const result = displayResult(agent);
  return (
    <div className={styles.detail}>
      <Button variant="ghost"
        type="button"
        className={styles.row}
        aria-label="返回子智能体列表"
        onClick={onBack}
      >
        <ArrowLeft aria-hidden />
        <Ellipsis text={agentTitle(agent)} />
      </Button>
      <dl className={styles.meta}>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {agent.stages.length > 0 && (
        <ol className={styles.stages}>
          {agent.stages.map((item, index) => (
            <li key={index}>
              <span className={styles.dot} data-state={item.state} aria-hidden />
              {item.label
                ? item.label
                : stageText(item.stage, item.state)}
            </li>
          ))}
        </ol>
      )}
      {!authorized && (
        <Empty>项目未授权，任务和结果已隐藏</Empty>
      )}
      {authorized && agent.task && (
        <div className={styles.block}>
          <h4>任务</h4>
          <pre>{agent.task}</pre>
        </div>
      )}
      {authorized && (
        <div className={styles.block}>
          <h4>结果</h4>
          <pre>
            {result
              ? result
              : agent.state === "completed"
                ? "此 Agent 未返回独立的结果文本。"
                : "暂无结果"}
          </pre>
        </div>
      )}
    </div>
  );
}

function Sources({
  sources,
  authorized,
  onOpenSource,
}: {
  sources: SummarySource[];
  authorized: boolean;
  onOpenSource?(path: string): void;
}) {
  const [all, setAll] = useState(false);
  if (!sources.length) return <Empty>暂无引用来源</Empty>;
  const shown = all ? sources : sources.slice(0, 3);
  const item = (source: SummarySource) => {
    const Icon = sourceIcons[source.kind];
    // Unauthorized directories never reveal their paths.
    const path = authorized ? source.path : undefined;
    const kindLabel =
      !path &&
      source.kind !== "text" &&
      source.kind !== "read" &&
      source.kind !== "search" &&
      source.kind !== "tool"
        ? sourceLabels[source.kind] + " · "
        : "";
    const label =
      source.label.split(/[\\/]/).filter(Boolean).at(-1) || source.label;
    const title = source.label;
    const showCount =
      source.count > 1 ||
      (source.count === 1 &&
        (source.kind === "tool" ||
          source.kind === "read" ||
          source.kind === "search"));
    const content = (
      <>
        <Icon aria-hidden />
        <Ellipsis text={kindLabel + label} />
        {showCount && (
          <span className={styles.count} aria-label={`${source.count} 次`}>
            ×{source.count}
          </span>
        )}
      </>
    );
    return path && onOpenSource ? (
      <Button variant="ghost"
        type="button"
        className={styles.row}
        title={title}
        onClick={() => onOpenSource(path)}
      >
        {content}
      </Button>
    ) : (
      <div className={styles.row} title={title}>
        {content}
      </div>
    );
  };
  return (
    <>
      <ul className={styles.list}>
        {shown.map((source) => (
          <li key={source.id}>{item(source)}</li>
        ))}
      </ul>
      {sources.length > 3 && (
        <Button variant="ghost"
          type="button"
          className={styles.more}
          onClick={() => setAll(!all)}
        >
          {all ? "收起" : `查看更多（${sources.length - 3}）`}
        </Button>
      )}
    </>
  );
}

export function ConversationSummary(props: Props) {
  const { tasks, snapshot, project, conversationId, children } = props;
  const authorized = !!project?.authorized;
  const summary = useMemo(() => summarize(tasks, authorized), [tasks, authorized]);
  return (
    <div className={styles.root}>
      <div className={styles.section}>
        <SectionTitle title="更改" />
        <Changes
          changes={summary.changes}
          project={project}
          branchName={props.branchName}
          onShowChanges={props.onShowChanges}
        />
      </div>
      <div className={styles.section}>
        <SectionTitle
          title="侧边聊天"
          onAdd={props.onNewSide}
          addLabel="新建侧边聊天"
        />
        <SideList
          snapshot={snapshot}
          projectId={project?.id}
          conversationId={conversationId}
          onShowSide={props.onShowSide}
        />
      </div>
      <div className={styles.section}>
        <SectionTitle title="子智能体" />
        <Agents agents={summary.agents} authorized={authorized} />
      </div>
      <div className={styles.section}>
        <SectionTitle
          title="来源"
          onAdd={props.onAddSource}
          addLabel="添加来源"
        />
        <Sources
          sources={summary.sources}
          authorized={authorized}
          onOpenSource={props.onOpenSource}
        />
      </div>
      <details className={styles.moreDetails}>
        <summary>会话详情</summary>
        {children}
      </details>
    </div>
  );
}

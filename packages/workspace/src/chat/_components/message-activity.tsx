import { useLayoutEffect, useRef } from "react";
import type { ChatActivity, ChatTodoList } from "@best/contracts";
import {
  Ban,
  Brain,
  Check,
  Circle,
  CircleDot,
  CircleAlert,
  CircleStop,
  FilePlus,
  FileText,
  FolderOpen,
  Globe,
  ListChecks,
  Monitor,
  Plug,
  Search,
  Terminal,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type { ActivityGroup, ActivityStep } from "../_lib/activity-groups";
import { activityDetails } from "./activity-details";
import { ChatActivityGroup, ChatActivityList } from "./chat-activity";
import { ReasoningSummary } from "./reasoning-summary";
import { SummaryMarkdown } from "./summary-markdown";
import styles from "./message-activity.module.css";

const stepIcons = {
  pending: Circle,
  running: Circle,
  completed: Check,
  failed: CircleAlert,
  denied: Ban,
  cancelled: CircleStop,
} satisfies Record<ChatActivity["status"], typeof Circle>;

// Only exact, public tool labels identify a file or browser operation.
function activityIcon(activity: ChatActivity): LucideIcon {
  switch (activity.kind) {
    case "terminal": return Terminal;
    case "reasoning-summary": return Brain;
    case "todo-list": return ListChecks;
    case "subagent": return Users;
    case "mcp":
      return (activity.service === "知识库" || activity.service === "文档库") &&
        activity.name === "searchDocuments" ? Search : Plug;
    case "tool":
      switch (activity.name) {
        case "列出会话文件": return FolderOpen;
        case "读取会话文件":
        case "读取技能":
        case "读取技能参考资料": return FileText;
        case "搜索会话文件": return Search;
        case "生成文件": return FilePlus;
        case "操作电脑": return Monitor;
        case "操作网页": return Globe;
        default: return Wrench;
      }
  }
}

const todoStates = {
  completed: [Check, "已完成"],
  in_progress: [CircleDot, "进行中"],
  pending: [Circle, "待处理"],
} as const;

function TodoSnapshot({ todos }: { todos: ChatTodoList }) {
  if (!todos.length) return null;
  return (
    <ol className={styles.todos} aria-label="任务清单" role="list">
      {todos.map(({ status, content }, index) => {
        const [Icon, label] = todoStates[status];
        return (
          <li key={index} data-todo-status={status}>
            <Icon aria-hidden size={13} />
            <bdi>{content}</bdi>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function TerminalOutput({ output }: { output: string }) {
  const area = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const node = area.current;
    if (!node) return;
    // Both new output and narrower wrapping can move the last line.
    const resize = new ResizeObserver(() => {
      if (node.clientHeight && follow.current)
        node.scrollTop = node.scrollHeight;
    });
    resize.observe(node);
    if (node.firstElementChild) resize.observe(node.firstElementChild);
    return () => resize.disconnect();
  }, []);

  return (
    <pre
      role="region"
      aria-label="终端输出"
      className={styles.output}
      ref={area}
      tabIndex={0}
      onScroll={({ currentTarget: node }) => {
        if (node.clientHeight)
          follow.current =
            node.scrollHeight - node.scrollTop - node.clientHeight < 2;
      }}
    >
      <span>{output}</span>
    </pre>
  );
}

function ActivityRow({ step }: { step: ActivityStep }) {
  const { activity } = step;
  const line = activityDetails(activity);
  const Icon = stepIcons[activity.status];
  return (
    <li
      className={styles.step}
      data-activity-step=""
      data-status={step.awaitingApproval ? "pending" : activity.status}
    >
      <Icon aria-hidden className={styles.mark} />
      <bdi className={styles.title} data-activity-label="">
        {step.label}
      </bdi>
      {line.duration && (
        <span className={styles.time} data-activity-duration="">
          {line.duration}
        </span>
      )}
      <div className={styles.details}>
        {"source" in line && (activity.kind === "mcp" || !step.label.includes(line.title)) && (
          <p className={styles.source} data-activity-source="">
            <bdi>{line.source}</bdi> · <bdi>{line.title}</bdi>
          </p>
        )}
        {activity.kind === "reasoning-summary" && (
          <SummaryMarkdown text={activity.summary} streaming={activity.status === "running"} />
        )}
        {activity.kind === "todo-list" && activity.status === "completed" && activity.todos && (
          <TodoSnapshot todos={activity.todos} />
        )}
        {"input" in line && (line.input || line.result) && (
          <div className={styles.facts}>
            {line.input && <span>{line.input}</span>}
            {line.result && <span>{line.result}</span>}
          </div>
        )}
        {activity.kind === "terminal" && (
          <>
            {activity.output && <TerminalOutput output={activity.output} />}
            <div className={styles.facts}>
              {activity.exitCode !== undefined && (
                <span>退出码 {activity.exitCode}</span>
              )}
              {activity.truncated && <span>输出已截断</span>}
              {!activity.output &&
                activity.exitCode === undefined &&
                !line.error &&
                "暂无输出"}
            </div>
          </>
        )}
        {line.error && <p className={styles.error}>{line.error}</p>}
      </div>
    </li>
  );
}

export function MessageActivity({ group, motion = true }: { group: ActivityGroup; motion?: boolean }) {
  const summaries = group.steps.flatMap(({ activity }) =>
    activity.kind === "reasoning-summary" ? [activity] : [],
  );
  if (summaries.length && summaries.length === group.steps.length && !summaries.some(s => s.error)) {
    const running = group.status === "running" || group.status === "pending";
    return (
      <ReasoningSummary
        motion={motion}
        segments={summaries.map(s => s.summary)}
        phase={running ? "running" : group.status === "completed" ? "completed" : "interrupted"}
        durationMs={summaries.length === 1 ? summaries[0].durationMs : undefined}
      />
    );
  }
  return (
    <ChatActivityGroup
      motion={motion}
      command={group.steps.every((step) => step.activity.kind === "terminal")}
      steps={group.steps.map((step) => ({
        icon: activityIcon(step.activity),
        label: step.actionLabel ?? step.label,
        statusLabel: step.label,
        state: step.awaitingApproval ? "pending" : step.activity.status,
        awaitingApproval: step.awaitingApproval,
      }))}
    >
      <ChatActivityList>
        {group.steps.map((step) => (
          <ActivityRow key={step.id} step={step} />
        ))}
      </ChatActivityList>
    </ChatActivityGroup>
  );
}

/// <reference types="vite/client" />
import { useState, type ReactNode } from "react";
import type { LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import {
  Activity,
  ChartNoAxesColumn,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CornerDownRight,
  Folder,
  LockKeyhole,
  MessageSquare,
} from "lucide-react";
import { AgentIcon } from "../agent/management/agent-icon";
import { taskStatusLabel } from "../agent/transcript";
import { selectedAgentId } from "../agent/selection";
import { useModelLabels } from "../agent/chat-model-picker";
import { contextReading } from "../agent/context-usage";
import { compactedLabel } from "../agent/compaction";
import { Button } from "@best/ui/button";
import { PanelFacts, PanelSteps, ToolPanel } from "@best/workspace/tool-panel";
import { ContextUsageStats } from "@best/workspace/context";
import { actionIcons, stepStates } from "../agent/activity";
import { actionLabels, transcriptBlocks } from "../agent/activity-groups";
import type { ChatTab } from "./tabs";
import {
  agentLabel,
  modelLabel as historyModelLabel,
} from "../agent/engine-options";
import styles from "./local-inspector.module.css";
import { ConversationSummary, type SummaryActions } from "./summary-view";

type Props = SummaryActions & {
  view: "info" | "progress";
  snapshot: LocalSnapshot;
  current: ChatTab;
  project?: LocalProject;
  models?: readonly { id: string; name: string; isDefault?: boolean }[];
  agentName?: string;
};

const timestamp = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function Status({ task }: { task: LocalTask }) {
  return (
    <span className={styles.status} data-status={task.status}>
      {taskStatusLabel(task)}
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

function Information({
  tasks,
  snapshot,
  project,
  current,
  agentName,
  modelLabel,
}: Props & { tasks: LocalTask[]; modelLabel(id: string): string }) {
  const latest = tasks.at(-1);
  const status =
    tasks.find(
      (task) => task.status === "running" || task.status === "waiting",
    ) ?? latest;
  // The thread's current agent is the selected one, falling back to the latest
  // turn that names an agent; a retired first turn only stays read-only.
  const picked = current.kind === "local" ? current.agentId : undefined;
  const agentId =
    current.kind === "local"
      ? current.conversationId
        ? selectedAgentId(snapshot, current.conversationId)
        : current.agentId
      : undefined;
  const retired = agentId === "best-local";
  const agent = snapshot.agents.find((item) => item.id === agentId);
  const labels = useModelLabels();
  const held = agentId && labels?.get(agentId);
  const parent = snapshot.projects.find(
    (item) => item.id === project?.parentProjectId,
  );
  const historyOnly = retired || (!agent && !!latest);
  const agentTasks =
    agentId === undefined
      ? []
      : tasks.filter((task) => task.agentId === agentId);
  const recent = agentTasks.findLast(
    (task) =>
      !task.compact && task.events.some((event) => event.kind === "progress"),
  );
  // Only a model chosen for the current agent belongs to the next turn; a
  // model carried from another agent is ignored.
  const ownModel =
    current.kind === "local" &&
    picked === agentId &&
    current.modelId &&
    (agent === undefined ||
      agent.models.length === 0 ||
      held?.names.has(current.modelId) ||
      agent.models.some((item) => item.id === current.modelId))
      ? current.modelId
      : undefined;
  const lastModel = agentTasks.findLast(
    (task) =>
      !task.compact &&
      task.status !== "cancelled" &&
      task.status !== "interrupted",
  )?.modelId;
  const nextModel = historyOnly
    ? undefined
    : (ownModel ??
      lastModel ??
      held?.defaultId ??
      agent?.defaultModelId ??
      (agent ? "default" : undefined));
  const reading = contextReading(agentTasks, nextModel);
  return (
    <>
      <section className={styles.group}>
        <h3>
          <Folder aria-hidden />
          项目
        </h3>
        <PanelFacts>
          <Field label="名称">
            <bdi>{project?.alias || project?.name || "未选择"}</bdi>
          </Field>
          {project && (
            <>
              <Field label="类型">
                {project.isLinkedWorktree
                  ? "独立工作树"
                  : project.kind === "worktree"
                    ? "Git 仓库"
                    : "文件夹"}
              </Field>
              {parent && (
                <Field label="所属仓库">
                  <bdi>{parent.alias || parent.name}</bdi>
                </Field>
              )}
              <Field label="目录授权">
                {project.authorized ? "已授权" : "未授权"}
              </Field>
            </>
          )}
        </PanelFacts>
      </section>
      <section className={styles.group}>
        <h3>
          <MessageSquare aria-hidden />
          对话
        </h3>
        <PanelFacts>
          <Field label="Agent">
            {agentId && <AgentIcon agent={agentId} size={14} />}
            <bdi>
              {agentId
                ? agentLabel(agentId, agentName || agent?.name)
                : "未选择"}
            </bdi>
          </Field>
          {recent && (
            <Field label="最近模型">
              <bdi>{modelLabel(recent.modelId)}</bdi>
            </Field>
          )}
          {!historyOnly && (!recent || nextModel !== recent.modelId) && (
            <Field label="下一轮模型">
              <bdi>{nextModel ? modelLabel(nextModel) : "未选择"}</bdi>
            </Field>
          )}
          <Field label="状态">
            {status ? <Status task={status} /> : "未开始"}
          </Field>
          <Field label="任务数">{tasks.length}</Field>
          {latest && (
            <>
              <Field label="创建时间">
                {timestamp.format(tasks[0].createdAt)}
              </Field>
              {tasks.length > 1 && (
                <Field label="最近提交">
                  {timestamp.format(latest.createdAt)}
                </Field>
              )}
            </>
          )}
        </PanelFacts>
      </section>
      {agent && !retired && (
        <section className={styles.group}>
          <h3>
            <ChartNoAxesColumn aria-hidden />
            Token 用量
          </h3>
          <ContextUsageStats {...reading} />
        </section>
      )}
    </>
  );
}

// Tool names, arguments, output and error bodies may contain private content.
// Render only the event category or a known status, never arbitrary event text.
function progressRows(task: LocalTask) {
  const rows: { seq: number; icon: typeof Activity; label: string; state?: keyof typeof stepStates }[] = [];
  for (const block of transcriptBlocks(task)) {
    if (block.kind === "activity") {
      for (const { seq, action, state, title } of block.steps) {
        const measured =
          action === "compact" && state === "completed"
            ? compactedLabel(title)
            : undefined;
        const label = measured ??
          (actionLabels[action] + (state ? " · " + stepStates[state] : ""));
        rows.push({ seq, icon: actionIcons[action], label, state });
      }
    } else if (block.kind === "answer") {
      rows.push({ seq: block.seq, icon: MessageSquare, label: "生成回复" });
    } else if (block.kind === "steer") {
      rows.push({
        seq: block.seq,
        icon: CornerDownRight,
        label: "收到补充指令",
      });
    } else {
      rows.push({ seq: block.seq, icon: CircleAlert, label: "任务未完成" });
    }
  }
  return rows;
}

function Round({
  task,
  round,
  latest,
  model,
}: {
  task: LocalTask;
  round: number;
  latest: boolean;
  model: string;
}) {
  const [manual, setManual] = useState<boolean>();
  const expanded = manual ?? latest;
  const rows = expanded ? progressRows(task) : [];
  return (
    <section className={styles.round}>
      <Button
        type="button"
        variant="ghost"
        aria-expanded={expanded}
        onClick={() => setManual(!expanded)}
      >
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        <strong>{task.compact ? "压缩上下文" : "第 " + round + " 轮"}</strong>
        <Status task={task} />
      </Button>
      <p className={styles.meta}>
        <time>{timestamp.format(task.createdAt)}</time>
        {!task.compact && <bdi>{model}</bdi>}
      </p>
      {expanded && (
        <PanelSteps>
          {rows.map(({ seq, icon: Icon, label, state }) => (
            <li key={seq} data-state={state}>
              <Icon aria-hidden />
              {label}
            </li>
          ))}
          {task.status === "waiting" && (
            <li data-state="waiting">
              <LockKeyhole aria-hidden />
              等待操作确认
            </li>
          )}
          {!rows.length && task.status !== "waiting" && (
            <li>
              <Activity aria-hidden />
              {task.status === "scheduled" && task.scheduledAt
                ? "预约于 " + timestamp.format(task.scheduledAt)
                : task.status === "queued"
                  ? "等待前一轮结束"
                  : task.status === "running"
                    ? "正在处理"
                    : "暂无执行步骤"}
            </li>
          )}
        </PanelSteps>
      )}
    </section>
  );
}

function progress(tasks: LocalTask[], modelLabel: (task: LocalTask) => string) {
  if (!tasks.length)
    return (
      <p className={styles.empty}>发送第一条消息后，这里会显示执行步骤。</p>
    );
  let round = 0;
  const rows = [];
  for (const task of tasks) {
    if (!task.compact) round++;
    rows.push(
      <Round
        key={task.id}
        task={task}
        round={round}
        latest={task === tasks.at(-1)}
        model={modelLabel(task)}
      />,
    );
  }
  return rows.reverse();
}

export function LocalInspector(props: Props) {
  const { current, project, snapshot, view } = props;
  const labels = useModelLabels();
  const local = current.kind === "local";
  const projectId = local ? (current.projectId ?? project?.id) : undefined;
  const selected = snapshot.projects.find((item) => item.id === projectId);
  const tasks = snapshot.tasks.filter(
    (task) =>
      task.projectId === projectId &&
      task.conversationId === current.conversationId,
  );
  const missing =
    !local ||
    (current.conversationId &&
      (!selected || (!tasks.length && !snapshot.branches?.some((b) => b.id === current.conversationId && b.projectId === projectId))));
  const agentId =
    current.kind === "local"
      ? current.conversationId
        ? selectedAgentId(snapshot, current.conversationId)
        : current.agentId
      : undefined;
  const modelsFor = (owner: LocalTask["agentId"] | undefined) =>
    owner === undefined
      ? props.models
      : snapshot.agents.find((agent) => agent.id === owner)?.models;
  const labelFor = (owner: LocalTask["agentId"] | undefined) => (id: string) =>
    historyModelLabel(owner, id, modelsFor(owner), labels);
  const taskModelLabel = (task: LocalTask) =>
    labelFor(task.agentId)(task.modelId);
  return (
    <ToolPanel
      key={JSON.stringify([
        snapshot.userId,
        projectId,
        current.conversationId ?? current.draftId,
        view,
      ])}
      label={view === "info" ? "摘要" : "执行进度"}
      className={styles.root}
    >
      {missing ? (
        <p className={styles.empty}>请选择本机会话。</p>
      ) : (
        <>
          {selected && !selected.authorized && (
            <p className={styles.note}>
              <LockKeyhole aria-hidden />
              仅可查看历史，继续执行需重新授权。
            </p>
          )}
          {view === "info" ? (
            <ConversationSummary
              {...props}
              tasks={tasks}
              project={selected}
              conversationId={current.conversationId}
            >
              <Information
                {...props}
                project={selected}
                tasks={tasks}
                modelLabel={labelFor(agentId)}
              />
            </ConversationSummary>
          ) : (
            progress(tasks, taskModelLabel)
          )}
        </>
      )}
    </ToolPanel>
  );
}

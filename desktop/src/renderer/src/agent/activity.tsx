/// <reference types="vite/client" />
import { useId, useState, type ReactNode } from "react";
import type { LocalTask } from "@best/desktop-sdk";
import { Button } from "@best/ui/button";
import {
  ChatActivityGroup,
  ChatActivityList,
  ChatActivityRepeat,
  activityStateLabels as stepStates,
} from "@best/workspace/chat-activity";
import { ReasoningSummary } from "@best/workspace";
import {
  Brain,
  ChevronRight,
  CircleAlert,
  FileDiff,
  FileText,
  FolderOpen,
  Minimize2,
  MessageCircleQuestion,
  MessageSquare,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { display } from "../review/review";
import { actionLabels, groupSteps, isCommand, type ExecutionStep, type StepSeries } from "./activity-groups";
import { compactedLabel, compactionState, isCompaction } from "./compaction";
import styles from "./activity.module.css";

export const actionIcons = {
  read: FileText,
  search: Search,
  list: FolderOpen,
  command: Terminal,
  edit: FileDiff,
  tool: Wrench,
  compact: Minimize2,
  diff: FileDiff,
  summary: Brain,
  background: MessageSquare,
};

export { stepStates };

function Step({ item, ordinal, holdOpen }: { item: ExecutionStep; ordinal?: number; holdOpen(): void }) {
  const { action, state, title, output, note, command } = item;
  const Icon = actionIcons[action];
  const heading = display(
    (action === "edit" ? title.replace(/^准备写入 /, "写入 ") : title) ||
      actionLabels[action],
  );
  const line = (
    <>
      <span className={styles.title} data-command={command}>
        {heading}
      </span>
      {state && <span className={styles.state}>{stepStates[state]}</span>}
    </>
  );
  return (
    <li className={styles.row} data-kind={action} data-state={state}>
      {ordinal ? <span className={styles.ordinal}>第 {ordinal} 步</span> : <Icon aria-hidden />}
      <div>
        {output ? (
          <details
            onToggle={(event) => {
              if (event.currentTarget.open) holdOpen();
            }}
          >
            <summary>
              {line}
              <ChevronRight aria-hidden />
            </summary>
            <pre
              tabIndex={0}
              aria-label={action === "diff" ? "文件差异" : "命令输出"}
            >
              {display(output)}
            </pre>
          </details>
        ) : (
          <div className={styles.line}>{line}</div>
        )}
        {note && <small>{display(note)}</small>}
      </div>
    </li>
  );
}

function RepeatedStep({ series, holdOpen }: { series: StepSeries; holdOpen(): void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { entries, label } = series;
  const action = entries[0].step.action;
  const Icon = actionIcons[action];
  const title = display(label);
  return (
    <li className={styles.repeat}>
      <Button
        variant="ghost"
        data-step-group={action}
        className={styles.series}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (!open) holdOpen();
          setOpen(!open);
        }}
      >
        <Icon aria-hidden />
        <bdi title={title}>{title}</bdi>
        <span>· {entries.length} 次</span>
        <ChatActivityRepeat states={entries.map(({ step }) => step.state ?? "unknown")} />
        <ChevronRight aria-hidden />
      </Button>
      <ol id={id} className={styles.details} hidden={!open}>
        {open && entries.map(({ step, ordinal }) => (
          <Step key={step.seq} item={step} ordinal={ordinal} holdOpen={holdOpen} />
        ))}
      </ol>
    </li>
  );
}

// Adapted from Orca NativeChatCompactionRow (MIT, desktop/third-party/orca-LICENSE.txt).
// Keep the provider's boundary visible even when ordinary tool calls collapse.
function CompactionRow({
  state,
  text,
  detail,
}: {
  state: ExecutionStep["state"];
  text?: string;
  detail?: string;
}) {
  const label = {
    completed: compactedLabel(text ?? "") ?? "上下文已压缩",
    running: "正在压缩上下文…",
    pending: "等待压缩上下文",
    cancelled: "已取消压缩",
    failed: "压缩失败",
    interrupted: "压缩已中断",
  }[state ?? "interrupted"];
  const Icon = state === "failed" ? CircleAlert : Minimize2;
  return (
    <div className={styles.compaction} data-state={state} role="status">
      <Icon aria-hidden size={13} />
      <span>
        {label}
        {detail && detail !== label && <small>{display(detail)}</small>}
      </span>
    </div>
  );
}

export function CompactionTurn({ task }: { task: LocalTask }) {
  const event = task.events.findLast(isCompaction);
  const state = compactionState(task);
  const detail =
    state === "failed"
      ? task.events.findLast((row) => row.kind === "error")?.text
      : undefined;
  return (
    <article data-turn-id={task.id}>
      <CompactionRow state={state} text={event?.text} detail={detail} />
    </article>
  );
}

type GroupProps = {
  steps: ExecutionStep[];
  completed: boolean;
  motion: boolean;
  waiting: boolean;
  question?: ExecutionStep;
  latestCommand?: number;
};

type ActivityProps = {
  steps: ExecutionStep[];
  status: LocalTask["status"];
  asking?: boolean;
  active: boolean;
  authorized: boolean;
  current?: ExecutionStep;
  latestCommand?: number;
  tailSeq?: number;
  compactRows?: boolean;
};

function SummaryGroup({ steps, status, active, tailSeq, current }: Pick<ActivityProps, "steps" | "status" | "active" | "tailSeq" | "current">) {
  const latest = steps.at(-1)!;
  const running = status === "running" && (
    steps.some(s => s.state === "running" || s.state === "pending") ||
    (latest.state === undefined && latest.seq === tailSeq)
  );
  const interrupted = steps.some(s =>
    s.state === "failed" || s.state === "interrupted" || s.state === "cancelled",
  );
  // Adjacent items may overlap. Measure the span once, never the age of the task.
  const starts = steps.flatMap(s => s.startedAt === undefined ? [] : [s.startedAt]);
  const ends = steps.flatMap(s => s.finishedAt === undefined ? [] : [s.finishedAt]);
  const start = starts.length === steps.length ? Math.min(...starts) : undefined;
  const duration = start !== undefined && ends.length === steps.length
    ? Math.max(...ends) - start : undefined;
  return (
    <ReasoningSummary
      active={active}
      motion={!!current && steps.includes(current)}
      phase={running ? "running" : interrupted ? "interrupted" : "completed"}
      startedAt={start}
      durationMs={duration}
      segments={steps.map(item => display(item.title))}
    />
  );
}

export function ActivityGroup({
  steps,
  status,
  asking,
  active,
  authorized,
  current,
  latestCommand,
  tailSeq,
  compactRows,
}: ActivityProps) {
  const completed = status === "completed";
  const groups: ReactNode[] = [];
  // Split only at real boundaries. Tool controls keep their own stable keys,
  // and translation never receives the command, output or a following reply.
  for (let start = 0; start < steps.length;) {
    const step = steps[start];
    if (step.action === "background") {
      groups.push(
        <div key={step.seq} className={styles.wake} role="status" data-wake={step.state}>
          <MessageSquare aria-hidden size={13} />
          {step.state === "pending" ? "等待后台回复" :
            step.state === "running" ? "正在接收后台回复" :
              step.state === "completed" ? "后台回复" : "后台回复已中断"}
        </div>,
      );
      start++;
      continue;
    }
    if (compactRows && step.action === "compact") {
      groups.push(
        <CompactionRow key={step.seq} state={step.state} text={step.title} />,
      );
      start++;
      continue;
    }
    const summary = step.action === "summary";
    let end = start + 1;
    while (
      end < steps.length &&
      steps[end].action !== "background" &&
      (steps[end].action === "summary") === summary &&
      !(compactRows && steps[end].action === "compact")
    ) end++;
    const rows = steps.slice(start, end);
    if (summary) {
      if (authorized) groups.push(
        <SummaryGroup
          key={step.seq}
          steps={rows}
          active={active}
          current={current}
          status={status}
          tailSeq={tailSeq}
        />,
      );
    } else {
      groups.push(
        <ToolGroup
          key={step.seq}
          steps={rows}
          completed={completed}
          motion={active && status === "running" && !!current && rows.includes(current)}
          waiting={!asking && status === "waiting" && !!current && rows.includes(current)}
          question={asking && current && rows.includes(current) ? current : undefined}
          latestCommand={authorized ? latestCommand : undefined}
        />,
      );
    }
    start = end;
  }
  return groups;
}

function ToolGroup({ steps, completed, motion, waiting, question, latestCommand }: GroupProps) {
  const command = steps.findLast(isCommand);
  const calls = steps.filter((step) => step.action !== "diff");
  return (
    <ChatActivityGroup
      motion={motion}
      waiting={waiting}
      steps={calls.length
        ? calls.map(item => item === question
          ? { state: "pending", label: "向你提问", statusLabel: "向你提问", icon: MessageCircleQuestion }
          : { state: item.state ?? "unknown", label: actionLabels[item.action], icon: actionIcons[item.action] })
        : [{ state: "unknown", label: actionLabels.diff, icon: actionIcons.diff }]}
      command={!!command}
      commandPreview={command && command.seq === latestCommand
        ? display(command.title.trim().replace(/\s+/g, " "))
        : undefined}
      defaultOpen={question ? false : !command && !completed ? true : undefined}
    >
      {(holdOpen) => (
        <ChatActivityList>
          {groupSteps(steps).map((series) => {
            const first = series.entries[0].step;
            return series.entries.length === 1
              ? <Step key={first.seq} item={first === question ? { ...first, state: "pending" } : first} holdOpen={holdOpen} />
              : <RepeatedStep key={first.seq} series={series} holdOpen={holdOpen} />;
          })}
        </ChatActivityList>
      )}
    </ChatActivityGroup>
  );
}

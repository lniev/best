/// <reference types="vite/client" />
import { useId, useState, type ReactNode } from "react";
import type { LocalTask } from "@best/desktop-sdk";
import { ReasoningSummary } from "@best/workspace";
import {
  Brain,
  ChevronRight,
  CircleAlert,
  FileDiff,
  FileText,
  FolderOpen,
  LoaderCircle,
  Minimize2,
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
};

export const stepStates = {
  pending: "等待中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};

function heading(steps: ExecutionStep[]) {
  const calls = steps.filter(
    ({ action }) => action !== "summary" && action !== "diff",
  );
  const active =
    calls.findLast((s) => s.state === "running") ??
    calls.find((s) => s.state === "pending");
  const failed = calls.filter((s) => s.state === "failed").length;
  const stopped = calls.find(
    (s) => s.state === "cancelled" || s.state === "interrupted",
  )?.state;
  let label;
  if (active) {
    label =
      (active.state === "running" ? "正在" : "等待") +
      actionLabels[active.action];
    if (calls.length > 1) label += " · 共 " + calls.length + " 步";
  } else if (calls.length === 1 && (failed || stopped)) {
    label =
      actionLabels[calls[0].action] + (stopped ? stepStates[stopped] : "失败");
  } else if (failed) {
    label = calls.length + " 个步骤，" + failed + " 个失败";
  } else if (stopped) {
    label = calls.length + " 个步骤，" + stepStates[stopped];
  } else if (!calls.length) {
    label = [...new Set(steps.map((s) => actionLabels[s.action]))].join("与");
  } else if (calls.length === 1) {
    const call = calls[0];
    label =
      (call.state === "completed" ? "已" : "") + actionLabels[call.action];
  } else {
    const actions = [...new Set(calls.map((s) => actionLabels[s.action]))];
    label =
      (calls.every((s) => s.state === "completed") ? "已完成 " : "") +
      calls.length +
      " 个步骤";
    label += " · " + actions.slice(0, 3).join("、") + (actions.length > 3 ? "等" : "");
  }
  return { label, active, problem: !!(failed || stopped) };
}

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
  const failed = entries.filter(({ step }) => step.state === "failed").length;
  const state = entries.find(({ step }) => step.state === "running")?.step.state ??
    entries.find(({ step }) => step.state === "pending")?.step.state ??
    entries.find(({ step }) => step.state && step.state !== "completed")?.step.state ??
    (entries.every(({ step }) => step.state === "completed") ? "completed" : undefined);
  const title = display(label);
  return (
    <li>
      <button
        type="button"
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
        {!!failed && <span data-state="failed">{failed} 次失败</span>}
        {state && state !== "failed" && (!failed || state === "running" || state === "pending") &&
          <span data-state={state}>{stepStates[state]}</span>}
        <ChevronRight aria-hidden />
      </button>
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
  latestCommand?: number;
};

type ActivityProps = {
  steps: ExecutionStep[];
  status: LocalTask["status"];
  active: boolean;
  authorized: boolean;
  latestCommand?: number;
  tailSeq?: number;
  compactRows?: boolean;
};

function SummaryGroup({ steps, status, active, tailSeq }: Pick<ActivityProps, "steps" | "status" | "active" | "tailSeq">) {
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
  active,
  authorized,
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
          latestCommand={authorized ? latestCommand : undefined}
        />,
      );
    }
    start = end;
  }
  return groups;
}

function ToolGroup({ steps, completed, latestCommand }: GroupProps) {
  const [manual, setManual] = useState<boolean>();
  const holdOpen = () => setManual(true);
  const id = useId();
  const { label, active, problem } = heading(steps);
  const command = steps.findLast(isCommand);
  const open = manual ?? (!command && (!completed || problem));
  const preview = !open && command && command.seq === latestCommand
    ? display(command.title.trim().replace(/\s+/g, " "))
    : undefined;
  return (
    <section
      className={styles.group}
      data-activity-group=""
      data-problem={problem}
    >
      <button
        type="button"
        className={styles.toggle}
        data-activity-trigger=""
        aria-label={"执行过程，" + label + (preview ? "，" + preview : "")}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setManual(!open)}
      >
        {active ? (
          <LoaderCircle aria-hidden className={styles.spinner} />
        ) : (
          problem ? <CircleAlert aria-hidden /> : command && <Terminal aria-hidden />
        )}
        <span>{label}</span>
        {preview && <code className={styles.latest} data-latest-command="">{preview}</code>}
        <ChevronRight aria-hidden />
      </button>
      <ol id={id} className={styles.steps} hidden={!open}>
        {open &&
          groupSteps(steps).map((series) => {
            const first = series.entries[0].step;
            return series.entries.length === 1
              ? <Step key={first.seq} item={first} holdOpen={holdOpen} />
              : <RepeatedStep key={first.seq} series={series} holdOpen={holdOpen} />;
          })}
      </ol>
    </section>
  );
}

/// <reference types="vite/client" />
import { useId, useState, type ReactNode } from "react";
import type { LocalTask } from "@best/desktop-sdk";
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
import { actionLabels, type ExecutionStep } from "./activity-groups";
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
    label +=
      " · " + actions.slice(0, 2).join("、") + (actions.length > 2 ? "等" : "");
  }
  return { label, active, problem: !!(failed || stopped) };
}

function Step({ item, holdOpen }: { item: ExecutionStep; holdOpen(): void }) {
  const { action, state, title, output, note, command } = item;
  const Icon = actionIcons[action];
  const summary = action === "summary";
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
      <Icon aria-hidden />
      <div>
        {summary ? (
          <p>{display(title)}</p>
        ) : output ? (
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
};

export function ActivityGroup({
  steps,
  completed,
  compactRows,
}: GroupProps & { compactRows?: boolean }) {
  if (!compactRows || !steps.some((item) => item.action === "compact"))
    return <ToolGroup steps={steps} completed={completed} />;
  const groups: ReactNode[] = [];
  let start = 0;
  for (const [index, step] of steps.entries()) {
    if (step.action !== "compact") continue;
    if (index > start)
      groups.push(
        <ToolGroup
          key={steps[start].seq}
          steps={steps.slice(start, index)}
          completed={completed}
        />,
      );
    groups.push(
      <CompactionRow key={step.seq} state={step.state} text={step.title} />,
    );
    start = index + 1;
  }
  if (start < steps.length)
    groups.push(
      <ToolGroup
        key={steps[start].seq}
        steps={steps.slice(start)}
        completed={completed}
      />,
    );
  return groups;
}

function ToolGroup({ steps, completed }: GroupProps) {
  const [manual, setManual] = useState<boolean>();
  const id = useId();
  const { label, active, problem } = heading(steps);
  const open = manual ?? (!completed || problem);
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
        aria-label={"执行过程，" + label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setManual(!open)}
      >
        {active ? (
          <LoaderCircle aria-hidden className={styles.spinner} />
        ) : (
          problem && <CircleAlert aria-hidden />
        )}
        <span>{label}</span>
        <ChevronRight aria-hidden />
      </button>
      <ol id={id} className={styles.steps} hidden={!open}>
        {open &&
          steps.map((item) => (
            <Step key={item.seq} item={item} holdOpen={() => setManual(true)} />
          ))}
      </ol>
    </section>
  );
}

/// <reference types="vite/client" />
import { useId, useState } from "react";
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

export function ActivityGroup({
  steps,
  completed,
}: {
  steps: ExecutionStep[];
  completed: boolean;
}) {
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

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import { Button } from "@best/ui/button";
import { ChevronRight, CircleAlert, LoaderCircle, Terminal } from "lucide-react";
import styles from "./chat-activity.module.css";

export const activityStateLabels = {
  completed: "已完成",
  failed: "失败",
  running: "执行中",
  pending: "等待中",
  denied: "已拒绝",
  cancelled: "已取消",
  interrupted: "已中断",
  unknown: "状态未知",
};

type State = keyof typeof activityStateLabels;
type Activity = {
  state: State;
  label: string;
  /** A public, already localized description, e.g. a pending approval. */
  statusLabel?: string;
  awaitingApproval?: boolean;
};

// Count calls before any host-specific grouping of repeated targets.
function outcomes(states: readonly State[], unit: "步" | "次") {
  const counts = new Map<State, number>();
  for (const state of states) counts.set(state, (counts.get(state) ?? 0) + 1);
  return (Object.keys(activityStateLabels) as State[]).flatMap((state) => {
    const count = counts.get(state);
    if (!count) return [];
    const text = state === "completed"
      ? `已完成 ${count} ${unit}`
      : `${count} ${unit}${activityStateLabels[state]}`;
    return [{ state, text }];
  });
}

function Outcomes({ labels }: { labels: ReturnType<typeof outcomes> }) {
  return (
    <span className={styles.outcomes}>
      {labels.map(({ state, text }, index) => (
        <span key={state}>
          <span data-state={state}>{text}</span>{index < labels.length - 1 && "，"}
        </span>
      ))}
    </span>
  );
}

export function ChatActivityRepeat({ states }: { states: readonly State[] }) {
  const labels = outcomes(states, "次");
  return labels.length === 1
    ? <span data-state={states[0]}>{activityStateLabels[states[0]]}</span>
    : <Outcomes labels={labels} />;
}

function describe(step: Activity) {
  if (step.statusLabel) return step.statusLabel;
  switch (step.state) {
    case "running": return "正在" + step.label;
    case "pending": return "等待" + step.label;
    case "completed": return "已" + step.label;
    case "unknown": return step.label;
    default: return step.label + activityStateLabels[step.state];
  }
}

function heading(steps: readonly Activity[]) {
  const active = steps.find((s) => s.awaitingApproval) ??
    steps.findLast((s) => s.state === "running") ??
    steps.find((s) => s.state === "pending");
  const problem = steps.find((s) =>
    s.state === "failed" || s.state === "cancelled" ||
    s.state === "interrupted" || s.state === "denied",
  );
  const failed = steps.every((s) => s.state === "failed");
  const status = active?.awaitingApproval ? "pending" :
    active?.state ?? problem?.state ??
    (steps.some((s) => s.state === "unknown") ? "unknown" : "completed");
  let label = "";
  const counts = steps.length > 1 && problem
    ? outcomes(steps.map((s) => s.state), "步")
    : undefined;
  if (active) {
    label = describe(active);
    if (steps.length > 1 && !counts) label += ` · 共 ${steps.length} 步`;
  } else if (steps.length === 1) {
    label = describe(steps[0]);
  } else if (!counts) {
    const names = [...new Set(steps.map((s) => s.label))];
    const actions = names.slice(0, 3).join("、") + (names.length > 3 ? "等" : "");
    label = `${status === "completed" ? "已完成 " : ""}${steps.length} 个步骤 · ${actions}`;
  }
  return { status, label, counts, failed };
}

type RenderDetails = (holdOpen: () => void) => ReactNode;

// Let Collapsible finish moving focus before lazy host details are unmounted.
function DeferredDetails({ render, holdOpen }: { render: RenderDetails; holdOpen(): void }) {
  return render(holdOpen);
}

type ChatActivityGroupProps = {
  steps: readonly Activity[];
  defaultOpen?: boolean;
  command?: boolean;
  commandPreview?: string;
  /** A render function defers expensive output until first opened. */
  children: ReactNode | RenderDetails;
};

export function ChatActivityGroup({
  steps,
  defaultOpen,
  command,
  commandPreview,
  children,
}: ChatActivityGroupProps) {
  const [manualOpen, setManualOpen] = useState<boolean>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { status, label, counts, failed } = heading(steps);
  const open = manualOpen ?? defaultOpen ??
    (!command && status !== "completed" && status !== "unknown");
  const preview = !open && commandPreview;
  const title = [label, counts?.map((item) => item.text).join("，"), preview]
    .filter(Boolean).join("，");

  useLayoutEffect(() => {
    if (!open && panel.current?.contains(document.activeElement)) {
      trigger.current?.focus({ preventScroll: true });
    }
  }, [open]);

  if (!steps.length) return null;
  return (
    <Collapsible.Root
      className={styles.group}
      data-activity-group=""
      data-status={status}
      data-problem={failed}
      open={open}
      onOpenChange={setManualOpen}
    >
      <Collapsible.Trigger
        render={<Button variant="ghost" />}
        ref={trigger}
        className={styles.trigger}
        data-activity-trigger=""
        aria-label={"执行过程，" + title}
      >
        {status === "running" ? <LoaderCircle aria-hidden className={styles.spinner} /> :
          failed ? <CircleAlert aria-hidden /> : command && <Terminal aria-hidden />}
        <span className={styles.heading}>
          {label && <bdi>{label}</bdi>}
          {label && counts && " · "}
          {counts && <Outcomes labels={counts} />}
        </span>
        {preview && <code className={styles.latest} data-latest-command="">{preview}</code>}
        <ChevronRight aria-hidden className={styles.arrow} />
      </Collapsible.Trigger>
      <Collapsible.Panel ref={panel} keepMounted={typeof children !== "function"}>
        {typeof children === "function"
          ? <DeferredDetails render={children} holdOpen={() => setManualOpen(true)} />
          : children}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export function ChatActivityList({ children }: { children: ReactNode }) {
  return <ol className={styles.steps} role="list" data-activity-steps="">{children}</ol>;
}

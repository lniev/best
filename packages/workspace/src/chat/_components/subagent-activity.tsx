import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Fragment, useContext, useEffect, useId, useRef, useState } from "react";
import { CopyTextContext } from "../_lib/copy-text";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleStop,
  Clock3,
  Copy,
  LockKeyhole,
} from "lucide-react";
import {
  groupDuration,
  inProgress,
  itemDuration,
  statusLabels,
  summarizeSubagents,
  type SubagentItem,
} from "../_lib/subagent-activity";
import styles from "./subagent-activity.module.css";
import { ActivityLabel } from "./chat-activity";

export { statusLabels, subagentTitle, type SubagentItem } from "../_lib/subagent-activity";

function Avatar({ index }: { index: number }) {
  return (
    <svg aria-hidden="true" className={styles.avatar} data-color={index % 8}
      width="16" height="16" viewBox="0 0 20 20" fill="none">
      <circle cx="10" cy="10" r="9" fill="currentColor" />
      <g stroke="var(--ev-action-on-primary)" strokeWidth="1.1" strokeLinecap="round">
        <path d="M4 12a6 6 0 1 1 12 0" opacity=".65" />
        <path d="M5 15a5 5 0 1 1 10 0" opacity=".8" />
        <path d="M7 16a3 3 0 1 1 6 0" />
      </g>
    </svg>
  );
}

function StatusIcon({ status }: Pick<SubagentItem, "status">) {
  if (status === "running") return <i aria-hidden className={styles.running} />;
  const Icon = status === "completed" ? Check
    : status === "pending" ? Clock3
    : status === "cancelled" || status === "interrupted" ? CircleStop
    : CircleAlert;
  return <Icon aria-hidden />;
}

function CopyResult({ text }: { text: string }) {
  const [feedback, setFeedback] = useState("");
  const copyText = useContext(CopyTextContext);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 2200);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  return (
    <Button type="button" variant="ghost" size="sm" data-best-copy-text="" aria-label="复制结果"
      onClick={async () => {
        try {
          await copyText(text);
          setFeedback("已复制");
        } catch {
          setFeedback("请手动复制");
        }
      }}>
      {feedback === "已复制" ? <Check aria-hidden /> : <Copy aria-hidden />}
      <span role="status">{feedback || "复制"}</span>
    </Button>
  );
}

type DetailProps = {
  item: SubagentItem;
  index: number;
  total: number;
  duration?: string;
  move(offset: number): void;
  close(): void;
};

function Detail({ item, index, total, duration, move, close }: DetailProps) {
  const result = item.result?.trim();
  const stages = item.stages ?? [];
  return (
    <Dialog
      size="drawer"
      className={styles.dialog}
      title="子智能体"
      closeLabel="关闭子智能体详情"
      dismissOnBackdrop
      onClose={close}
      headerActions={total > 1 && (
        <div className={styles.pages}>
          <IconButton type="button" aria-label="上一个子智能体" onClick={() => move(-1)}>
            <ChevronLeft aria-hidden />
          </IconButton>
          <span>{index + 1} / {total}</span>
          <IconButton type="button" aria-label="下一个子智能体" onClick={() => move(1)}>
            <ChevronRight aria-hidden />
          </IconButton>
        </div>
      )}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (total > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
          event.preventDefault();
          event.stopPropagation();
          move(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      <div className={styles.content} key={item.id} data-subagent-detail="">
        <div className={styles.heading}>
          <Avatar index={index} />
          <h2 aria-live="polite"><bdi>{item.title}</bdi></h2>
        </div>
        <div className={styles.meta}>
          <span className={styles.state} data-state={item.status} role="status">
            <StatusIcon status={item.status} />
            {statusLabels[item.status]}
          </span>
          {duration && <span>{duration}</span>}
          {item.provider && <bdi title="来源或角色">{item.provider}</bdi>}
          {item.model && <bdi title="模型">{item.model}</bdi>}
          {item.name && item.name !== item.title && <bdi title="Agent 名称">{item.name}</bdi>}
        </div>
        {item.task && (
          <section>
            <h3>委派任务</h3>
            <p>{item.task}</p>
          </section>
        )}
        <section>
          <h3>执行过程</h3>
          <ol className={styles.timeline}>
            {(stages.length ? stages : [statusLabels[item.status]]).map((stage, i, all) => {
              const latest = i === all.length - 1;
              return (
                <li key={i} data-state={latest ? item.status : undefined}>
                  {latest ? <StatusIcon status={item.status} /> : <i aria-hidden />}
                  <span>{stage}</span>
                </li>
              );
            })}
          </ol>
        </section>
        {item.error && <p className={styles.error}>{item.error}</p>}
        <section>
          <h3>执行结果{result && <CopyResult text={result} />}</h3>
          {result ? <p>{result}</p> : (
            <p className={styles.empty}>
              {inProgress(item) ? "完成后将在这里显示结果。" : "未返回可展示的结果。"}
            </p>
          )}
        </section>
      </div>
    </Dialog>
  );
}

function Summary({ items, phase, breakdown, motion }: Pick<Props, "items"> &
  ReturnType<typeof summarizeSubagents> & { motion: boolean }) {
  const first = items[0];
  if (items.length === 1) {
    const latest = !first.restricted && first.stages?.at(-1);
    const progress = latest && latest !== "已启动" ? latest : "开始工作";
    return (
      <>
        <bdi className={styles.title}>{first.restricted ? "子智能体" : first.title}</bdi>
        <span className={styles.label} data-state={first.status}>
          {first.status === "running"
            ? <ActivityLabel motion={motion}>{progress}</ActivityLabel>
            : statusLabels[first.status]}
        </span>
      </>
    );
  }
  if (phase === "complete") return <span>{items.length} 个子智能体已完成</span>;
  if (items.every((item) => item.status === "running"))
    return <span>{items.length} 个子智能体<ActivityLabel motion={motion}>正在工作</ActivityLabel></span>;
  return (
    <span className={styles.title}>
      {breakdown.map(({ state, text }, i) => (
        <Fragment key={state}>
          {i > 0 && " · "}
          <span data-state={state}>
            {state === "running" ? <ActivityLabel motion={motion}>{text}</ActivityLabel> : text}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

type Props = {
  items: readonly SubagentItem[];
  active: boolean;
  motion?: boolean;
};

export function SubagentActivity({ items, active, motion = true }: Props) {
  const control = useRef<HTMLButtonElement>(null);
  const list = useId();
  const [selected, select] = useState<string>();
  const [manual, setManual] = useState<{ phase: string; open: boolean }>();
  const [now, tick] = useState(Date.now);
  const timed = active && items.some((item) => inProgress(item) && item.startedAt !== undefined);
  useEffect(() => {
    if (!timed) return;
    const timer = window.setInterval(() => tick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [timed]);

  // Keep identity only. New results, removals and authorization changes must
  // apply to a detail that is already open, including during streaming.
  const available = items.filter((item) => !item.restricted);
  const index = active && selected ? available.findIndex((item) => item.id === selected) : -1;
  const detail = available[index];
  if (selected && !detail) select(undefined);
  if (!items.length) return null;
  const summary = summarizeSubagents(items);
  const { phase, totals, expanded } = summary;
  const listOpen = manual?.phase === phase ? manual.open : expanded;
  const open = !!detail || listOpen;
  const duration = groupDuration(items, now);
  function close() {
    select(undefined);
    // The originating row can disappear when the group finishes while open.
    // Wait until the native modal releases focus before restoring its toggle.
    if (!listOpen) requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        control.current?.focus({ preventScroll: true });
    });
  }
  return (
    <div className={styles.group} data-subagent-group="" data-phase={phase}>
      <Button type="button" variant="ghost" className={styles.toggle} ref={control}
        aria-expanded={open} aria-controls={list} data-subagent-toggle=""
        onClick={() => setManual({ phase, open: !open })}>
        <span className={styles.avatars} aria-hidden>
          {items.slice(0, 3).map((item, i) => <Avatar key={item.id} index={i} />)}
        </span>
        <span className={styles.summary} role="status" aria-atomic="true">
          <Summary items={items} {...summary} motion={active && motion} />
        </span>
        {duration && <span className={styles.time}>{duration}</span>}
        <ChevronDown aria-hidden className={styles.chevron} />
      </Button>
      <ol id={list} className={styles.list} hidden={!open} aria-label={"子智能体，" + totals}>
        {open && items.map((item, i) => {
          const title = item.restricted ? "子智能体 " + (i + 1) : item.title;
          const time = itemDuration(item, now);
          const preview = item.restricted ? "项目未授权，任务和结果已隐藏"
            : inProgress(item) ? item.stages?.at(-1)
            : item.error || item.result;
          return (
            <li key={item.id}>
              <Button type="button" variant="ghost" className={styles.row} data-subagent-row=""
                disabled={!active || item.restricted} aria-haspopup="dialog"
                onClick={() => select(item.id)}>
                <Avatar index={i} />
                <span className={styles.text}>
                  <bdi className={styles.title}>{title}</bdi>
                  {preview && preview !== statusLabels[item.status] && (
                    <span className={styles.excerpt}>{preview}</span>
                  )}
                </span>
                <span className={styles.state} data-state={item.status}>
                  <StatusIcon status={item.status} />
                  {statusLabels[item.status]}
                </span>
                {time && <span className={styles.time}>{time}</span>}
                {item.restricted ? <LockKeyhole aria-hidden /> : <ChevronRight aria-hidden />}
              </Button>
            </li>
          );
        })}
      </ol>
      {detail && (
        <Detail item={detail} index={index} total={available.length}
          duration={itemDuration(detail, now)}
          move={(offset) => select(available[(index + offset + available.length) % available.length].id)}
          close={close}
        />
      )}
    </div>
  );
}

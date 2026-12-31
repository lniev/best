import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@best/ui/button";
import { ManagementBadge, ManagementNotice } from "../management";
import { topicStatus } from "./knowledge-model";
import type { CodeGuidePosition, GuideGrade, GuideTopic } from "@best/contracts";
import { topicFor, type TutorProps } from "./tutor";
import css from "./review-controls.module.css";

// 评分成功锁：epoch 为本次上传后的 reviewedAt，直到重新复习才解除，防止本次重复提交。
type Lock = { epoch: number; grade: GuideGrade };
type Flight = { key: string; token: number };
const GRADES: { grade: GuideGrade; label: string }[] = [
  { grade: "again", label: "忘了" },
  { grade: "hard", label: "吃力" },
  { grade: "good", label: "记得" },
  { grade: "easy", label: "很熟" },
];
const FAILED = "评分保存失败，请稍后刷新重试。";
const pad = (n: number) => String(n).padStart(2, "0");

// 评分请求只提交四个 ID，binding 上其它字段一律剔除。
function pickIds(value: unknown) {
  const src = (value ?? {}) as Partial<Record<"projectId" | "conversationId" | "taskId" | "guideId", unknown>>;
  const pick = (f: "projectId" | "conversationId" | "taskId" | "guideId") => (typeof src[f] === "string" ? (src[f] as string) : "");
  return { projectId: pick("projectId"), conversationId: pick("conversationId"), taskId: pick("taskId"), guideId: pick("guideId") };
}

// 真实的下次复习时间：月-日 时:分，跨年补年份。
function formatDue(ms: number, now: number): string {
  const due = new Date(ms);
  if (!Number.isFinite(due.getTime())) return "";
  const time = `${pad(due.getHours())}:${pad(due.getMinutes())}`;
  const md = `${pad(due.getMonth() + 1)}-${pad(due.getDate())} ${time}`;
  return due.getFullYear() === new Date(now).getFullYear() ? md : `${due.getFullYear()}-${md}`;
}
function formatElapsed(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (!mins) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}
const STATUSES = {
  new: { text: "未学习", tone: "neutral" },
  review: { text: "待复习", tone: "warning" },
  known: { text: "已掌握", tone: "success" },
  learning: { text: "学习中", tone: "progress" },
} as const satisfies Record<GuideTopic["status"], { text: string; tone: string }>;

export default function ReviewControls(props: TutorProps) {
  const { guide, step, active, position, binding, learning, onPosition } = props;
  const topic = topicFor(learning.overview, guide, step);
  const ids = pickIds(binding);
  const key = `${ids.guideId}:${step}`;
  const total = guide.steps.length;
  const nextStep = step < total - 1 ? step + 1 : -1;
  const [now, setNow] = useState(() => Date.now());
  const [failed, setFailed] = useState(false);
  const [lock, setLock] = useState<Lock | undefined>(undefined);
  const [flight, setFlight] = useState<Flight | null>(null);
  const flightRef = useRef<Flight | null>(null);
  const tokenRef = useRef(0);
  const keyRef = useRef(key);
  const currentPosition = useRef(position);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    keyRef.current = key;
    currentPosition.current = position;
  }, [key, position]);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; flightRef.current = null; tokenRef.current += 1; };
  }, []);
  useEffect(() => {
    if (!active) return;
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, [active]);

  const reviewedAt = topic?.reviewedAt;
  // 锁仅对同一知识点本次结果有效：新的 reviewedAt 等于 lock.epoch 时仍锁住，防止双击。
  const locked = !!lock && (reviewedAt === undefined || reviewedAt === lock.epoch);
  const busy = flight?.key === key;
  const disabled = !active || learning.pending || busy;
  const overdue = topic?.due !== undefined && topic.due <= now;
  const status = topic ? STATUSES[topicStatus(topic, now)] : undefined;
  const dueLabel = topic && typeof topic.due === "number" && Number.isFinite(topic.due) ? formatDue(topic.due, now) : "";
  const reps = topic?.reps ?? 0;
  const lastLabel = typeof reviewedAt === "number" && Number.isFinite(reviewedAt) ? `上次复习 ${formatElapsed(now - reviewedAt)}` : "";
  const error = learning.error || (failed && !learning.pending ? FAILED : undefined);

  const rate = async (grade: GuideGrade) => {
    if (flightRef.current || disabled || locked || !topic || !learning.rate) return;
    setFailed(false);
    const token = ++tokenRef.current;
    const owner = key;
    flightRef.current = { key: owner, token };
    setFlight({ key: owner, token });
    try {
      const overview = await learning.rate({
        op: "rate", projectId: ids.projectId, conversationId: ids.conversationId, taskId: ids.taskId,
        guideId: ids.guideId, step, grade, expectedReview: topic.reviewedAt ?? 0,
      });
      if (!mountedRef.current) return;
      const current = flightRef.current;
      if (!current || current.key !== owner || current.token !== token || keyRef.current !== owner) return;
      const after = topicFor(overview, guide, step);
      if (after?.reviewedAt === undefined || after.reviewedAt <= (topic.reviewedAt ?? 0)) {
        setFailed(true);
        return;
      }
      setNow(Date.now());
      setLock({ epoch: after.reviewedAt, grade });
      const latest = currentPosition.current;
      const mastered = grade === "good" || grade === "easy";
      const keep = (list: number[] | undefined) => (list ?? []).filter((i) => i !== step);
      const next: CodeGuidePosition = {
        ...latest, study: step,
        known: mastered ? [...keep(latest.known), step] : keep(latest.known),
        revisit: mastered ? keep(latest.revisit) : [...keep(latest.revisit), step],
      };
      onPosition(next);
    } catch {
      if (mountedRef.current && keyRef.current === owner) setFailed(true);
    } finally {
      const current = flightRef.current;
      if (current && current.key === owner && current.token === token) flightRef.current = null;
      if (mountedRef.current) setFlight((cur) => (cur && cur.key === owner && cur.token === token ? null : cur));
    }
  };
  const rerun = () => {
    setLock(undefined);
    flightRef.current = null;
    tokenRef.current += 1;
    setFlight(null);
    if (position.phase !== "predict") onPosition({ ...position, study: step, phase: "predict", practiceDone: false });
  };
  const nextItem = () => {
    if (nextStep < 0) return;
    onPosition({ ...position, study: nextStep, phase: "predict", practiceDone: false });
  };
  const hasNext = nextStep >= 0 && nextStep < total;
  const headingId = useId();

  return (
    <section className={css.root} data-active={active} data-testid="review-controls" aria-labelledby={headingId}>
      <header className={css.head}>
        <h3 id={headingId} className={css.title}>记得怎么样？</h3>
        {status && <ManagementBadge tone={status.tone}>{overdue ? "已到期" : status.text}</ManagementBadge>}
      </header>
      {topic && (
        <p className={css.meta}>
          {dueLabel && <span>{overdue ? "到期时间" : "下次复习"} <strong>{dueLabel}</strong></span>}
          <span>复习 {reps} 次</span>
          {lastLabel && <span>{lastLabel}</span>}
        </p>
      )}
      {!topic || !learning.rate ? (
        <p className={css.hint} role="status">
          {!learning.rate ? "当前版本不支持保存复习记录。"
            : learning.overview ? "当前知识点暂无可评分的复习记录。"
              : learning.pending ? "正在读取复习记录…" : "学习数据尚未加载，暂时无法评分。"}
        </p>
      ) : locked ? (
        <ManagementNotice tone="success">
          已保存「{GRADES.find(item => item.grade === lock.grade)?.label}」
        </ManagementNotice>
      ) : (
        <div className={css.grades} role="group" aria-label="掌握程度">
          {GRADES.map(({ grade, label }) => (
            <Button key={grade} type="button" variant="outline" data-grade={grade}
              disabled={disabled} onClick={() => void rate(grade)}>{label}</Button>
          ))}
        </div>
      )}
      {busy && <p className={css.hint} role="status">正在保存评分…</p>}
      {error && (
        <ManagementNotice tone="danger" actions={
          <Button type="button" variant="outline" disabled={disabled}
            onClick={() => { setFailed(false); learning.refresh(); }}>刷新</Button>
        }>
          {error}
        </ManagementNotice>
      )}
      {(locked || hasNext) && (
        <div className={css.actions}>
          {locked && (
            <Button type="button" variant="outline" disabled={disabled} onClick={rerun}>重新复习</Button>
          )}
          {hasNext && (
            <Button type="button" variant={locked ? "default" : "ghost"} disabled={disabled}
              onClick={nextItem}>下一项</Button>
          )}
        </div>
      )}
    </section>
  );
}

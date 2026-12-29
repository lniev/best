import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CodeGuidePosition, GuideGrade, GuideTopic } from "@best/contracts";
import { topicFor, type TutorProps } from "./tutor";
import css from "./review-controls.module.css";

// 评分成功锁：epoch 为本次上传后的 reviewedAt，直到重新复习才解除，防止本次重复提交。
type Lock = { epoch: number };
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
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}
function statusOf(topic: GuideTopic | undefined, now: number): { text: string; tone: string } {
  if (!topic) return { text: "尚未评级", tone: "new" };
  if (topic.status === "review") return { text: "已到期", tone: "due" };
  if (typeof topic.due === "number" && topic.due <= now) return { text: "已到期", tone: "due" };
  if (topic.status === "known") return { text: "已掌握", tone: "known" };
  if (topic.status === "learning") return { text: "待复习", tone: "review" };
  return { text: "未学习", tone: "new" };
}

export default function ReviewControls(props: TutorProps) {
  const { guide, step, active, position, binding, learning, onPosition } = props;
  const topic = topicFor(learning.overview, guide, step);
  const ids = pickIds(binding);
  const key = `${ids.guideId}:${step}`;
  const total = guide.steps.length;
  const nextStep = step < total - 1 ? step + 1 : -1;
  const [now, setNow] = useState(() => Date.now());
  const [lock, setLock] = useState<Lock | undefined>(undefined);
  const [flight, setFlight] = useState<Flight | null>(null);
  const flightRef = useRef<Flight | null>(null);
  const tokenRef = useRef(0);
  const keyRef = useRef(key);
  const mountedRef = useRef(false);
  useLayoutEffect(() => { keyRef.current = key; }, [key]);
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
  const showRatings = !locked && !busy;
  const status = statusOf(topic, now);
  const dueLabel = topic && typeof topic.due === "number" && Number.isFinite(topic.due) ? formatDue(topic.due, now) : "";
  const reps = topic?.reps ?? 0;
  const lastLabel = typeof reviewedAt === "number" && Number.isFinite(reviewedAt) ? `上次复习 ${formatElapsed(now - reviewedAt)}` : "";
  const error = learning.error;

  const rate = async (grade: GuideGrade) => {
    if (flightRef.current || busy || locked || !topic || !active) return;
    const token = ++tokenRef.current;
    const owner = key;
    flightRef.current = { key: owner, token };
    setFlight({ key: owner, token });
    try {
      const overview = await learning.rate({
        op: "rate", projectId: ids.projectId, conversationId: ids.conversationId, taskId: ids.taskId,
        guideId: ids.guideId, step, grade, expectedReview: topic.reviewedAt ?? 0,
      });
      if (!mountedRef.current || !overview) return;
      const current = flightRef.current;
      if (!current || current.key !== owner || current.token !== token || keyRef.current !== owner) return;
      const after = topicFor(overview, guide, step);
      const epoch = typeof after?.reviewedAt === "number" && Number.isFinite(after.reviewedAt) ? after.reviewedAt : Date.now();
      setLock({ epoch });
      const mastered = grade === "good" || grade === "easy";
      const keep = (list: number[] | undefined) => (list ?? []).filter((i) => i !== step);
      const next: CodeGuidePosition = {
        ...position, study: step,
        known: mastered ? [...keep(position.known), step] : keep(position.known),
        revisit: mastered ? keep(position.revisit) : [...keep(position.revisit), step],
      };
      onPosition(next);
    } catch {
      // 失败不落任何状态：不写掌握/待复习，错误由 learning.error 提示并可手动刷新。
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
  const headingId = `review-controls-${ids.guideId}-${step}`;

  return (
    <section className={css.root} data-active={active ? "true" : "false"} data-testid="review-controls" aria-labelledby={headingId}>
      <header className={css.head}>
        <h3 id={headingId} className={css.title}>记得怎么样？</h3>
        <span className={css.status} data-tone={status.tone}>{status.text}</span>
      </header>
      <p className={css.meta}>
        {dueLabel && <span className={css.due}>下次复习 <strong>{dueLabel}</strong></span>}
        <span>复习 {reps} 次</span>
        {lastLabel && <span>{lastLabel}</span>}
      </p>
      {!topic && (
        <p className={css.hint}>{learning.overview ? "当前知识点暂无可评分的复习记录。" : "学习数据尚未加载，暂时无法评分。"}</p>
      )}
      {!learning.rate && <p className={css.hint}>当前版本不支持保存复习记录。</p>}
      {showRatings ? (
        <div className={css.actions} role="group" aria-label="掌握程度">
          {GRADES.map(({ grade, label }) => (
            <button key={grade} type="button" className={css.grade} data-grade={grade}
              disabled={!active || !topic} onClick={() => void rate(grade)}>{label}</button>
          ))}
        </div>
      ) : (
        <div className={css.actions}>
          {busy && <span className={css.hint}>正在保存评分…</span>}
        </div>
      )}
      {error && (
        <p className={css.error} role="alert">
          <span>{error || FAILED}</span>
          <button type="button" className={css.link} onClick={() => learning.refresh()}>刷新</button>
        </p>
      )}
      {locked && (
        <div className={css.actions}>
          <button type="button" className={css.ghost} disabled={!active || busy} onClick={rerun}>重新复习</button>
        </div>
      )}
      {hasNext && (
        <div className={css.actions}>
          <button type="button" className={css.primary} disabled={!active || busy} onClick={nextItem}>下一项</button>
        </div>
      )}
    </section>
  );
}

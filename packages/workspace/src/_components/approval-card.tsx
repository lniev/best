import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import type { LocalCommand, LocalQuestion, LocalQuestionAnswer } from "@best/contracts";
import { Button } from "@best/ui/button";
import { Textarea } from "@best/ui/textarea";
import { Globe, MessageCircleQuestion, Send, ShieldQuestion } from "lucide-react";
import css from "./approval-card.module.css";

const icons = { command: ShieldQuestion, invoke: Globe, release: Send, question: MessageCircleQuestion };

type CardProps = {
  kind: keyof typeof icons;
  title: string;
  taskId?: string;
  expiresAt?: number;
  detailsRef?: Ref<HTMLDivElement>;
  children: ReactNode | ((expired: boolean) => ReactNode);
  actions(expired: boolean): ReactNode;
};

export function ApprovalCard({ kind, title, taskId, expiresAt, detailsRef, children, actions }: CardProps) {
  const heading = useId();
  const Icon = icons[kind];
  const [now, setNow] = useState(Date.now);
  const timed = expiresAt !== undefined;
  const seconds = timed && Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : 0;
  const expired = timed && !seconds;
  useEffect(() => {
    if (!timed || expired) return;
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [timed, expired, expiresAt]);
  return (
    <section data-approval-card={kind} data-approval-task={taskId} className={css.card}
      aria-label={kind === "command" ? "确认本次操作" : undefined}
      aria-labelledby={kind === "command" ? undefined : heading}>
      <header>
        <Icon aria-hidden />
        <h2 id={heading} role="status">{title}</h2>
        {timed && (
          <span role="timer" data-urgent={seconds <= 30}
            title={kind === "command" ? "等待审批不计入任务执行时限。到期将拒绝本次操作。" : undefined}>
            {expired ? (kind === "question" ? "回答已超时" : "审批已超时")
              : Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") + " 后失效"}
          </span>
        )}
      </header>
      <div ref={detailsRef} className={css.body} tabIndex={0} role="region"
        aria-label={kind === "question" ? "问题与选项" : "本次授权详情"}>
        {typeof children === "function" ? children(expired) : children}
      </div>
      <footer onKeyDown={event => {
        if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) event.preventDefault();
      }}>
        {actions(expired)}
      </footer>
    </section>
  );
}

type QuestionProps = {
  questions: LocalQuestion[];
  source: string;
  expiresAt?: number;
  disabled?: boolean;
  binding?: { approvalId: string; taskId: string };
  onAnswer(answers: LocalQuestionAnswer[] | null): void;
};
type Draft = { selected: number[]; other: boolean; text: string; notes: string[] };

// Unselected notes stay in the draft so switching back restores them.
export function questionAnswerFromDraft(draft: Draft): LocalQuestionAnswer {
  const notes = draft.selected.flatMap(index => {
    const text = draft.notes[index]?.trim();
    return text ? [{ index, text }] : [];
  });
  return {
    selected: draft.selected,
    ...(draft.other && { text: draft.text.trim() }),
    ...(notes.length && { notes }),
  };
}

export function QuestionCard({ questions, source, expiresAt, disabled, binding, onAnswer }: QuestionProps) {
  const name = useId();
  const details = useRef<HTMLDivElement>(null);
  const lastDecision = useRef(-Infinity);
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    questions.map(item => ({ selected: [], other: false, text: "", notes: item.options.map(() => "") })),
  );
  const question = questions[page];
  const draft = drafts[page];
  if (!question || !draft) return null;
  const last = page === questions.length - 1;
  const ready = draft.other ? !!draft.text.trim() : draft.selected.length > 0;
  const title = (questions.length > 1 ? `${page + 1} / ${questions.length} · ` : "") +
    (question.header.trim() || "请回答") + (question.multiSelect ? "（可多选）" : "");

  function edit(patch: Partial<Draft>) {
    setDrafts(rows => rows.map((row, i) => i === page ? { ...row, ...patch } : row));
  }
  function select(index: number, checked: boolean) {
    const other = index === question.options.length;
    if (!question.multiSelect) edit({ selected: other ? [] : [index], other });
    else if (other) edit({ other: checked });
    else edit({ selected: checked ? [...draft.selected, index].sort((a, b) => a - b) : draft.selected.filter(i => i !== index) });
  }
  function move(next: number) {
    setPage(next);
    details.current?.scrollTo(0, 0);
    details.current?.focus({ preventScroll: true });
  }
  function blocked(clicks: number, now: number) {
    return clicks > 1 || disabled || (expiresAt !== undefined && !(expiresAt > now));
  }
  function finish(now: number, answers: LocalQuestionAnswer[] | null) {
    // Keyboard activation has no click count. Guard the gap before the host marks the request pending.
    if (now - lastDecision.current < 350) return;
    lastDecision.current = now;
    onAnswer(answers);
  }
  return (
    <ApprovalCard kind="question" title={title} taskId={binding?.taskId} detailsRef={details} expiresAt={expiresAt}
      actions={expired => (
        <>
          <Button type="button" variant="ghost" disabled={disabled || expired}
            data-question-id={binding?.approvalId} data-question-action={binding && "cancel"}
            onClick={event => { if (!blocked(event.detail, Date.now())) finish(event.timeStamp, null); }}>
            取消回答
          </Button>
          {page > 0 && (
            <Button type="button" variant="outline" disabled={disabled || expired}
              onClick={event => { if (!blocked(event.detail, Date.now())) move(page - 1); }}>
              上一步
            </Button>
          )}
          <Button type="button" disabled={disabled || expired || !ready}
            data-question-id={last ? binding?.approvalId : undefined}
            data-question-action={last && binding ? "submit" : undefined}
            onClick={event => {
              if (blocked(event.detail, Date.now()) || !ready) return;
              if (!last) return move(page + 1);
              finish(event.timeStamp, drafts.map(questionAnswerFromDraft));
            }}>
            {last ? "提交回答" : "下一步"}
          </Button>
        </>
      )}>
      {expired => (
        <>
          <bdi className={css.questionSource} title={source}>{source}</bdi>
          <fieldset key={page} className={css.question} disabled={disabled || expired}
            onKeyDown={event => {
              // In side chat these controls share the composer form.
              if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
            }}>
            <legend><bdi>{question.question}</bdi></legend>
            {[...question.options, null].map((option, index) => {
              const label = option?.label ?? "其他";
              const text = label.replace(/\s*[(（]\s*(?:recommended|推荐)\s*[)）]\s*$/i, "") || label;
              const checked = option ? draft.selected.includes(index) : draft.other;
              const id = name + "-" + index;
              const input = {
                name, checked, value: index,
                "aria-labelledby": id, "aria-describedby": option?.description ? id + "-note" : undefined,
                "aria-controls": checked ? id + "-answer" : undefined,
                onChange: () => select(index, !checked),
              };
              return (
                <div key={index} className={css.answer}>
                  <label className={css.option}>
                    {question.multiSelect ? <input type="checkbox" {...input} /> : <input type="radio" {...input} />}
                    <span>
                      <span id={id} className={css.optionName}>
                        <bdi>{text}</bdi>{text !== label && <small>推荐</small>}
                      </span>
                      {option?.description && <bdi id={id + "-note"}>{option.description}</bdi>}
                    </span>
                  </label>
                  {checked && (
                    <Textarea id={id + "-answer"} rows={option ? 1 : 2} maxLength={2000}
                      aria-label={option ? text + "补充回答" : "其他回答"}
                      placeholder={option ? "补充回答（选填）" : "输入其他回答"}
                      value={option ? draft.notes[index] : draft.text}
                      onChange={event => {
                        const value = event.currentTarget.value;
                        if (option) edit({ notes: draft.notes.with(index, value) });
                        else edit({ text: value });
                      }} />
                  )}
                  {checked && option?.preview && <pre tabIndex={0} aria-label={text + "预览"}>{option.preview}</pre>}
                </div>
              );
            })}
          </fieldset>
        </>
      )}
    </ApprovalCard>
  );
}

type Choice = Extract<LocalCommand, { op: "decide" }>["choice"];
const labels: Record<Choice, string> = {
  deny: "拒绝", once: "仅本次允许", session: "本会话允许", project: "本项目始终允许",
};

type CommandProps = {
  title: string;
  source: string;
  detail: string;
  remember?: string;
  persist?: string;
  expiresAt?: number;
  allowNetwork?: boolean;
  disabled?: boolean;
  binding?: { approvalId: string; taskId: string };
  onDecision(choice: Choice, network: boolean): void;
};

// The workspace never issues a grant. Only a live desktop binding adds the
// gesture attributes consumed by preload. Examples use local state only.
export function CommandApproval({
  title, source, detail, remember, persist, expiresAt, allowNetwork, disabled, binding, onDecision,
}: CommandProps) {
  const [network, setNetwork] = useState(false);
  const project = !!persist && !allowNetwork;
  const primary = project ? "project" : "once";
  function action(choice: Choice, expired: boolean) {
    const allow = !!allowNetwork && choice !== "deny" && network;
    return (
      <Button type="button" variant={choice === primary ? "default" : choice === "deny" ? "ghost" : "outline"}
        disabled={disabled || expired}
        data-approval-id={binding?.approvalId}
        data-approval-choice={binding && choice}
        data-primary={choice === primary || undefined}
        data-approval-network={binding && allowNetwork ? (allow ? "allow" : "deny") : undefined}
        onClick={event => {
          if (event.detail > 1 || disabled || expired ||
              (expiresAt !== undefined && !(expiresAt > Date.now()))) return;
          onDecision(choice, allow);
        }}>
        {labels[choice]}
      </Button>
    );
  }
  return (
    <ApprovalCard kind="command" title={title} taskId={binding?.taskId} expiresAt={expiresAt}
      actions={expired => (
        <>
          {action("deny", expired)}
          {project && action("once", expired)}
          {remember && action("session", expired)}
          {action(primary, expired)}
        </>
      )}>
      {expired => (
        <>
          <bdi className={css.source} title={source}>{source}</bdi>
          <pre dir="ltr" tabIndex={0} aria-label="操作详情">{detail}</pre>
          <p className={project ? css.persist : undefined}>
            {project ? persist : remember || "此请求仅允许本次授权。"}
          </p>
          {allowNetwork && (
            <label className={css.network}>
              <input type="checkbox" checked={network} disabled={disabled || expired}
                onChange={event => setNetwork(event.currentTarget.checked)} />
              允许此脚本访问外网
            </label>
          )}
        </>
      )}
    </ApprovalCard>
  );
}

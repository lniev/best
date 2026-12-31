import { useEffect, useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, FileCode2 } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { Textarea } from "@best/ui/textarea";
import { ManagementBadge, ManagementSelect } from "../management";
import { ToolTabs, ToolTabButton } from "../tool-panel";
import { topicDue, topicStatus } from "./knowledge-model";
import type { CodeGuide, CodeGuidePosition, CodeGuideRequest } from "@best/contracts";
import { Explanation, TeachBack, topicFor, type TutorProps } from "./tutor";
import ReviewControls from "./review-controls";
import type { LearningSession } from "./use-learning";
import css from "./learn.module.css";

type Phase = "predict" | "explain" | "apply";
type Card = {
  concept: string;
  predict: string;
  explanation: string;
  answer: string;
  challenge: string;
  solution: string;
  file: number;
  note: number;
  noteTitle: string;
  noteLine?: number;
  fileLine?: number;
  detail?: string;
};

type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  binding: CodeGuideRequest;
  learning: LearningSession;
  onPosition(next: CodeGuidePosition): void;
  onSource(step: number, file: number, note: number, line?: number, before?: boolean): void;
  onQuote(text: string): void;
};

const PHASES: Phase[] = ["predict", "explain", "apply"];
const PHASE_LABEL: Record<Phase, string> = { predict: "先预测", explain: "看解释", apply: "换个条件" };
const THOUGHT_MAX = 1700;
const SNIPPET_RADIUS = 2;
const SNIPPET_MAX = 6;

const clamp = (n: number, total: number) => Math.max(0, Math.min(Math.max(0, total - 1), n));
const unique = (list: number[], total: number) =>
  Array.from(new Set(list.filter((i) => Number.isInteger(i) && i >= 0 && i < total)));
const located = (path: string, line?: number) => `${path || "当前文件"}${line ? `:${line}` : ""}`;

function buildCard(guide: CodeGuide, index: number): Card | null {
  const step = guide.steps[index];
  if (!step) return null;
  const l = step.lesson;
  if (l) {
    const f = step.files[l.file - 1];
    const n = f?.notes[l.note - 1];
    if (f && n) {
      return {
        concept: l.concept,
        predict: l.predict,
        explanation: l.explanation,
        answer: l.answer,
        challenge: l.challenge,
        solution: l.solution,
        file: l.file - 1,
        note: l.note - 1,
        noteTitle: n.title,
        noteLine: n.line,
        fileLine: f.startLine,
        detail: n.detail,
      };
    }
  }
  // 缺少 lesson：用实际批注所在文件和行号拼接引导与练习，锚定到真实源码。
  const fileIndex = Math.max(
    0,
    step.files.findIndex((f) => f.notes.length > 0),
  );
  const f = step.files[fileIndex];
  const n = f?.notes[0];
  const title = n?.title ?? step.title;
  return {
    concept: l?.concept ?? step.title,
    predict: `看「${title}」的关键行，猜猜它为什么这样写？`,
    explanation: step.summary,
    answer: n?.body ?? step.summary,
    challenge: `如果改变一个边界条件，${title} 的结果会有什么变化？`,
    solution: `对照「${title}」批注，找到决定行为的关键判断或赋值，看看新条件会走到哪一步。`,
    file: fileIndex,
    note: 0,
    noteTitle: title,
    noteLine: n?.line,
    fileLine: f?.startLine,
    detail: n?.detail,
  };
}

// 只取生成时保存的 file.code：以批注绝对行号为中心上下各 2 行，总行数不超过 6。
// 超出的行不伪造，缺失行号原样保留空行以保持真实行号对应。
function buildSnippet(code: string | undefined, startLine: number | undefined, focus: number | undefined) {
  if (!code || !startLine || startLine < 1) return null;
  const lines = code.replace(/\r\n?/g, "\n").split("\n");
  if (focus && focus >= startLine && focus < startLine + lines.length) {
    const last = lines.length - 1;
    const offset = focus - startLine;
    let from = Math.max(0, offset - SNIPPET_RADIUS);
    let to = Math.min(last, offset + SNIPPET_RADIUS);
    // 居中优先，靠近文件头/尾时在总行数上限内补足另一侧。
    if (to - from + 1 > SNIPPET_MAX) {
      const half = Math.floor((SNIPPET_MAX - 1) / 2);
      from = Math.max(0, Math.min(last - SNIPPET_MAX + 1, offset - half));
      to = from + SNIPPET_MAX - 1;
    }
    if (to - from + 1 < SNIPPET_MAX) {
      if (from === 0) to = Math.min(last, from + SNIPPET_MAX - 1);
      else if (to === last) from = Math.max(0, to - SNIPPET_MAX + 1);
    }
    return {
      from: startLine + from,
      items: lines.slice(from, to + 1).map((text, i) => ({
        line: startLine + from + i,
        text,
        focus: startLine + from + i === focus,
      })),
      focusLine: focus,
    };
  }
  // 没有落在片段内的绝对行号：只展示片段开头几行，不推断关键行。
  const items = lines.slice(0, SNIPPET_MAX).map((text, i) => ({ line: startLine + i, text, focus: false }));
  return { from: startLine, items, focusLine: undefined };
}

// 默认落在有 lesson 的 step：position.study 不存在时，优先当前 step，否则第一个有 lesson 的 step。
function resolveStudy(guide: CodeGuide, position: CodeGuidePosition): number {
  const total = guide.steps.length;
  const pick = (i: number | undefined) =>
    i !== undefined && guide.steps[i]?.lesson ? i : undefined;
  const study = position.study ?? pick(position.step) ?? guide.steps.findIndex((s) => s.lesson);
  return clamp(study >= 0 ? study : position.step ?? 0, total);
}

export default function LearnPanel(props: Props) {
  return <LearnStep key={props.guide.id + ":" + resolveStudy(props.guide, props.position)} {...props} />;
}

function LearnStep({ guide, position, active, binding, learning, onPosition, onSource, onQuote }: Props) {
  const total = guide.steps.length;
  const step = resolveStudy(guide, position);
  const phase: Phase = position.phase ?? "predict";
  const practiced = position.practiceDone ?? false;
  const card = buildCard(guide, step);
  const thoughtId = useId();
  const guessId = useId();
  const panelId = useId();
  const teach = position.teach ?? false;
  const [predictThought, setPredictThought] = useState("");
  const [applyThought, setApplyThought] = useState("");
  const [detailOpen, setDetailOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const currentId = `${guide.id}:${step}`;
  const [now, setNow] = useState(Date.now);
  const overview = learning.overview;
  const tutoring: TutorProps = { guide, step, active, position, binding, learning, onPosition, onQuote };

  useEffect(() => {
    panelRef.current?.scrollTo({ top: 0 });
    bodyRef.current?.scrollTo({ top: 0 });
  }, [phase, currentId, practiced, teach]);

  useEffect(() => {
    if (!active) return;
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(tick);
  }, [active, currentId]);

  if (!card) return null;

  const update = (next: Partial<CodeGuidePosition>) => onPosition({ ...position, study: step, ...next });
  const goto = (index: number) => update({ study: index, phase: "predict", practiceDone: false });
  const changePhase = (next: Phase) =>
    update(phase === "apply" && next !== "apply" ? { phase: next, practiceDone: false } : { phase: next });

  // 进度以知识地图（learning.overview）为准；尚未评分时回退到旧历史 known/revisit，保持兼容。
  const legacyKnown = unique(position.known ?? [], total);
  const legacyRevisit = unique(position.revisit ?? [], total);
  const statuses = guide.steps.map((_, index): "known" | "revisit" | null => {
    const t = topicFor(overview, guide, index);
    if (t?.reviewedAt !== undefined) {
      const status = topicStatus(t, now);
      if (status === "known") return "known";
      if (status === "review" || status === "learning") return "revisit";
      return null;
    }
    if (legacyKnown.includes(index)) return "known";
    if (legacyRevisit.includes(index)) return "revisit";
    return null;
  });
  const knownCount = statuses.filter((s) => s === "known").length;
  const revisit = statuses.flatMap((s, i) => (s === "revisit" ? [i] : []));
  const topic = topicFor(overview, guide, step);
  const dueText = topic ? topicDue(topic, now) : "";
  const overdue = topic && topicStatus(topic, now) === "review";

  const sourceFile = guide.steps[step].files[card.file];
  const filePath = sourceFile?.path ?? "";
  const where = `路径：${filePath}${card.noteLine ? `:${card.noteLine}` : ""}`;
  const focusLine = card.noteLine ?? card.fileLine;
  const snippet = buildSnippet(sourceFile?.code, sourceFile?.startLine, focusLine);
  const locate = () => onSource(step, card.file, card.note, focusLine);
  const predictText = predictThought.trim();
  const applyText = applyThought.trim();

  const askAi = (question: string, insight: string, title: string) => {
    const text = insight.trim();
    if (!text || !active) return;
    onQuote(
      [
        `请点评我的${title}（只点评思路，不要直接给出答案）：`,
        `问题：${question}`,
        `我的思路：${text}`,
        where,
      ].join("\n"),
    );
  };

  const snippetView = snippet && (
    <div className={css.snippet}>
      <div className={css.snippetHead}>
        <span className={css.path} title={filePath || card.noteTitle}>{filePath || card.noteTitle}</span>
        {snippet.focusLine ? <span className={css.muted}>第 {snippet.focusLine} 行</span> : null}
        <Button type="button" variant="link" onClick={locate}><FileCode2 aria-hidden />定位源码</Button>
      </div>
      <div className={css.code} role="region" aria-label={`${filePath || card.noteTitle} 源码片段`} tabIndex={0}>
        {snippet.items.map((row) => (
          <div key={row.line} className={css.codeLine} data-focus={row.focus ? "true" : "false"} aria-current={row.focus ? "location" : undefined}>
            <span className={css.lineNo} aria-hidden="true">{row.line}</span>
            <code className={css.codeText}>{row.text || " "}</code>
          </div>
        ))}
      </div>
    </div>
  );

  const detailView = card.detail && (
    <div className={css.detailWrap}>
      <Button type="button" variant="link" aria-expanded={detailOpen} aria-controls={detailOpen ? thoughtId + "-detail" : undefined} onClick={() => setDetailOpen((v) => !v)}>
        {detailOpen ? "收起术语" : "遇到陌生术语？展开"}
      </Button>
      {detailOpen && <p id={thoughtId + "-detail"} className={css.detail}>{card.detail}</p>}
    </div>
  );

  return (
    <div className={css.root} ref={panelRef} data-active={active ? "true" : "false"}>
      <header className={css.head}>
        <div className={css.nav}>
          <ManagementSelect
            className={css.select}
            aria-label="选择知识点"
            title={card.concept}
            value={step}
            onChange={(e) => goto(Number(e.target.value))}
          >
            {guide.steps.map((s, i) => (
              <option key={i} value={i}>
                {i + 1}. {s.lesson?.concept ?? s.title}
                {statuses[i] === "known" ? " · 已掌握" : statuses[i] === "revisit" ? " · 待复习" : ""}
              </option>
            ))}
          </ManagementSelect>
          <IconButton type="button" aria-label="上一个" title="上一个知识点" disabled={step <= 0}
            onClick={() => goto(step - 1)}><ChevronLeft aria-hidden /></IconButton>
          <IconButton type="button" aria-label="下一个" title="下一个知识点" disabled={step >= total - 1}
            onClick={() => goto(step + 1)}><ChevronRight aria-hidden /></IconButton>
        </div>
        <div className={css.modeWrap}>
          <ToolTabs label="学习方式" className={css.mode}>
            <ToolTabButton selected={!teach} aria-controls={panelId} onClick={() => update({ teach: false })}>
              跟着学
            </ToolTabButton>
            <ToolTabButton selected={teach} aria-controls={panelId} onClick={() => update({ teach: true })}>
              讲给 AI 听
            </ToolTabButton>
          </ToolTabs>
          <span className={css.count}>已掌握 {knownCount}/{total}</span>
        </div>
      </header>

      <div className={css.body} ref={bodyRef} role="tabpanel" id={panelId} aria-label={teach ? "讲给 AI 听" : "跟着学"}>
        <div className={css.inner}>
          {(overdue || dueText) && (
            <ManagementBadge tone={overdue ? "warning" : "neutral"}>
              {overdue ? (dueText ? "已到期，待复习" : "待复习") : `下次复习 ${dueText}`}
            </ManagementBadge>
          )}
          {!teach && (
          <>
          <ol className={css.track} aria-label="学习进度" role="list">
            {PHASES.map((p) => (
              <li key={p} className={css.trackItem} aria-current={phase === p ? "step" : undefined}>
                {PHASE_LABEL[p]}
              </li>
            ))}
          </ol>

          {(phase === "predict" || phase === "explain") && (
            <section className={css.card} aria-label={phase === "predict" ? "先预测" : "我的猜测与解释"}>
              <p className={css.question}>{card.predict}</p>
              {phase === "predict" ? (
                <>
                  {snippetView}
                  <label className={css.label} htmlFor={thoughtId}>我的思路（选填）</label>
                  <Textarea
                    id={thoughtId}
                    aria-describedby={thoughtId + "-help"}
                    className={css.textarea}
                    value={predictThought}
                    rows={3}
                    maxLength={THOUGHT_MAX}
                    placeholder="先猜猜会发生什么"
                    onChange={(e) => setPredictThought(e.target.value)}
                  />
                  <p id={thoughtId + "-help"} className={css.hint}>思路仅在本页保留。选择点评后，可先编辑聊天草稿。</p>
                  <div className={css.actions}>
                    <Button type="button" onClick={() => changePhase("explain")}>看解释</Button>
                    <Button type="button" variant="outline" disabled={!active || !predictText} onClick={() => askAi(card.predict, predictThought, "思路")}>让 AI 点评</Button>
                  </div>
                </>
              ) : (
                <>
                  {predictText && (
                    <div className={css.guess}>
                      <span className={css.label}>我的猜测</span>
                      <p className={css.text}>{predictText}</p>
                    </div>
                  )}
                  <div className={css.block}>
                    <h3 className={css.h3}>答案</h3>
                    <p className={css.text}>{card.answer}</p>
                  </div>
                  <Explanation {...tutoring} />
                  <div className={css.block}>
                    <h3 className={css.h3}>关键行证据</h3>
                    <div className={css.evidence}>
                      <span className={css.path}>{filePath}{card.noteLine ? `:${card.noteLine}` : ""}</span>
                      <span className={css.muted}>{card.noteTitle}</span>
                    </div>
                    {snippetView}
                  </div>
                  {detailView}
                  <div className={css.actions}>
                    <Button type="button" onClick={() => changePhase("apply")}>换个条件</Button>
                    <Button type="button" variant="outline" disabled={!active || !predictText} onClick={() => askAi(card.predict, predictThought, "思路")}>让 AI 点评</Button>
                    <Button type="button" variant="outline" onClick={() => changePhase("predict")}>回到预测</Button>
                  </div>
                  <details
                    className={css.review}
                    open={reviewOpen}
                    onToggle={(e) => setReviewOpen(e.currentTarget.open)}
                  >
                    <summary className={css.reviewSummary}>安排复习</summary>
                    <div className={css.reviewBody}>
                      <ReviewControls {...tutoring} />
                    </div>
                  </details>
                </>
              )}
            </section>
          )}

          {phase === "explain" && (
            <details
              className={css.review}
              open={historyOpen}
              onToggle={(e) => setHistoryOpen(e.currentTarget.open)}
            >
              <summary className={css.reviewSummary}>回顾上一步</summary>
              <div className={css.reviewBody}>
                <p className={css.text}>{card.predict}</p>
                {predictText && (
                  <div className={css.guess}>
                    <span className={css.label}>我的猜测</span>
                    <p className={css.text}>{predictText}</p>
                  </div>
                )}
                <div className={css.evidence}>
                  <span className={css.path}>{filePath}{card.noteLine ? `:${card.noteLine}` : ""}</span>
                  <span className={css.muted}>{card.noteTitle}</span>
                  <Button type="button" variant="link" onClick={locate}>定位源码</Button>
                </div>
              </div>
            </details>
          )}

          {phase === "apply" && (
            <>
              <section className={css.card} aria-label="换个条件">
                <p className={css.question}>{card.challenge}</p>
                {snippetView}
                {!practiced && (
                  <>
                    <label className={css.label} htmlFor={guessId}>我的思路（选填）</label>
                    <Textarea
                      id={guessId}
                      aria-describedby={guessId + "-help"}
                      className={css.textarea}
                      value={applyThought}
                      rows={3}
                      maxLength={THOUGHT_MAX}
                      placeholder="先猜猜会发生什么"
                      onChange={(e) => setApplyThought(e.target.value)}
                    />
                    <p id={guessId + "-help"} className={css.hint}>思路仅在本页保留。选择点评后，可先编辑聊天草稿。</p>
                    <div className={css.actions}>
                      <Button type="button" onClick={() => update({ practiceDone: true })}>看参考解法</Button>
                      <Button type="button" variant="outline" disabled={!active || !applyText} onClick={() => askAi(card.challenge, applyThought, "换条件思路")}>让 AI 点评</Button>
                    </div>
                  </>
                )}
                {practiced && (
                  <>
                    {applyText && (
                      <div className={css.guess}>
                        <span className={css.label}>我的猜测</span>
                        <p className={css.text}>{applyText}</p>
                      </div>
                    )}
                    <div className={css.block}>
                      <h3 className={css.h3}>参考解法</h3>
                      <p className={css.text}>{card.solution}</p>
                      <p className={css.hint}>对照 {located(filePath, card.noteLine)} 的“{card.noteTitle}”验证改动。</p>
                    </div>
                    {detailView}
                    <div className={css.actions}>
                      <Button type="button" variant="outline" onClick={() => update({ practiceDone: false })}>重新作答</Button>
                      <Button type="button" variant="outline" onClick={() => changePhase("explain")}>看解释</Button>
                    </div>
                  </>
                )}
              </section>

              {practiced && (
                <section className={css.selfReview} aria-label="自评">
                  <ReviewControls {...tutoring} />
                </section>
              )}

              <details
                className={css.review}
                open={historyOpen}
                onToggle={(e) => setHistoryOpen(e.currentTarget.open)}
              >
                <summary className={css.reviewSummary}>回顾上一步</summary>
                <div className={css.reviewBody}>
                  <div className={css.block}>
                    <h3 className={css.h3}>答案</h3>
                    <p className={css.text}>{card.answer}</p>
                  </div>
                  <div className={css.block}>
                    <h3 className={css.h3}>通俗解释</h3>
                    <p className={css.text}>{card.explanation}</p>
                  </div>
                  <div className={css.evidence}>
                    <span className={css.path}>{filePath}{card.noteLine ? `:${card.noteLine}` : ""}</span>
                    <span className={css.muted}>{card.noteTitle}</span>
                    <Button type="button" variant="link" onClick={locate}>定位源码</Button>
                  </div>
                </div>
              </details>
            </>
          )}
          </>
          )}
          {teach && (
            <>
              <TeachBack {...tutoring} />
              <details
                className={css.review}
                open={reviewOpen}
                onToggle={(e) => setReviewOpen(e.currentTarget.open)}
              >
                <summary className={css.reviewSummary}>安排复习</summary>
                <div className={css.reviewBody}>
                  <ReviewControls {...tutoring} />
                </div>
              </details>
            </>
          )}

          <footer className={css.foot}>
            {revisit.length > 0 && (
              <div className={css.chips} aria-label="优先复习">
                <span className={css.muted}>优先复习：</span>
                {revisit.map((i) => (
                  <Button key={i} type="button" variant="secondary" className={css.chip} onClick={() => goto(i)}>{i + 1}. {guide.steps[i]?.lesson?.concept ?? guide.steps[i]?.title}</Button>
                ))}
              </div>
            )}
            <p className={css.footNote}>AI 讲解可能有误，请结合源码核对。</p>
          </footer>
        </div>
      </div>
    </div>
  );
}

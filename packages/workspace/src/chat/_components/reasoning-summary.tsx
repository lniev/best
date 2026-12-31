import { Button } from "@best/ui/button";
import { Brain, ChevronRight } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { EveronSpinner } from "../../brand";
import { SummaryMarkdown, summaryParagraphs } from "./summary-markdown";
import { SummaryTranslation } from "./summary-translation";
import styles from "./reasoning-summary.module.css";

type Phase = "running" | "completed" | "interrupted";

type Props = {
  segments: readonly string[];
  phase: Phase;
  active?: boolean;
  motion?: boolean;
  startedAt?: number;
  durationMs?: number;
};

function Elapsed({ startedAt, durationMs }: Pick<Props, "startedAt" | "durationMs">) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  const ms = startedAt !== undefined ? now - startedAt : durationMs;
  if (ms === undefined || ms < 0) return null;
  const seconds = Math.floor(ms / 1000);
  return (
    <time dateTime={`PT${seconds}S`}>· {seconds < 1 ? "不足 1s" : seconds + "s"}</time>
  );
}

function SummaryList({
  paragraphs,
  streaming,
}: {
  paragraphs: readonly string[];
  streaming: boolean;
}) {
  return (
    <ol className={styles.timeline}>
      {paragraphs.map((text, index) => (
        <li key={index} data-activity-step="">
          <SummaryMarkdown text={text} streaming={streaming && index === paragraphs.length - 1} />
        </li>
      ))}
    </ol>
  );
}

function Details({
  paragraphs,
  running,
  translate,
}: {
  paragraphs: readonly string[];
  running: boolean;
  translate: boolean;
}) {
  const [translation, setTranslation] = useState<string>();
  const shown = useMemo(
    () => translation && translate ? summaryParagraphs(translation) : paragraphs,
    [translation, translate, paragraphs],
  );
  return (
    <>
      <SummaryList paragraphs={shown} streaming={running} />
      {translate && (
        <SummaryTranslation text={paragraphs.join("\n\n")} onChange={setTranslation} />
      )}
    </>
  );
}

/** Display only the provider's public summaries, separate from tool results. */
export function ReasoningSummary({
  segments,
  phase,
  active = true,
  motion = true,
  startedAt,
  durationMs,
}: Props) {
  const id = useId();
  // A choice made while streaming belongs to that phase. Completion always
  // starts folded, and reopening a completed group survives later updates.
  const [choice, choose] = useState<{ phase: Phase; open: boolean }>();
  if (choice && choice.phase !== phase) choose(undefined);
  const open = choice?.phase === phase ? choice.open : phase === "interrupted";
  const running = phase === "running";
  const label = running ? "正在思考" : phase === "interrupted" ? "思考已中断" : "已思考";
  const paragraphs = useMemo(() => {
    if (open) return segments.flatMap(summaryParagraphs);
    if (!running) return [];
    const tail = segments.findLast(text => text.trim());
    return tail ? summaryParagraphs(tail) : [];
  }, [segments, open, running]);
  const last = paragraphs.at(-1);
  if (!segments.some(text => text.trim())) return null;
  return (
    <section className={styles.group} data-reasoning-group="" data-activity-group="" data-status={phase}>
      <Button variant="ghost" size="sm"
        type="button"
        className={styles.trigger}
        aria-expanded={open}
        aria-controls={id}
        data-activity-trigger=""
        onClick={() => choose({ phase, open: !open })}
      >
        {running && active && motion ? <EveronSpinner /> : <Brain aria-hidden />}
        <span>{label}</span>
        <Elapsed
          startedAt={running && active ? startedAt : undefined}
          durationMs={running ? undefined : durationMs}
        />
        <ChevronRight aria-hidden className={styles.arrow} />
      </Button>
      {running && !open && last && (
        <div className={styles.latest} data-reasoning-latest="">
          <SummaryMarkdown text={last} streaming />
        </div>
      )}
      <div id={id} hidden={!open} data-activity-steps="">
        {open && (
          <Details paragraphs={paragraphs} running={running} translate={active && phase === "completed"} />
        )}
      </div>
    </section>
  );
}

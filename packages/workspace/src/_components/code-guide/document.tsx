import { useMemo, useState } from "react";
import { ArrowLeft, BookOpen, Map as MapIcon, RotateCcw } from "lucide-react";
import { Button } from "@best/ui/button";
import type { CodeGuide, CodeGuidePosition, GuideTopic } from "@best/contracts";
import { ToolToolbar } from "../tool-panel";
import CodeEditor, { type CodeBuffer } from "../tools/editor";
import { GuideViews } from "./guide-views";
import KnowledgePanel from "./knowledge";
import { documentLearning, documentPrerequisites } from "./document-model";
import type { LearningSession } from "./use-learning";
import css from "./document.module.css";

export function GuideDocument({ guide, example = false, onQuote, source }: {
  guide: CodeGuide;
  example?: boolean;
  onQuote?(text: string): void;
  source?: { name: string; buffer: CodeBuffer };
}) {
  const [model] = useState(() => documentLearning(guide, Date.now()));
  const [overview, update] = useState(model.initial);
  const [position, move] = useState<CodeGuidePosition>({ step: 0, file: 0, note: 0, mode: "diff", view: "source" });
  const [map, showMap] = useState(false);
  const [raw, showRaw] = useState(false);
  const [draft, setDraft] = useState("");
  const learning = useMemo<LearningSession>(() => ({
    overview, pending: false,
    prerequisitePlan: documentPrerequisites,
    async rate(request) {
      const next = model.rate(request, Date.now());
      if (next) update(next);
      return next;
    },
    refresh() { update(value => ({ ...value })); },
  }), [overview, model]);

  function open(topic: GuideTopic, mode: "learn" | "teach" | "source") {
    const lesson = guide.steps[topic.step].lesson;
    move({
      ...position, view: mode === "source" ? "source" : "learn",
      step: topic.step, file: (lesson?.file ?? 1) - 1, note: (lesson?.note ?? 1) - 1,
      mode: "diff", line: mode === "source" ? topic.line : undefined, folded: [], annotations: "open",
      study: topic.step, phase: "predict", practiceDone: false, teach: mode === "teach",
    });
    showMap(false);
  }
  if (source && raw) return (
    <CodeEditor path={source.name} buffer={source.buffer} actions={
      <Button variant="ghost" onClick={() => showRaw(false)}>查看导读</Button>
    } />
  );
  const review = overview.topics.find(topic => topic.status === "review") ?? overview.topics[position.step];
  return (
    <section className={css.root} aria-label="导读文档" data-guide-document="" data-density={example ? undefined : "compact"}>
      <ToolToolbar className={css.header} density="inherit" actions={
        <>
          {map ? (
            <Button variant="ghost" onClick={() => showMap(false)}><ArrowLeft aria-hidden />返回导读</Button>
          ) : (
            <Button variant="ghost" onClick={() => showMap(true)}><MapIcon aria-hidden />知识地图</Button>
          )}
          {!map && <Button variant="ghost" onClick={() => open(review, "learn")}><RotateCcw aria-hidden />复习</Button>}
          {source && <Button variant="ghost" onClick={() => showRaw(true)}>原文</Button>}
        </>
      }>
        <BookOpen aria-hidden />
        <bdi title={guide.title}>{guide.title}</bdi>
      </ToolToolbar>
      {map ? (
        <KnowledgePanel active overview={overview} pending={false} hideSettings
          projects={[{ id: guide.id, name: guide.title, authorized: true }]}
          projectId={guide.id} onOpen={open} />
      ) : (
        <GuideViews guide={guide} position={position} onPosition={move} active binding={model.binding}
          learning={learning} onQuote={setDraft} />
      )}
      {draft && (
        <div className={css.draft} role="region" aria-label="引用草稿">
          <pre tabIndex={0}>{draft}</pre>
          <Button variant="ghost" onClick={() => setDraft("")}>收起草稿</Button>
          {onQuote && <Button onClick={() => { onQuote(draft); setDraft(""); }}>带到聊天</Button>}
        </div>
      )}
      <p className={css.tip}>{example ? "示例进度仅在此页生效，追问会生成草稿。" :
        "仅查看文件中的代码和说明。练习记录仅在当前预览中保留。"}</p>
    </section>
  );
}

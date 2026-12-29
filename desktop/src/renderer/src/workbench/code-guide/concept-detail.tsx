import { useId, useMemo, useState } from "react";
import type { GuideLearningRequest, GuideTopic } from "@best/contracts";
import { conceptKey, conceptMatches, conceptNames, conceptRelations } from "./concept-model";
import { mergeConceptRequest, sourceKey, splitConceptRequest } from "./concept-edit";
import css from "./concept-detail.module.css";

const PAGE = 20;
const MATCH_LABELS: Record<string, string> = {
  new: "新建概念", exact: "名称精确匹配", semantic: "语义匹配",
  agent: "AI 整理", manual: "手动修改", legacy: "历史数据",
};
const RELATION_LABELS: Record<string, string> = {
  parent: "父概念", prerequisite: "前置知识", child: "子概念", next: "后续学习", related: "相关概念",
};
const MERGE_TARGET_LABEL = "合并目标";
const SPLIT_SOURCE_LABEL = "拆分来源";

export type ConceptDetailProps = {
  topic: GuideTopic;
  topics: GuideTopic[];
  projectId: string;
  projectOf(id: string): string;
  pending: boolean;
  onEdit(request: Extract<GuideLearningRequest, { op: "merge" | "split" }>): Promise<boolean>;
  onOpen(topic: GuideTopic, mode: "learn" | "teach" | "source"): void;
  onSelect(topic: GuideTopic): void;
  onClose(): void;
};

export default function ConceptDetail({
  topic, topics, projectOf, pending, onEdit, onOpen, onSelect, onClose,
}: ConceptDetailProps) {
  const definition = topic.definition;
  const sources = useMemo(() => topic.sources ?? [], [topic]);
  const names = useMemo(() => conceptNames(topic), [topic]);
  const relations = useMemo(() => conceptRelations(topics, topic), [topics, topic]);
  const mergeName = useId();
  const splitName = useId();
  const [showSources, setShowSources] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [mode, setMode] = useState<"merge" | "split" | null>(null);
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState("");
  const [sourceKeySel, setSourceKeySel] = useState("");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const locked = pending || busy;
  const title = names[0] ?? topic.concept;
  const selfKey = conceptKey(topic);
  const allCandidates = useMemo(() => {
    if (!topic.conceptId) return [];
    return topics.filter((item) =>
      Boolean(item.conceptId) && item.conceptId !== topic.conceptId && conceptKey(item) !== selfKey &&
      (item.sources?.length ?? 0) > 0);
  }, [topics, topic, selfKey]);
  const canMerge = Boolean(topic.conceptId) && sources.length >= 1 && allCandidates.length > 0;
  const canSplit = Boolean(topic.conceptId) && sources.length >= 2;

  const candidates = useMemo(() => {
    if (!canMerge || mode !== "merge") return [];
    return allCandidates.filter((item) => !query.trim() || conceptMatches(item, query));
  }, [canMerge, mode, allCandidates, query]);
  const target = candidates.find((item) => item.conceptId === targetId);
  const selectedSource = sources.find((s) => sourceKey(s) === sourceKeySel);
  const splitRequest = selectedSource ? splitConceptRequest(topic, selectedSource, newName) : undefined;
  const more = (total: number) => total > limit ? (
    <button type="button" className={css.button} disabled={locked} onClick={() => setLimit((n) => n + PAGE)}>
      显示更多（剩余 {total - limit} 条）
    </button>
  ) : null;

  const begin = (next: "merge" | "split") => {
    setError(""); setQuery(""); setTargetId(""); setSourceKeySel(""); setNewName(""); setLimit(PAGE);
    setMode(mode === next ? null : next);
  };
  const cancel = () => { if (!locked) { setMode(null); setError(""); } };
  const submitMerge = async () => {
    if (locked) return;
    if (!target) {
      setError("请先选择合并目标。");
      return;
    }
    const request = mergeConceptRequest(topic, target);
    if (!request) {
      setError("请先选择合并目标。");
      return;
    }
    setBusy(true); setError("");
    try {
      const ok = await onEdit(request);
      if (ok === true) { setMode(null); setTargetId(""); onSelect(target); }
      else setError("合并未完成，请刷新后重试。");
    } catch { setError("合并未完成，请刷新后重试。"); }
    finally { setBusy(false); }
  };
  const submitSplit = async () => {
    if (locked || !splitRequest) return;
    setBusy(true); setError("");
    try {
      const ok = await onEdit(splitRequest);
      if (ok) { setMode(null); setSourceKeySel(""); setNewName(""); }
      else setError("拆分未完成，请刷新后重试。");
    } catch { setError("拆分未完成，请刷新后重试。"); }
    finally { setBusy(false); }
  };

  return (
    <section className={css.root} aria-label="概念详情">
      <header className={css.head}>
        <div className={css.titleRow}>
          <h3 className={css.title}>{title}</h3>
          <button type="button" className={css.ghost} disabled={locked} onClick={onClose}>关闭详情</button>
        </div>
        <p className={css.meta}>来源项目：{projectOf(topic.projectId)}</p>
        <div className={css.actions}>
          <button type="button" className={css.primary} disabled={locked} aria-label={`学习 ${title}`} onClick={() => onOpen(topic, "learn")}>学习</button>
          <button type="button" className={css.button} disabled={locked} aria-label={`讲给 AI 听 ${title}`} onClick={() => onOpen(topic, "teach")}>讲给 AI 听</button>
          <button type="button" className={css.button} disabled={locked} aria-label={`查看源码 ${title}`} onClick={() => onOpen(topic, "source")}>查看源码</button>
        </div>
      </header>

      <div className={css.body}>
        {definition ? (
          <>
            <p className={css.desc}>{definition.description}</p>
            <dl className={css.defs}>
              <dt>学习目标</dt><dd>{definition.learningGoal}</dd>
              <dt>分类</dt><dd>{definition.category}</dd>
              {names.length > 1 ? <><dt>别名</dt><dd>{names.slice(1).join("、")}</dd></> : null}
              <dt>匹配依据</dt><dd>{topic.match ? <span className={css.tag}>{MATCH_LABELS[topic.match] ?? topic.match}</span> : <span className={css.muted}>未记录</span>}</dd>
            </dl>
          </>
        ) : (
          <dl className={css.defs}>
            <dt>原始概念名</dt><dd>{topic.concept}</dd>
            {names.length > 1 ? <><dt>别名</dt><dd>{names.slice(1).join("、")}</dd></> : null}
            <dt>标题</dt><dd>{topic.title}</dd>
            <dt>位置</dt><dd className={css.path}>{topic.path}:{topic.line}</dd>
          </dl>
        )}
        {relations.length > 0 ? (
          <ul className={css.relations}>
            {relations.map((rel, index) => (
              <li key={rel.topic ? `${rel.kind}:${conceptKey(rel.topic)}` : `${rel.kind}:${index}`}>
                <span className={css.muted}>{RELATION_LABELS[rel.kind]}</span>
                {rel.topic ? (
                  <button type="button" className={css.link} disabled={locked} onClick={() => onSelect(rel.topic!)}>{rel.name}</button>
                ) : (
                  <>
                    <span>{rel.name}</span>
                    {rel.ambiguous
                      ? <span className={css.muted}>同名待确认</span>
                      : <span className={css.muted}>未收录</span>}
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className={css.section}>
        <button type="button" className={css.toggle} aria-label="来源证据" aria-expanded={showSources} disabled={locked} onClick={() => setShowSources((v) => !v)}>
          来源证据（{sources.length}）{showSources ? " ▲" : " ▼"}
        </button>
        {showSources ? (sources.length > 0 ? (
          <>
            <ul className={css.sources}>
              {sources.slice(0, limit).map((source) => (
                <li key={sourceKey(source)} className={css.sourceItem}>
                  <div>{projectOf(source.projectId)} · {source.name} · {source.title} · 第 {source.step + 1} 步</div>
                  <button type="button" className={css.link} disabled={locked}
                    onClick={() => onOpen({ ...topic, ...source, concept: source.name }, "source")}>
                    {source.path}:{source.line}
                  </button>
                </li>
              ))}
            </ul>
            {more(sources.length)}
          </>
        ) : <p className={css.muted}>该概念暂无来源证据。</p>) : null}
      </div>

      {canMerge || canSplit ? (
        <div className={css.section}>
          <div className={css.editActions}>
            {canMerge ? <button type="button" className={css.button} aria-pressed={mode === "merge"} disabled={locked} onClick={() => begin("merge")}>合并概念</button> : null}
            {canSplit ? <button type="button" className={css.button} aria-pressed={mode === "split"} disabled={locked} onClick={() => begin("split")}>拆分概念</button> : null}
          </div>
          {mode === "merge" ? (
            <div className={css.panel}>
              <p className={css.warn}>
                {target
                  ? `将「${title}」的 ${sources.length} 条来源并入「${conceptNames(target)[0] ?? target.concept}」的 ${target.sources?.length ?? 0} 条来源。`
                  : "选择要保留的目标概念。"}
              </p>
              <label className={css.field}>
                <span>搜索合并目标</span>
                <input type="search" aria-label="搜索合并目标" value={query} disabled={locked}
                  onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); setTargetId(""); }} placeholder="按名称、别名、目标搜索" />
              </label>
              <div className={css.list} role="radiogroup" aria-label={MERGE_TARGET_LABEL}>
                {candidates.length === 0 ? <p className={css.muted}>没有可合并的目标概念。</p> : null}
                {candidates.slice(0, limit).map((item) => {
                  const itemId = item.conceptId!;
                  const itemNames = conceptNames(item);
                  const itemTitle = itemNames[0] ?? item.concept;
                  const itemCategory = item.definition?.category;
                  const itemSources = item.sources ?? [];
                  return (
                    <label key={conceptKey(item)} className={css.option}>
                      <input type="radio" name={mergeName} value={itemId} checked={targetId === itemId} disabled={locked}
                        onChange={() => setTargetId(itemId)} />
                      <span className={css.optionText}>
                        <span className={css.optionName}>{itemTitle}</span>
                        <span className={css.muted}>
                          {itemTitle.toLowerCase() === title.toLowerCase() ? "同名概念 · " : ""}
                          {itemCategory ? `${itemCategory} · ` : ""}
                          {projectOf(itemSources[0]?.projectId ?? item.projectId)} · {itemSources.length} 条来源 · 导读 {itemSources[0]?.title ?? item.title}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
              {more(candidates.length)}
              <div className={css.editActions}>
                <button type="button" className={css.primary} disabled={locked || !target} onClick={() => void submitMerge()}>确认合并</button>
                <button type="button" className={css.button} disabled={locked} onClick={cancel}>取消</button>
              </div>
            </div>
          ) : null}
          {mode === "split" ? (
            <div className={css.panel}>
              <p className={css.warn}>将选中的一条来源从当前概念（共 {sources.length} 条来源）中拆出作为新概念。</p>
              <div className={css.list} role="radiogroup" aria-label={SPLIT_SOURCE_LABEL}>
                {sources.slice(0, limit).map((source) => (
                  <label key={sourceKey(source)} className={css.option}>
                    <input type="radio" name={splitName} checked={sourceKeySel === sourceKey(source)} disabled={locked}
                      onChange={() => setSourceKeySel(sourceKey(source))} />
                    <span className={css.optionText}>
                      <span className={css.optionName}>{source.name}</span>
                      <span className={css.muted}>
                        {projectOf(source.projectId)} · {source.title} · 第 {source.step + 1} 步
                      </span>
                      <span className={css.muted}>{source.path}:{source.line}</span>
                    </span>
                  </label>
                ))}
              </div>
              {more(sources.length)}
              <label className={css.field}>
                <span>新概念名称</span>
                <input type="text" aria-label="新概念名称" value={newName} maxLength={120} disabled={locked}
                  onChange={(e) => setNewName(e.target.value)} placeholder="输入新概念名称" />
              </label>
              <div className={css.editActions}>
                <button type="button" className={css.primary}
                  disabled={locked || !splitRequest}
                  onClick={() => void submitSplit()}>确认拆分</button>
                <button type="button" className={css.button} disabled={locked} onClick={cancel}>取消</button>
              </div>
            </div>
          ) : null}
          {error ? <p className={css.error} role="alert">{error}</p> : null}
        </div>
      ) : null}
    </section>
  );
}

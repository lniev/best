import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import type { GuideLearningRequest, GuideOverview, GuideSettings, GuideTopic } from "@best/contracts";
import type { LocalSnapshot } from "@best/desktop-sdk";
import { BookOpen, ChevronLeft, ChevronRight, FileCode2, GraduationCap, Network, Plus, RefreshCw, Search, Settings2, Sparkles, X } from "lucide-react";
import ConceptDetail from "./concept-detail";
import { conceptKey, conceptNames } from "./concept-model";
import { knowledgeMap, topicDue, topicStatus, type KnowledgeProject, type TopicBranch, type TopicFilter } from "./knowledge-model";
import css from "./knowledge.module.css";

const ConceptGraph = lazy(() => import("./concept-graph"));

type Props = {
  overview: GuideOverview;
  active: boolean;
  pending: boolean;
  projects: LocalSnapshot["projects"];
  projectId: string;
  onSettings(next: GuideSettings): void;
  onOpen(topic: GuideTopic, mode: "learn" | "teach" | "source"): void;
  onEdit(request: Extract<GuideLearningRequest, { op: "merge" | "split" }>): Promise<boolean>;
  onNew(): void;
};

const FILTERS: Record<TopicFilter, string> = { all: "全部", due: "今日到期", review: "待复习", known: "已掌握", learn: "待学" };
const DEPTHS: Record<GuideSettings["depth"], string> = { adaptive: "自适应", intro: "从基础讲", standard: "标准", deep: "进阶" };
const AUTOS: Record<GuideSettings["auto"], string> = { off: "关闭", new: "仅陌生内容", all: "每次改动" };
const STATUSES: Record<GuideTopic["status"], string> = { new: "未学习", learning: "学习中", review: "待复习", known: "已掌握" };
const KEYS = {
  filter: Object.keys(FILTERS) as TopicFilter[],
  depth: Object.keys(DEPTHS) as GuideSettings["depth"][],
  auto: Object.keys(AUTOS) as GuideSettings["auto"][],
};
const MINUTE = 60_000;
const PAGE = 60;

export default function KnowledgePanel({ overview, active, pending, projects, projectId, onSettings, onOpen, onEdit, onNew }: Props) {
  const [now, setNow] = useState(Date.now);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilter>("all");
  const [limit, setLimit] = useState(PAGE);
  const [mode, setMode] = useState<"list" | "graph">("list");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const warm = window.setTimeout(() => setNow(Date.now()), 0);
    const tick = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => { window.clearTimeout(warm); window.clearInterval(tick); };
  }, [active]);

  const knownProjects = useMemo<KnowledgeProject[]>(
    () => (Array.isArray(projects) ? projects.map(({ id, name, alias, authorized }) => ({ id, name, alias, authorized })) : []),
    [projects],
  );
  const map = useMemo(
    () => knowledgeMap(overview.topics, query, filter, now, limit, knownProjects),
    [overview.topics, query, filter, now, limit, knownProjects],
  );
  const projectOf = (id: string) => map.projects?.get(id)?.label ?? "不可用项目";
  const { settings } = overview;
  const available = map.available;
  const selected = useMemo(
    () => (selectedKey === null ? undefined : available.find((t) => conceptKey(t) === selectedKey)),
    [available, selectedKey],
  );
  const center = selected ?? map.shown[0];
  const locked = pending || !active;
  const conceptLabel = (t: GuideTopic) => {
    const name = conceptNames(t)[0] ?? t.concept;
    const category = t.definition?.category?.trim();
    const project = projectOf(t.projectId);
    return `${name} · ${category ? `${category} · ` : ""}${project}「${t.title}」`;
  };
  const total = map.known + map.study + map.due;
  const empty = total === 0;
  const settingTarget = projectOf(projectId);
  const next = map.next;
  const rest = Math.max(0, map.visible - limit);
  const pct = total > 0 ? Math.min(100, (map.known / total) * 100) : 0;
  const pick = <T extends string>(keys: T[], value: string) => keys.find((k) => k === value);
  const reset = () => { setQuery(""); setFilter("all"); setSelectedKey(null); setLimit(PAGE); };
  const search = (value: string) => { if (pending) return; setQuery(value); setSelectedKey(null); setLimit(PAGE); };
  const choose = (value: TopicFilter) => { if (pending) return; setFilter(value); setSelectedKey(null); setLimit(PAGE); };
  const selectTopic = (topic: GuideTopic) => {
    if (locked) return;
    setQuery(""); setFilter("all"); setLimit(PAGE); setSelectedKey(conceptKey(topic));
  };
  const backToList = () => { if (pending) return; setMode("list"); setSelectedKey(null); };
  const openGraph = () => { if (pending) return; setMode("graph"); };

  return (
    <section className={css.root} data-active={active} aria-label="知识地图">
      <header className={css.head}>
        <div className={css.stats}>
          <span>共 <strong>{total}</strong> 个知识点</span>
          <span data-tone="known">已掌握 {map.known}</span>
          <span data-tone="due">待复习 {map.due}{map.overdue > 0 && `（已到期 ${map.overdue}）`}</span>
          <span>待学 {map.study}</span>
        </div>
        <div className={css.bar} role="progressbar" aria-label="掌握进度" aria-valuemin={0} aria-valuemax={total} aria-valuenow={map.known}>
          <span style={{ width: `${pct}%` }} />
        </div>
        {empty ? (
          <button type="button" className={css.primary} disabled={pending} onClick={onNew}><Plus size={13} aria-hidden="true" />新建导读</button>
        ) : next ? (
          <button type="button" className={css.primary} disabled={pending} onClick={() => onOpen(next, "teach")}>
            <RefreshCw size={13} aria-hidden="true" />开始复习
          </button>
        ) : null}
      </header>

      <div className={css.controls}>
        <details className={css.settings}>
          <summary><Settings2 size={13} aria-hidden="true" />学习设置<ChevronRight size={13} aria-hidden="true" className={css.chev} /></summary>
          <div className={css.settingsBody}>
            <label><span>讲解深度</span>
              <select aria-label="讲解深度" value={settings.depth} disabled={pending} onChange={(e) => {
                const depth = pick(KEYS.depth, e.target.value);
                if (depth && depth !== settings.depth) onSettings({ ...settings, depth });
              }}>
                {KEYS.depth.map((k) => <option key={k} value={k}>{DEPTHS[k]}</option>)}
              </select>
            </label>
            <label><span>开发后导读</span>
              <select aria-label="开发后导读" value={settings.auto} disabled={pending} onChange={(e) => {
                const auto = pick(KEYS.auto, e.target.value);
                if (auto && auto !== settings.auto) onSettings({ ...settings, auto });
              }}>
                {KEYS.auto.map((k) => <option key={k} value={k}>{AUTOS[k]}</option>)}
              </select>
            </label>
            <p>仅对项目「{settingTarget}」生效。导读随当前任务生成，不会额外发起 AI 请求。</p>
          </div>
        </details>
        <div className={css.searchBox}>
          <Search size={13} aria-hidden="true" />
          <input type="search" value={query} placeholder="搜索知识点、别名、学习目标、项目、导读或路径" aria-label="搜索知识点" disabled={pending} onChange={(e) => search(e.target.value)} />
          {query !== "" && <button type="button" className={css.clear} aria-label="清空搜索" disabled={pending} onClick={() => search("")}><X size={12} aria-hidden="true" /></button>}
        </div>
        <div className={css.filters} role="group" aria-label="筛选知识点">
          {KEYS.filter.map((k) => (
            <button key={k} type="button" aria-pressed={filter === k} disabled={pending} onClick={() => choose(k)}>{FILTERS[k]}</button>
          ))}
        </div>
        <div className={css.modes} role="group" aria-label="查看方式">
          <button type="button" aria-label="项目列表" aria-pressed={mode === "list"} disabled={pending} onClick={backToList}><BookOpen size={12} aria-hidden="true" />项目列表</button>
          <button type="button" aria-label="知识图谱" aria-pressed={mode === "graph"} disabled={pending} onClick={openGraph}><Network size={12} aria-hidden="true" />知识图谱</button>
        </div>
      </div>

      <div className={css.body}>
        {empty ? (
          <p className={css.hint}>为项目生成导读后，知识点会在这里按项目与目录汇总。</p>
        ) : mode === "graph" ? (
          center ? (
            <>
              <div className={css.graphBar}>
                {map.shown.length > 1 && (
                  <div className={css.picker}>
                    <button type="button" className={css.step} aria-label="上一个概念" disabled={locked} onClick={() => {
                      const i = map.shown.findIndex((t) => conceptKey(t) === conceptKey(center));
                      const prev = i > 0 ? map.shown[i - 1] : map.shown[map.shown.length - 1];
                      if (prev) setSelectedKey(conceptKey(prev));
                    }}><ChevronLeft size={12} aria-hidden="true" />上一个概念</button>
                    <select aria-label="切换中心概念" value={conceptKey(center)} disabled={locked} onChange={(e) => setSelectedKey(e.target.value)}>
                      {map.shown.map((t) => <option key={conceptKey(t)} value={conceptKey(t)}>{conceptLabel(t)}</option>)}
                      {!map.shown.some((t) => conceptKey(t) === conceptKey(center)) && (
                        <option key={conceptKey(center)} value={conceptKey(center)}>{conceptLabel(center)}</option>
                      )}
                    </select>
                  </div>
                )}
              </div>
              <Suspense fallback={<p className={css.hint}>正在加载知识图谱…</p>}>
                <ConceptGraph key={conceptKey(center)} topic={center} topics={available} active={!locked} onSelect={selectTopic} />
              </Suspense>
              <ConceptDetail
                key={conceptKey(center)}
                topic={center}
                topics={available}
                projectId={projectId}
                projectOf={projectOf}
                pending={locked}
                onEdit={onEdit}
                onOpen={onOpen}
                onSelect={selectTopic}
                onClose={backToList}
              />
            </>
          ) : <p className={css.hint}>没有符合条件的知识点<button type="button" className={css.link} disabled={pending} onClick={reset}>清空搜索和筛选</button></p>
        ) : selected ? (
          <ConceptDetail
            key={conceptKey(selected)}
            topic={selected}
            topics={available}
            projectId={projectId}
            projectOf={projectOf}
            pending={locked}
            onEdit={onEdit}
            onOpen={onOpen}
            onSelect={selectTopic}
            onClose={backToList}
          />
        ) : map.visible === 0 ? (
          <p className={css.hint}>没有符合条件的知识点<button type="button" className={css.link} disabled={pending} onClick={reset}>清空搜索和筛选</button></p>
        ) : (
          <fieldset className={css.treeGroup} disabled={pending}>
            {rest > 0 && <p className={css.partial}>已显示 {Math.min(limit, map.visible)} / {map.visible} 个知识点</p>}
            <ul key={JSON.stringify([query, filter])} className={css.tree} aria-label="目录树">
              {map.branches.map((b) => <li key={`${b.projectId ?? ""}:${b.path}:${b.name}`} data-project={b.projectId !== undefined || undefined}><Branch branch={b} depth={0} now={now} onOpen={onOpen} onDetail={selectTopic} projectOf={projectOf} /></li>)}
            </ul>
            {rest > 0 && <button type="button" className={css.more} disabled={pending} onClick={() => setLimit((n) => n + PAGE)}>加载更多（剩余 {rest} 个）</button>}
          </fieldset>
        )}
      </div>
    </section>
  );
}

type OpenFn = (topic: GuideTopic, mode: "learn" | "teach" | "source") => void;
type DetailFn = (topic: GuideTopic) => void;
type ProjectLabelFn = (id: string) => string;

function Branch({ branch, depth, now, onOpen, onDetail, projectOf }: { branch: TopicBranch; depth: number; now: number; onOpen: OpenFn; onDetail: DetailFn; projectOf: ProjectLabelFn }) {
  return (
    <details open className={css.branch} data-depth={Math.min(depth, 4)} data-project={branch.projectId !== undefined || undefined}>
      <summary>
        <ChevronRight size={13} aria-hidden="true" className={css.chev} />
        <span className={css.name} title={branch.name} data-project-name={branch.projectId !== undefined || undefined}>{branch.name}</span>
        <span className={css.meta}>
          {branch.due > 0 && <span className={css.due}>{branch.due} 待复习</span>}
          <span>{branch.known}/{branch.count}</span>
        </span>
      </summary>
      {branch.topics.length > 0 && (
        <ul className={css.topics}>
          {branch.topics.map((t) => <li key={conceptKey(t)}><Topic topic={t} now={now} onOpen={onOpen} onDetail={onDetail} projectOf={projectOf} /></li>)}
        </ul>
      )}
      {branch.children.length > 0 && (
        <ul className={css.sub}>
          {branch.children.map((c) => <li key={`${c.path}:${c.name}`}><Branch branch={c} depth={depth + 1} now={now} onOpen={onOpen} onDetail={onDetail} projectOf={projectOf} /></li>)}
        </ul>
      )}
    </details>
  );
}

function Topic({ topic, now, onOpen, onDetail, projectOf }: { topic: GuideTopic; now: number; onOpen: OpenFn; onDetail: DetailFn; projectOf: ProjectLabelFn }) {
  const status = topicStatus(topic, now);
  const due = topicDue(topic, now);
  const where = `${topic.path}:${topic.line}`;
  const project = projectOf(topic.projectId);
  const names = conceptNames(topic);
  const aliases = names.slice(1, 3).join("、");
  const category = topic.definition?.category?.trim() ?? "";
  return (
    <article className={css.topic} data-status={status}>
      <div className={css.row}>
        <h3>
          <button type="button" className={css.conceptBtn} aria-label={`概念详情 ${topic.concept}`} data-concept-id={topic.conceptId} title={aliases ? `${topic.concept}（别名：${aliases}）` : topic.concept} onClick={() => onDetail(topic)}>
            <BookOpen size={12} aria-hidden="true" />{topic.concept}
          </button>
          {(category !== "" || aliases !== "") && (
            <span className={css.alias} title={aliases || category}>
              {category !== "" && <span className={css.category}>{category}</span>}
              {category !== "" && aliases !== "" && " · "}
              {aliases !== "" && <>别名：{aliases}</>}
            </span>
          )}
        </h3>
        <span className={css.status}>{STATUSES[status]}</span>
      </div>
      <p className={css.info}>
        {due !== "" && <span><BookOpen size={11} aria-hidden="true" />{due === "已到期" ? due : `下次复习 ${due}`}</span>}
        <span>复习 {topic.reps} 次</span>
        <span>出现 {topic.occurrences} 次</span>
      </p>
      <p className={css.clamp}>
        <BookOpen size={11} aria-hidden="true" />
        <span className={css.label}>所属项目</span>
        <span title={project}>{project}</span>
      </p>
      <p className={css.clamp}>
        <BookOpen size={11} aria-hidden="true" />
        <span className={css.label}>来源导读</span>
        <span title={`${topic.title}（${where}）`}>{topic.title}</span>
      </p>
      <p className={css.clamp}>
        <FileCode2 size={11} aria-hidden="true" />
        <span className={css.label}>源码位置</span>
        <span className={css.code} title={where}>{where}</span>
      </p>
      <div className={css.actions}>
        <button type="button" className={css.action} aria-label={`学习 ${topic.concept}`} onClick={() => onOpen(topic, "learn")}><GraduationCap size={13} aria-hidden="true" />学习</button>
        <button type="button" className={css.action} aria-label={`讲给 AI 听 ${topic.concept}`} onClick={() => onOpen(topic, "teach")}><Sparkles size={13} aria-hidden="true" />讲给 AI 听</button>
        <button type="button" className={css.action} aria-label={`查看源码 ${topic.concept}`} onClick={() => onOpen(topic, "source")}><FileCode2 size={13} aria-hidden="true" />查看源码</button>
      </div>
    </article>
  );
}

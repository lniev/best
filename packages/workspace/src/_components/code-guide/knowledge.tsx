import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from "react";
import type { GuideLearningRequest, GuideOverview, GuideSettings, GuideTopic } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import { BookOpen, ChevronLeft, ChevronRight, FileCode2, Folder, GraduationCap, Network, Plus, RefreshCw, Settings2, Sparkles } from "lucide-react";
import { ManagementBadge, ManagementFilters, ManagementNotice, ManagementRow, ManagementSearch, ManagementSelect } from "../management";
import { ToolTabButton, ToolTabs, ToolToolbar } from "../tool-panel";
import ConceptDetail from "./concept-detail";
import { conceptKey, conceptNames } from "./concept-model";
import { knowledgeMap, topicDue, topicStatus, type KnowledgeProject, type TopicBranch, type TopicFilter } from "./knowledge-model";
import css from "./knowledge.module.css";

const ConceptGraph = lazy(() => import("./concept-graph"));

type Props = {
  overview: GuideOverview;
  active: boolean;
  pending: boolean;
  projects: readonly KnowledgeProject[];
  projectId: string;
  initialFilter?: TopicFilter;
  hideSettings?: boolean;
  onSettings?(next: GuideSettings): void;
  onOpen(topic: GuideTopic, mode: "learn" | "teach" | "source"): void;
  onEdit?(request: Extract<GuideLearningRequest, { op: "merge" | "split" }>): Promise<boolean>;
  onNew?(): void;
};

const FILTERS: Record<TopicFilter, string> = { all: "全部", due: "今日到期", review: "待复习", known: "已掌握", learn: "待学" };
const DEPTHS: Record<GuideSettings["depth"], string> = { adaptive: "自适应", intro: "从基础讲", standard: "标准", deep: "进阶" };
const AUTOS: Record<GuideSettings["auto"], string> = { off: "关闭", new: "仅陌生内容", all: "每次改动" };
const STATUSES: Record<GuideTopic["status"], string> = { new: "未学习", learning: "学习中", review: "待复习", known: "已掌握" };
const FILTER_OPTIONS = (Object.keys(FILTERS) as TopicFilter[]).map(value => ({ value, label: FILTERS[value] }));
const PAGE = 60;

export default function KnowledgePanel({
  overview, active, pending, projects, projectId, initialFilter = "all", hideSettings,
  onSettings, onOpen, onEdit, onNew,
}: Props) {
  const [now, setNow] = useState(Date.now);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilter>(initialFilter);
  const [limit, setLimit] = useState(PAGE);
  const [mode, setMode] = useState<"list" | "graph">("list");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const panel = useId();
  const listTrigger = useRef<HTMLButtonElement>(null);
  const lastTopic = useRef<HTMLButtonElement | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    const warm = window.setTimeout(() => setNow(Date.now()), 0);
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => { window.clearTimeout(warm); window.clearInterval(tick); };
  }, [active]);

  const map = useMemo(
    () => knowledgeMap(overview.topics, query, filter, now, limit, projects),
    [overview.topics, query, filter, now, limit, projects],
  );
  const projectOf = (id: string) => map.projects?.get(id)?.label ?? "不可用项目";
  const selected = selectedKey === null ? undefined : map.available.find(t => conceptKey(t) === selectedKey);
  const graph = mode === "graph";
  const current = selected ?? (graph ? map.shown[0] : undefined);
  // Following a relation may leave the current filter. Keep the matching
  // choices available so the reader can get back without resetting search.
  const centers = current && !map.shown.includes(current) ? [...map.shown, current] : map.shown;
  const locked = pending || !active;
  const total = map.known + map.study + map.due;
  const next = map.next;
  const rest = map.visible - map.shown.length;
  const { settings } = overview;

  function resetSelection() {
    setSelectedKey(null);
    setLimit(PAGE);
  }
  function choose(value: TopicFilter) {
    setFilter(value);
    resetSelection();
  }
  function selectTopic(topic: GuideTopic, trigger?: HTMLButtonElement) {
    if (trigger) lastTopic.current = trigger;
    setSelectedKey(conceptKey(topic));
    if (!graph) requestAnimationFrame(() => content.current?.focus());
  }
  function showList() {
    setMode("list");
    setSelectedKey(null);
  }
  function backToList() {
    showList();
    requestAnimationFrame(() => {
      const target = lastTopic.current;
      if (target?.isConnected && target.getClientRects().length) target.focus();
      else listTrigger.current?.focus();
    });
  }
  function changeSettings<K extends keyof GuideSettings>(key: K, value: GuideSettings[K]) {
    if (!locked && value !== settings[key]) onSettings?.({ ...settings, [key]: value });
  }
  function step(delta: number) {
    if (!current) return;
    const index = centers.indexOf(current);
    const nextTopic = centers[(index + delta + centers.length) % centers.length];
    if (nextTopic) selectTopic(nextTopic);
  }
  function conceptLabel(topic: GuideTopic) {
    return [topic.concept, topic.definition?.category, projectOf(topic.projectId), topic.title].filter(Boolean).join(" · ");
  }

  return (
    <section className={css.root} data-active={active} aria-label="知识地图" aria-busy={pending || undefined}>
      <div className={css.overview}>
        <div className={css.summary}>
          <div className={css.stats}>
            <strong>{total} 个知识点</strong>
            <span>已掌握 {map.known}</span>
            <span>待复习 {map.due}{map.overdue > 0 && `（已到期 ${map.overdue}）`}</span>
            <span>待学 {map.study}</span>
          </div>
          {total > 0 && <progress className={css.progress} aria-label="掌握进度" value={map.known} max={total} />}
        </div>
        {next && (
          <Button type="button" disabled={locked} title={next.concept} onClick={() => onOpen(next, "teach")}>
            <RefreshCw aria-hidden />开始复习
          </Button>
        )}
      </div>

      <ToolToolbar density="inherit" actions={!hideSettings && onSettings && (
        <Popover.Root>
          <Popover.Trigger render={<IconButton aria-label="学习设置" title="学习设置" disabled={!active} />}>
            <Settings2 aria-hidden />
          </Popover.Trigger>
          <Popover.Content aria-label="学习设置" className={css.settings} positioner={{ align: "end" }}>
            <Popover.Title>学习设置</Popover.Title>
            <Popover.Description>仅对项目「{projectOf(projectId)}」生效。知识点和学习进度跨项目共用。</Popover.Description>
            <label>讲解深度
              <ManagementSelect value={settings.depth} disabled={locked}
                onChange={event => changeSettings("depth", event.currentTarget.value as GuideSettings["depth"])}>
                {Object.entries(DEPTHS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </ManagementSelect>
            </label>
            <label>开发后导读
              <ManagementSelect value={settings.auto} disabled={locked}
                onChange={event => changeSettings("auto", event.currentTarget.value as GuideSettings["auto"])}>
                {Object.entries(AUTOS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </ManagementSelect>
            </label>
            <p>导读随当前任务生成，不会额外发起 AI 请求。</p>
          </Popover.Content>
        </Popover.Root>
      )}>
        <ToolTabs label="查看方式">
          <ToolTabButton ref={listTrigger} selected={!graph} aria-controls={panel} disabled={locked} onClick={showList}>
            <BookOpen aria-hidden />项目列表
          </ToolTabButton>
          <ToolTabButton selected={graph} aria-controls={panel} disabled={locked} onClick={() => setMode("graph")}>
            <Network aria-hidden />知识图谱
          </ToolTabButton>
        </ToolTabs>
      </ToolToolbar>

      {total > 0 && (
        <div className={css.controls}>
          <ManagementSearch label="搜索知识点" inputRef={searchBox} className={css.search}
            value={query} disabled={locked} placeholder="搜索知识点、别名、项目或路径"
            onChange={value => { setQuery(value); resetSelection(); }} />
          <div className={css.filters}>
            <ManagementFilters label="筛选知识点" options={FILTER_OPTIONS} value={filter} onChange={choose} disabled={locked} />
          </div>
          <ManagementSelect className={css.select} aria-label="筛选知识点" value={filter} disabled={locked}
            onChange={event => choose(event.currentTarget.value as TopicFilter)}>
            {FILTER_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </ManagementSelect>
        </div>
      )}

      <div className={css.body} id={panel} role="tabpanel" ref={content} tabIndex={-1}
        aria-label={graph ? "知识图谱" : "项目列表"}
        onKeyDown={event => {
          if (!current || locked || event.key !== "Escape" || event.defaultPrevented ||
              event.nativeEvent.isComposing || event.keyCode === 229 || (event.target as HTMLElement).closest("dialog")) return;
          event.preventDefault();
          event.stopPropagation();
          backToList();
        }}>
        {total === 0 ? (
          <ManagementNotice actions={onNew && (
            <Button type="button" disabled={locked} onClick={onNew}><Plus aria-hidden />新建导读</Button>
          )}>暂无知识点。导读中的知识点会按项目和目录汇总。</ManagementNotice>
        ) : !current && !map.visible ? (
          <ManagementNotice actions={
            <Button type="button" variant="outline" onClick={() => {
              setQuery(""); choose("all"); searchBox.current?.focus();
            }}>清空搜索和筛选</Button>
          }>没有符合条件的知识点</ManagementNotice>
        ) : null}

        {graph && current && (
          <>
            {centers.length > 1 && (
              <div className={css.picker}>
                <IconButton aria-label="上一个概念" title="上一个概念" disabled={locked} onClick={() => step(-1)}><ChevronLeft aria-hidden /></IconButton>
                <ManagementSelect aria-label="切换中心概念" value={conceptKey(current)} disabled={locked} onChange={event => setSelectedKey(event.currentTarget.value)}>
                  {centers.map(topic => <option key={conceptKey(topic)} value={conceptKey(topic)}>{conceptLabel(topic)}</option>)}
                </ManagementSelect>
                <IconButton aria-label="下一个概念" title="下一个概念" disabled={locked} onClick={() => step(1)}><ChevronRight aria-hidden /></IconButton>
              </div>
            )}
            <Suspense fallback={<ManagementNotice>正在加载知识图谱…</ManagementNotice>}>
              <ConceptGraph key={conceptKey(current)} topic={current} topics={map.available} active={!locked} onSelect={selectTopic} />
            </Suspense>
          </>
        )}

        {current && (
          <ConceptDetail key={conceptKey(current)} topic={current} topics={map.available}
            projectId={projectId} projectOf={projectOf} pending={locked} onEdit={onEdit}
            onOpen={onOpen} onSelect={selectTopic} onClose={backToList} />
        )}

        {map.visible > 0 && (
          <div hidden={!!current}>
            {rest > 0 && <p className={css.partial}>已显示 {map.shown.length} / {map.visible} 个知识点</p>}
            <fieldset className={css.treeGroup} disabled={locked}>
              <ul key={JSON.stringify([query, filter])} className={css.tree} aria-label="目录树">
                {map.branches.map(branch => (
                  <li key={branch.projectId ?? branch.path}>
                    <Branch branch={branch} depth={0} now={now} onOpen={onOpen} onDetail={selectTopic} />
                  </li>
                ))}
              </ul>
              {rest > 0 && (
                <Button type="button" variant="outline" onClick={() => setLimit(n => n + PAGE)}>加载更多（剩余 {rest} 个）</Button>
              )}
            </fieldset>
          </div>
        )}
      </div>
    </section>
  );
}

type TreeProps = {
  now: number;
  onOpen: Props["onOpen"];
  onDetail(topic: GuideTopic, trigger: HTMLButtonElement): void;
};

function Branch({ branch, depth, ...props }: TreeProps & { branch: TopicBranch; depth: number }) {
  return (
    <details open className={css.branch} data-depth={Math.min(depth, 3)} data-project={branch.projectId !== undefined || undefined}>
      <summary>
        <ChevronRight aria-hidden className={css.chev} />
        {branch.projectId && <Folder aria-hidden />}
        <bdi className={css.name} title={branch.name}>{branch.name}</bdi>
        <span className={css.meta}>
          {branch.due > 0 && <span className={css.due}>{branch.due} 待复习</span>}
          <span aria-label={`已掌握 ${branch.known} 个，共 ${branch.count} 个`}>{branch.known}/{branch.count}</span>
        </span>
      </summary>
      {branch.topics.map(topic => <Topic key={conceptKey(topic)} topic={topic} {...props} />)}
      {branch.children.map(child => <Branch key={child.path} branch={child} depth={depth + 1} {...props} />)}
    </details>
  );
}

function Topic({ topic, now, onOpen, onDetail }: TreeProps & { topic: GuideTopic }) {
  const status = topicStatus(topic, now);
  const due = topicDue(topic, now);
  const where = `${topic.path}:${topic.line}`;
  const aliases = conceptNames(topic).slice(1, 3).join("、");
  return (
    <ManagementRow data-status={status} data-concept-id={topic.conceptId}
      title={topic.concept}
      badges={<ManagementBadge tone={status === "known" ? "success" : status === "review" ? "warning" : "neutral"}>{STATUSES[status]}</ManagementBadge>}
      trigger={{
        "aria-label": `概念详情 ${topic.concept}`,
        title: aliases ? `${topic.concept}（别名：${aliases}）` : topic.concept,
        onClick: event => onDetail(topic, event.currentTarget),
      }}
      description={
        <>
          <span className={css.info}>
            {due && <span>{due === "已到期" ? due : `下次复习 ${due}`}</span>}
            <span>复习 {topic.reps} 次</span><span>出现 {topic.occurrences} 次</span>
          </span>
          <span className={css.origin} title={`${topic.title} · ${where}`}>{topic.title} · <bdi>{where}</bdi></span>
        </>
      }
      actions={
        <div className={css.actions}>
          <Button type="button" variant="outline" aria-label={`学习 ${topic.concept}`} onClick={() => onOpen(topic, "learn")}><GraduationCap aria-hidden />学习</Button>
          <Button type="button" variant="ghost" aria-label={`讲给 AI 听 ${topic.concept}`} onClick={() => onOpen(topic, "teach")}><Sparkles aria-hidden />讲给 AI 听</Button>
          <Button type="button" variant="ghost" aria-label={`查看源码 ${topic.concept}`} onClick={() => onOpen(topic, "source")}><FileCode2 aria-hidden />查看源码</Button>
        </div>
      } />
  );
}

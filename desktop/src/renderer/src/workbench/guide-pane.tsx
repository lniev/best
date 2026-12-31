/// <reference types="vite/client" />
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { ManagementFilters, ManagementSelect, ManagementNotice } from "@best/workspace/management";
import { BookOpenText, Map as MapIcon } from "lucide-react";
import type {
  CodeGuide,
  CodeGuidePosition,
  CodeGuideRequest,
  GuideSettings,
  GuideTopic,
} from "@best/contracts";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import { GuideViews, KnowledgePanel } from "@best/workspace/code-guide";
import {
  GuideContext,
  resolveGuideSource,
  visibleGuideOverview,
} from "./guide-context";
import { useLearning, type LearningSession } from "./code-guide/use-learning";
import type { ToolTab } from "./tool-groups";
import styles from "./guide-pane.module.css";

type GuideTab = Extract<ToolTab, { kind: "guide" }>;

type Props = {
  tab: GuideTab;
  active: boolean;
  blocked: boolean;
  snapshot: LocalSnapshot;
  bridge: LocalAgentBridge;
  onPosition(position: CodeGuidePosition): void;
  onGuideInput(
    projectId: string,
    conversationId: string | undefined,
    text: string,
    request: boolean,
  ): Promise<boolean>;
};

const REQUEST_FAILED = "无法加载代码导读，请稍后重试。";

type FocusKey =
  | "overall"
  | "sequence"
  | "dataflow"
  | "database"
  | "dependency"
  | "compare";

const FOCUS_OPTIONS: {
  value: FocusKey;
  label: string;
  tip: string;
  defaultQuestion: string;
}[] = [
  {
    value: "overall",
    label: "整体架构",
    tip: "先看模块分工，再看主要调用链，点击节点直达代码。",
    defaultQuestion: "从主要入口讲解当前项目的模块和调用链",
  },
  {
    value: "sequence",
    label: "时序图",
    tip: "从调用入口跟到最终写入的数据。",
    defaultQuestion: "画出主要业务流程的调用时序，说明每一步由谁发起、谁响应",
  },
  {
    value: "dataflow",
    label: "数据流图",
    tip: "数据从哪进来，经过哪些处理和转换，最后存到哪里。",
    defaultQuestion: "梳理关键数据从输入到落库的流转路径和转换环节",
  },
  {
    value: "database",
    label: "数据库关系图",
    tip: "表之间怎么关联，哪些字段是外键或冗余。",
    defaultQuestion: "梳理核心数据表及表之间的关联关系",
  },
  {
    value: "dependency",
    label: "依赖分析",
    tip: "找出这些文件依赖谁，改了它又会影响谁。",
    defaultQuestion: "分析当前功能相关的 TS/JS 文件之间的直接依赖。",
  },
  {
    value: "compare",
    label: "架构对比",
    tip: "对比改动前后的文件依赖，找出新增和移除的关系。",
    defaultQuestion: "分析本次改动相对 Git 基线的依赖变化、原因和影响",
  },
];

const FOCUS_PREFIX = /^(架构|时序图|数据流图|数据库关系图|依赖分析|架构对比)[：:]/;

type KnowledgeProps = {
  tab: GuideTab;
  active: boolean;
  blocked: boolean;
  snapshot: LocalSnapshot;
  bridge: LocalAgentBridge;
  learning: LearningSession;
  onClose(): void;
  onNew?(): void;
};

export function GuidePane(props: Props) {
  const { tab, bridge, snapshot, active } = props;
  const learning = useLearning(
    bridge,
    tab.projectId,
    active &&
      snapshot.projects.some((p) => p.id === tab.projectId && p.authorized),
    snapshot,
  );
  const overview = useMemo(
    () => visibleGuideOverview(snapshot, learning.overview),
    [snapshot, learning.overview],
  );
  const mapLearning = useMemo(
    () => ({ ...learning, overview }),
    [learning, overview],
  );
  const [readingMap, setReadingMap] = useState(false);
  const hasTask = tab.taskId !== undefined;
  const hasGuide = tab.guideId !== undefined;
  if (hasTask && hasGuide && readingMap)
    return (
      <KnowledgeView {...props} learning={mapLearning} onClose={() => setReadingMap(false)} />
    );
  if (hasTask && hasGuide)
    return (
      <BoundGuide
        {...props}
        openMap={() => setReadingMap(true)}
        taskId={tab.taskId!}
        guideId={tab.guideId!}
        learning={mapLearning}
      />
    );
  if (!hasTask && !hasGuide)
    return <GuideEntry {...props} learning={mapLearning} />;
  return (
    <div className={styles.map} data-kind="guide" data-density="compact" aria-label="知识地图">
      <header className={styles.mapHead}>
        <div className={styles.mapTitle}>
          <h2>代码导读</h2>
        </div>
      </header>
      <div className={styles.mapState} role="alert">
        <p className={styles.error}>代码导读信息不完整，无法打开。</p>
      </div>
    </div>
  );
}

function locateSource(
  guide: CodeGuide,
  topic: GuideTopic,
): { file: number; note: number } | null {
  const path = topic.path.replace(/\\/g, "/").replace(/^\.\//, "");
  const step = guide.steps[topic.step];
  if (!step) return null;
  const files = step.files
    .map((data, file) => ({
      file,
      path: data.path.replace(/\\/g, "/").replace(/^\.\//, ""),
      data,
    }))
    .filter((f) => f.path === path);
  let pick: { file: number; note: number; distance: number } | null = null;
  for (const { file, data } of files) {
    for (const [index, note] of data.notes.entries()) {
      const end = note.endLine ?? note.line;
      const dist =
        topic.line < note.line
          ? note.line - topic.line
          : topic.line > end
            ? topic.line - end
            : 0;
      if (!pick || dist < pick.distance)
        pick = { file, note: index, distance: dist };
    }
  }
  return pick ? { file: pick.file, note: pick.note } : null;
}

function KnowledgeView({
  tab,
  active,
  blocked,
  snapshot,
  bridge,
  learning,
  onClose,
  onNew,
}: KnowledgeProps) {
  const openGuide = useContext(GuideContext);
  const projectId = tab.projectId;
  const project = snapshot.projects.find((p) => p.id === projectId);
  const authorized = !!project?.authorized;
  const overview = learning.overview;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();
  const latest = useRef({
    snapshot,
    active,
    blocked,
    bridge,
    projectId,
    mounted: false,
    ticket: 0,
  });
  useLayoutEffect(() => {
    latest.current.snapshot = snapshot;
    latest.current.active = active;
    latest.current.blocked = blocked;
    latest.current.bridge = bridge;
    latest.current.projectId = projectId;
  }, [snapshot, active, blocked, bridge, projectId]);
  useLayoutEffect(() => {
    const owner = latest.current;
    owner.mounted = true;
    return () => {
      owner.mounted = false;
      owner.ticket += 1;
    };
  }, [active, blocked, bridge, projectId, snapshot.userId, authorized]);
  const usable = active && !blocked && authorized && !!openGuide && !opening;
  const invalid = "对应的导读已失效或不可用";

  const openTopic = async (
    topic: GuideTopic,
    mode: "learn" | "teach" | "source",
  ) => {
    if (!usable || !openGuide) return;
    const now = latest.current;
    const currentProject = now.snapshot.projects.find(
      (p) => p.id === now.projectId,
    );
    const resolved = resolveGuideSource(now.snapshot, topic);
    if (
      !now.active ||
      now.blocked ||
      !currentProject?.authorized ||
      !resolved ||
      topic.step >= resolved.summary.steps
    )
      return setError(invalid);
    setError(undefined);
    if (mode !== "source") {
      if (tab.guideId === resolved.summary.id) onClose();
      openGuide(resolved.task, resolved.summary, {
        view: "learn",
        step: topic.step,
        study: topic.step,
        file: 0,
        note: 0,
        mode: "diff",
        phase: "predict",
        practiceDone: false,
        teach: mode === "teach",
      });
      return;
    }
    const ticket = ++latest.current.ticket;
    setOpening(true);
    try {
      const request: CodeGuideRequest = {
        projectId: topic.projectId,
        conversationId: topic.conversationId,
        taskId: topic.taskId,
        guideId: topic.guideId,
      };
      const guide = await latest.current.bridge.readCodeGuide(request);
      const now = latest.current;
      if (!now.mounted || now.ticket !== ticket) return;
      if (
        !now.active ||
        now.blocked ||
        now.snapshot.userId !== snapshot.userId ||
        now.bridge !== bridge ||
        now.projectId !== projectId
      ) {
        return;
      }
      if (!openGuide) return;
      if (guide.id !== topic.guideId) {
        setError(invalid);
        return;
      }
      const checkProject = now.snapshot.projects.find(
        (p) => p.id === projectId,
      );
      const check = resolveGuideSource(now.snapshot, topic);
      if (
        !checkProject?.authorized ||
        !check ||
        topic.step >= check.summary.steps
      ) {
        setError(invalid);
        return;
      }
      const located = locateSource(guide, topic);
      if (!located) {
        setError("导读中未找到该知识点的源码位置");
        return;
      }
      if (tab.guideId === check.summary.id) onClose();
      openGuide(check.task, check.summary, {
        view: "source",
        step: topic.step,
        file: located.file,
        note: located.note,
        mode: "diff",
        line: topic.line,
      });
    } catch {
      const now = latest.current;
      if (!now.mounted || now.ticket !== ticket) return;
      if (now.active && !now.blocked) setError("无法定位源码，请稍后重试");
    } finally {
      const now = latest.current;
      if (now.mounted && now.ticket === ticket) setOpening(false);
    }
  };

  const heading = (
    <header className={styles.mapHead}>
      <Button variant="ghost"
        type="button"
        className={styles.back}
        aria-label="返回导读"
        onClick={onClose}
      >
        <BookOpenText size={14} aria-hidden="true" />
        返回导读
      </Button>
      <div className={styles.mapTitle}>
        <h2>个人知识地图</h2>
        <span className={styles.mapScope}>全部项目</span>
      </div>
    </header>
  );
  const errorView = error && (
    <p className={styles.error} role="alert">
      {error}
    </p>
  );
  const retry = (
    <Button variant="ghost"
      type="button"
      className={styles.retry}
      onClick={() => learning.refresh()}
    >
      重试
    </Button>
  );
  const wrap = (body: ReactNode, busy = false) => (
    <div
      className={styles.map}
      data-kind="guide" data-density="compact"
      aria-label="知识地图"
      aria-busy={busy || undefined}
    >
      {heading}
      {errorView}
      {body}
    </div>
  );

  if (!authorized)
    return wrap(
      <div className={styles.mapState} role="alert">
        <p className={styles.error}>请先授权该项目目录，再查看知识地图。</p>
      </div>,
    );
  if (learning.error && !overview)
    return wrap(
      <div className={styles.mapState} role="alert">
        <p className={styles.error}>{learning.error}</p>
        {active && !blocked && retry}
      </div>,
    );
  if (!overview) {
    if (learning.pending)
      return wrap(
        <p className={styles.status}>正在加载知识地图…</p>,
        true,
      );
    return wrap(
      <div className={styles.mapState} role="alert">
        <p className={styles.error}>
          {!active || blocked
            ? "当前无法加载知识地图。"
            : !bridge.guideLearning
              ? "当前版本不支持知识地图。"
              : "暂无知识地图数据。"}
        </p>
        {active && !blocked && retry}
      </div>,
    );
  }
  return wrap(
    <div className={styles.mapBody}>
      {learning.error && <ManagementNotice tone="warning" actions={retry}>{learning.error}</ManagementNotice>}
      <KnowledgePanel
        overview={overview}
        projects={snapshot.projects}
        projectId={tab.projectId}
        active={active && !blocked}
        pending={learning.pending || opening}
        onSettings={(value: GuideSettings) => {
          if (!active || blocked || opening) return;
          void learning.settings(value);
        }}
        onOpen={(topic, mode) => void openTopic(topic, mode)}
        onEdit={learning.edit}
        onNew={onNew}
      />
    </div>,
  );
}

function GuideEntry({
  tab,
  active,
  blocked,
  snapshot,
  bridge,
  onGuideInput,
  learning,
}: Props & { learning: LearningSession }) {
  const openGuide = useContext(GuideContext);
  const [mapOpen, setMapOpen] = useState(false);
  const [mode, setMode] = useState<"code" | "arch" | "learn">("code");
  const [focus, setFocus] = useState<FocusKey>("overall");
  const [question, setQuestion] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const scope = tab.projectId;
  const conversationId = tab.conversationId;
  const project = snapshot.projects.find((p) => p.id === scope);
  const usable = !!project?.authorized && active && !blocked && !pending;
  const arch = mode === "arch";
  const learn = mode === "learn";
  const focusOption = FOCUS_OPTIONS.find((item) => item.value === focus)!;
  const overview = learning.overview;
  const badge = overview
    ? overview.due > 0
      ? `${overview.due} 待复习`
      : `${overview.total}`
    : undefined;
  const badgeText = overview
    ? overview.due > 0
      ? `全部项目有 ${overview.due} 个待复习知识点，点击打开知识地图`
      : `全部项目共 ${overview.total} 个知识点，点击打开知识地图`
    : "打开个人知识地图（全部项目）";
  const buildText = (body: string) => {
    const trimmed = body.trim();
    if (arch) {
      if (!trimmed) return `${focusOption.label}：${focusOption.defaultQuestion}`;
      return FOCUS_PREFIX.test(trimmed)
        ? trimmed
        : `${focusOption.label}：${trimmed}`;
    }
    if (learn) return /^带我学[：:]/.test(trimmed) ? trimmed : `带我学：${trimmed}`;
    return trimmed;
  };
  // Keep delayed clicks from reaching another project or conversation.
  const owner = useRef({ scope, conversationId });
  useLayoutEffect(() => {
    owner.current = { scope, conversationId };
  }, [scope, conversationId]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 2600);
    return () => clearTimeout(timer);
  }, [notice]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = question.trim();
    if (!usable || (!text && !arch)) return;
    const payload = buildText(text);
    if (
      owner.current.scope !== scope ||
      owner.current.conversationId !== conversationId
    )
      return;
    setPending(true);
    setNotice("");
    try {
      const ok = await onGuideInput(
        scope,
        conversationId,
        payload,
        true,
      );
      if (!ok) {
        setNotice("未能在当前会话带入问题，请重试。");
        return;
      }
      if (
        owner.current.scope !== scope ||
        owner.current.conversationId !== conversationId
      )
        return;
      setQuestion((current) => (current.trim() === text ? "" : current));
      setNotice("已带到原会话草稿，请在聊天中确认后发送。");
    } catch {
      setNotice("未能在当前会话带入问题，请重试。");
    } finally {
      setPending(false);
    }
  };

  if (mapOpen)
    return (
      <KnowledgeView
        key={JSON.stringify([
          snapshot.userId,
          tab.projectId,
          tab.id,
          active,
          blocked,
          !!project?.authorized,
        ])}
        tab={tab}
        active={active}
        blocked={blocked}
        snapshot={snapshot}
        bridge={bridge}
        learning={learning}
        onClose={() => setMapOpen(false)}
        onNew={() => {
          setMode("learn");
          setMapOpen(false);
        }}
      />
    );

  const archived = snapshot.archivedConversations ?? [];
  const archivedIds = new Set(archived.map((item) => item.conversationId));
  const tasks =
    conversationId && project?.authorized && !archivedIds.has(conversationId)
      ? snapshot.tasks
          .map((task, index) => ({ task, index }))
          .filter(
            ({ task }) =>
              task.projectId === scope &&
              task.conversationId === conversationId &&
              task.status === "completed" &&
              !!task.guideSummaries?.length,
          )
          .sort(
            (a, b) =>
              b.task.createdAt - a.task.createdAt || b.index - a.index,
          )
      : [];

  return (
    <div className={styles.root} data-kind="guide" data-density="compact" aria-label="代码导读">
      <div className={styles.entry}>
        <header className={styles.head}>
          <BookOpenText size={18} aria-hidden="true" />
          <h2>代码导读</h2>
          <Button variant="ghost"
            type="button"
            className={styles.mapButton}
            aria-label="知识地图"
            title={badgeText}
            onClick={() => setMapOpen(true)}
          >
            <MapIcon size={13} aria-hidden="true" />
            <span>知识地图</span>
            {badge ? <small className={styles.mapBadge}>{badge}</small> : null}
          </Button>
        </header>
        <p className={styles.desc}>
          让当前 Agent 讲解项目，导读将保存在这条会话里。知识地图汇总全部项目的学习进展。
        </p>
        <ManagementFilters label="导读方式" options={[
          { value: "code", label: "代码讲解" },
          { value: "arch", label: "架构导读" },
          { value: "learn", label: "带我学" },
        ] as const} value={mode} onChange={value => setMode(value)} />
        {arch && (
          <>
            <div className={styles.focus}>
              <ManagementSelect
                aria-label="分析重点"
                value={focus}
                onChange={(event) => setFocus(event.target.value as FocusKey)}
              >
                {FOCUS_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </ManagementSelect>
            </div>
            <p className={styles.hint}>{focusOption.tip}</p>
          </>
        )}
        {learn && (
          <p className={styles.hint}>
            拿一个真实输入先猜结果，再看代码，试试换个条件该改哪里。
          </p>
        )}
        <form
          className={styles.form}
          onSubmit={(event) => void submit(event)}
        >
          <label htmlFor={`guide-question-${tab.id}`} className={styles.sr}>
            {arch ? "模块或业务流程" : learn ? "你想学会什么" : "问题或路径"}
          </label>
          <Input
            id={`guide-question-${tab.id}`}
            type="text"
            value={question}
            placeholder={
              arch
                ? "输入模块或业务流程"
                : learn
                  ? "你想学会什么？"
                  : "输入问题或路径"
            }
            maxLength={2000}
            autoComplete="off"
            spellCheck={false}
            disabled={!usable}
            onChange={(event) => setQuestion(event.target.value)}
          />
          <Button loading={pending}
            type="submit"
            disabled={!usable || (!arch && !question.trim())}
          >
            {pending ? "带入中…" : "带到聊天"}
          </Button>
        </form>
        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {!project?.authorized && (
          <p className={styles.error}>请先授权该项目目录，再使用代码导读。</p>
        )}
        {archivedIds.has(conversationId ?? "") && (
          <p className={styles.error}>当前会话已归档，请先恢复会话。</p>
        )}
        <section className={styles.history} aria-label="历史导读">
          <h3>历史导读</h3>
          {tasks.length === 0 ? (
            <p className={styles.empty}>这条会话还没有导读。</p>
          ) : (
            <ul className={styles.list}>
              {tasks.flatMap(({ task }) => {
                const summaries = task.guideSummaries ?? [];
                return summaries.map((summary) => {
                  const label = summary.title.trim() || "代码导读";
                  return (
                    <li key={`${task.id}:${summary.id}`}>
                      <Button variant="ghost"
                        type="button"
                        disabled={!openGuide}
                        title={label}
                        onClick={() => openGuide?.(task, summary)}
                      >
                        <BookOpenText size={14} aria-hidden="true" />
                        <span className={styles.itemText}>
                          <bdi className={styles.itemTitle}>{label}</bdi>
                          <small>
                            {summary.steps} 步 · {summary.files} 个文件
                          </small>
                        </span>
                      </Button>
                    </li>
                  );
                });
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function BoundGuide({
  openMap,
  tab,
  active,
  blocked,
  snapshot,
  bridge,
  onPosition,
  onGuideInput,
  taskId,
  guideId,
  learning,
}: Props & {
  taskId: string;
  guideId: string;
  openMap(): void;
  learning: LearningSession;
}) {
  const projectId = tab.projectId;
  const conversationId = tab.conversationId;
  const project = snapshot.projects.find((p) => p.id === projectId);
  const authorized = !!project?.authorized;
  const taskValid =
    !!conversationId &&
    !!resolveGuideSource(snapshot, {
      projectId,
      conversationId,
      taskId,
      guideId,
    });
  const request = useMemo<CodeGuideRequest | undefined>(
    () =>
      authorized && conversationId && taskValid
        ? { projectId, conversationId, taskId, guideId }
        : undefined,
    [authorized, conversationId, projectId, taskId, guideId, taskValid],
  );
  const key = request
    ? [snapshot.userId, request.projectId, request.conversationId, request.taskId, request.guideId].join(":")
    : undefined;
  const canRetry = !blocked;

  // Cache the loaded guide for the exact owner tuple. Anything else is dropped immediately.
  const [loaded, setLoaded] = useState<{ key: string; guide: CodeGuide }>();
  const [failure, setFailure] = useState<{ key: string; message?: string }>();
  const [notice, setNotice] = useState<{
    key: string;
    text: string;
    error: boolean;
  }>();
  const [attempt, setAttempt] = useState(0);
  const quoteLock = useRef<number | null>(null);
  const bridgeRef = useRef(bridge);
  const quoteTicket = useRef(0);
  const quoteKey = useRef(key);
  useLayoutEffect(() => {
    quoteKey.current = key;
  }, [key]);
  useEffect(() => {
    if (quoteLock.current === null) return;
    quoteLock.current = null;
    quoteTicket.current += 1;
  }, [key]);
  useEffect(
    () => () => {
      quoteLock.current = null;
      quoteTicket.current += 1;
    },
    [],
  );
  useLayoutEffect(() => {
    bridgeRef.current = bridge;
  }, [bridge]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => {
      setNotice((old) => (old === notice ? undefined : old));
    }, 2000);
    return () => clearTimeout(timer);
  }, [notice]);

  const valid = !!key && !!request;
  if (loaded && loaded.key !== key) setLoaded(undefined);
  if (failure && failure.key !== key) setFailure(undefined);
  if (notice && notice.key !== key) setNotice(undefined);

  useEffect(() => {
    if (!key || !request || loaded?.key === key || failure?.key === key)
      return;
    let stale = false;
    Promise.resolve()
      .then(() => bridgeRef.current.readCodeGuide(request))
      .then((guide) => {
        if (stale) return;
        setFailure(undefined);
        setLoaded({ key, guide });
      })
      .catch((error: unknown) => {
        if (stale) return;
        const message =
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : undefined;
        setLoaded(undefined);
        setFailure({ key, message });
      });
    return () => {
      stale = true;
    };
  }, [key, attempt, loaded, failure, request]);

  if (!valid)
    return (
      <div className={styles.root} role="alert">
        <p className={styles.error}>
          {!project?.authorized
            ? "请先授权该项目目录，再查看代码导读。"
            : (snapshot.archivedConversations ?? []).some(
                  (item) => item.conversationId === conversationId,
                )
              ? "当前会话已归档，无法查看代码导读。"
              : failure
                ? failure.message || REQUEST_FAILED
                : "无法查看代码导读：任务与导读不匹配或已失效。"}
        </p>
      </div>
    );

  const guide = loaded?.key === key ? loaded.guide : undefined;
  if (!guide) {
    if (failure?.key === key)
      return (
        <div className={styles.root} role="alert">
          <p className={styles.error}>{failure.message || REQUEST_FAILED}</p>
          <Button variant="ghost"
            type="button"
            className={styles.retry}
            disabled={!canRetry}
            onClick={() => {
              if (!canRetry) return;
              setFailure(undefined);
              setAttempt((n) => n + 1);
            }}
          >
            重新加载
          </Button>
        </div>
      );
    return (
      <div className={styles.root} aria-busy="true">
        <p className={styles.status}>正在加载代码导读…</p>
      </div>
    );
  }

  const binding = request!;
  return (
    <div
      className={styles.reader}
      data-kind="guide" data-density="compact"
      aria-label={tab.title?.trim() || "代码导读"}
    >
      {notice && notice.key === key && (
        <p
          className={notice.error ? styles.error : styles.notice}
          role={notice.error ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
      <GuideViews
        onMap={openMap}
        key={key}
        binding={binding}
        learning={learning}
        guide={guide}
        position={tab.position}
        onPosition={onPosition}
        onQuote={(text) => {
          if (!active || blocked) return;
          if (quoteLock.current !== null) return;
          const ticket = ++quoteTicket.current;
          quoteLock.current = ticket;
          const settle = (ok: boolean) => {
            if (quoteTicket.current !== ticket) return;
            quoteLock.current = null;
            if (quoteKey.current !== key) return;
            setNotice(
              ok
                ? { key, text: "已引用到原会话", error: false }
                : {
                    key,
                    text: "无法加入原会话，请检查权限或缩短草稿后重试",
                    error: true,
                  },
            );
          };
          Promise.resolve()
            .then(() => {
              if (quoteTicket.current !== ticket) return false;
              return onGuideInput(projectId, conversationId, text, false);
            })
            .then(
              (ok) => settle(!!ok),
              () => settle(false),
            );
        }}
        active={active}
      />
    </div>
  );
}

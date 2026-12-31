import {
  Component,
  Suspense,
  lazy,
  useState,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Button, IconButton } from "@best/ui/button";
import { ToolToolbar, ToolTabs, ToolTabButton, ToolPanel } from "../tool-panel";
import { Menu } from "@best/ui/menu";
import type {
  CodeGuide,
  CodeGuidePosition,
  CodeGuideRequest,
} from "@best/contracts";
import {
  BookOpen,
  ArrowLeft,
  Ellipsis,
  Map as MapIcon,
  Database,
  FileCode2,
  GitCompareArrows,
  Network,
  Waypoints,
  Workflow,
} from "lucide-react";
import { CodeGuideReader } from "./index";
import type { LearningSession } from "./use-learning";
import css from "./guide-views.module.css";

type View = NonNullable<CodeGuidePosition["view"]>;
type Icon = typeof Network;
type Props = ComponentProps<typeof CodeGuideReader> & {
  binding: CodeGuideRequest;
  learning: LearningSession;
  onMap?(): void;
};

const ArchitecturePanel = lazy(() => import("./architecture"));
const LearnPanel = lazy(() => import("./learn"));
const TracePanel = lazy(() => import("./trace"));
const DatabasePanel = lazy(() => import("./database"));
const DependenciesPanel = lazy(() => import("./dependencies"));

const PRIMARY: { key: View; label: string; icon: Icon; architecture?: boolean }[] = [
  { key: "graph", label: "整体架构", icon: Network, architecture: true },
  { key: "flow", label: "调用链路", icon: Waypoints, architecture: true },
  { key: "source", label: "源码导读", icon: FileCode2 },
  { key: "learn", label: "知识点", icon: BookOpen },
];
const MORE: { key: View; label: string; icon: Icon; architecture?: boolean }[] = [
  { key: "sequence", label: "时序图", icon: Workflow, architecture: true },
  { key: "data", label: "数据流图", icon: Workflow, architecture: true },
  { key: "er", label: "数据库关系图", icon: Database },
  { key: "dependencies", label: "依赖分析", icon: Waypoints },
  { key: "changes", label: "架构对比", icon: GitCompareArrows },
];
const LABELS = new Map<View, string>([...PRIMARY, ...MORE].map((v) => [v.key, v.label]));
const ARCH_ONLY = new Set<View>(["graph", "flow", "sequence", "data"]);
const PARTIAL_VIEWS = new Set<View>(["er", "dependencies", "changes"]);
const LIMIT = 3000;

class LazyErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className={css.status} role="alert">
        视图暂时无法加载，请切换其他视图
      </div>
    ) : (
      this.props.children
    );
  }
}

function askQuote(guide: CodeGuide, step: number): string {
  const current = guide.steps[step];
  const { architecture } = guide;
  if (!current || !architecture) return "";
  const id = step + 1;
  const edges = architecture.edges
    .filter((e) => e.from === id || e.to === id)
    .map((e) => {
      const otherId = e.from === id && e.to !== id ? e.to : e.from;
      const other = guide.steps[otherId - 1]?.title ?? `模块 ${otherId}`;
      const relation =
        e.from === id && e.to !== id ? "下游" : e.to === id && e.from !== id ? "上游" : "自关联";
      return `- ${relation}：${other}（${e.label}，${e.verified ? "源码匹配" : "AI 推断"}）`;
    });
  const files = current.files.flatMap((f) =>
    f.notes.map((n) => `- ${f.path}:${n.line}${n.endLine && n.endLine > n.line ? `-${n.endLine}` : ""}`),
  );
  return [
    `请用一个具体例子，讲讲「${current.title}」接收什么、交给谁，为什么要单独拆出来？`,
    `导读标题：${guide.title}`,
    `模块职责：${current.summary}`,
    "关键文件行号：",
    ...files,
    "上下游模块：",
    ...edges,
  ]
    .join("\n")
    .slice(0, LIMIT);
}

function initialView(guide: CodeGuide, position: CodeGuidePosition): View {
  const hasArch = !!guide.architecture;
  const allowed = (v: View | undefined): v is View => !!v && (hasArch || !ARCH_ONLY.has(v));
  if (allowed(position.view)) return position.view;
  if (allowed(guide.initialView)) return guide.initialView;
  return hasArch ? "graph" : "source";
}

export function GuideViews({
  guide,
  position: current,
  active,
  binding,
  learning,
  onPosition,
  onQuote,
  onMap,
}: Props) {
  const position: CodeGuidePosition = { ...guide.progress, ...current };
  const [returnView, setReturnView] = useState<View | null>(null);
  const panelId = useId();
  const hasArch = !!guide.architecture;
  const view = initialView(guide, position);
  const visible = (v: View) => hasArch || !ARCH_ONLY.has(v);

  // 统一从这里落位：合并传入字段以保留学习/图表状态；仅在显式保留且未切换 step/file/view 时保留行号
  const apply = (next: CodeGuidePosition, keepLine = false) => {
    const targetView = next.view ?? view;
    const pos: CodeGuidePosition = { ...position, ...next, view: targetView };
    const moved = pos.step !== position.step || pos.file !== position.file;
    const switched = moved || targetView !== view;
    if (!keepLine || (switched && next.line === undefined)) delete pos.line;
    pos.folded = moved ? [] : pos.folded ?? position.folded;
    onPosition(pos);
  };
  const handlePosition = (next: CodeGuidePosition) => apply(next, true);
  const switchView = (next: View) => {
    if (!visible(next) || next === view) return;
    setReturnView(null);
    apply({ ...position, view: next });
  };
  const handleSource = (step: number, file: number, note: number, line?: number, before?: boolean) => {
    if (view !== "source") setReturnView(view);
    apply(
      { ...position, view: "source", mode: before === true ? "before" : "diff", step, file, note, line },
      line !== undefined,
    );
  };
  const handleAsk = (step: number) => onQuote(askQuote(guide, step));
  // 交给面板的位置带正确的 view；仅源码视图保留行号
  const panelPosition: CodeGuidePosition = { ...position, view };
  if (view !== "source") delete panelPosition.line;

  const primary = PRIMARY.filter((v) => visible(v.key));
  const more = MORE.filter((v) => visible(v.key));
  const extra = more.find(v => v.key === view);
  if (extra) primary.push(extra);
  const currentLabel = LABELS.get(view) ?? "源码导读";
  const returnLabel = returnView && view === "source" && returnView !== "source" ? `返回${LABELS.get(returnView)}` : null;

  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = bar.current;
    if (!active || !strip) return;
    const keepVisible = () => {
      const selected = strip.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!selected) return;
      const row = strip.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.right > row.right) strip.scrollLeft += item.right - row.right;
      else if (item.left < row.left) strip.scrollLeft += item.left - row.left;
    };
    keepVisible();
    const observer = new ResizeObserver(keepVisible);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [active, view]);

  const panel = () => {
    const shared = {
      guide,
      position: panelPosition,
      active,
      onPosition: handlePosition,
      onSource: handleSource,
      onQuote,
      binding,
      learning,
    };
    switch (view) {
      case "source":
        return <CodeGuideReader {...shared} />;
      case "graph":
      case "flow":
        return <ArchitecturePanel {...shared} onAsk={handleAsk} />;
      case "learn":
        return <LearnPanel {...shared} learning={learning} binding={binding} />;
      case "sequence":
      case "data":
        return <TracePanel {...shared} />;
      case "er":
        return <DatabasePanel {...shared} />;
      default:
        return <DependenciesPanel {...shared} />;
    }
  };

  return (
    <div className={css.root} data-view={view} data-active={active ? "true" : "false"}>

      <ToolToolbar className={css.bar} density="inherit" actions={
        <>
          <Menu.Root>
            <Menu.Trigger render={<IconButton aria-label="更多视图" title="更多视图" />}>
              <Ellipsis aria-hidden />
            </Menu.Trigger>
            <Menu.Content aria-label="更多视图" positioner={{ align: "end" }}>
              {more.map(({ key, label, icon: Icon }) => (
                <Menu.Item key={key} aria-current={key === view ? "page" : undefined} onClick={() => switchView(key)}>
                  <Icon aria-hidden />{label}
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Root>
          {onMap && (
            <IconButton type="button" aria-label="知识地图" title="知识地图" onClick={onMap}>
              <MapIcon aria-hidden />
            </IconButton>
          )}
        </>
      }>
        {returnLabel && (
          <Button type="button" variant="ghost" className={css.back} aria-label={returnLabel}
            title={returnLabel} onClick={() => returnView && switchView(returnView)}>
            <ArrowLeft aria-hidden /><span>{returnLabel}</span>
          </Button>
        )}
        <ToolTabs ref={bar} label="导读视图" className={css.switcher}>
          {primary.map(({ key, label, icon: Icon }) => (
            <ToolTabButton key={key} aria-controls={panelId} selected={view === key}
              aria-label={label} title={label} onClick={() => switchView(key)}>
              <Icon aria-hidden /><span>{label}</span>
            </ToolTabButton>
          ))}
        </ToolTabs>
      </ToolToolbar>
      {guide.analysis?.incomplete && PARTIAL_VIEWS.has(view) && (
        <p className={css.partial} role="status">部分分析未完成，以下仅显示已确认的内容。</p>
      )}
      <ToolPanel id={panelId} label={currentLabel} className={css.pane} data-category={view} data-active={active}>
        <LazyErrorBoundary key={view}>
          <Suspense fallback={<div className={css.status} role="status">正在加载视图…</div>}>
            {panel()}
          </Suspense>
        </LazyErrorBoundary>
      </ToolPanel>
    </div>
  );
}

export default GuideViews;

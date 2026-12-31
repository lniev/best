import { Button } from "@best/ui/button";
import { Input } from "@best/ui/input";
import { OverlayScope } from "@best/ui/overlay-scope";
import {
  BookOpen, CalendarDays, Check, CircleAlert, CircleStop, CodeXml, Files, ShieldQuestion,
  MessagesSquare, PanelsTopLeft, ScanEye, RotateCcw, Settings2, ShieldCheck, SlidersHorizontal, Terminal,
} from "lucide-react";
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { EveronMark } from "../../brand";
import { ManagementFilters, ManagementSelect } from "../management";
import { VisualCheck } from "./visual-check";
import { FeedbackState } from "../feedback";
import { ChatActivityGroup } from "../../chat/_components/chat-activity";
import { ChatQuestion, ChatReplyMeta, ReplyProgress } from "../../chat/_components/message-view";
import { ChatPreview, chatStates as states, previewTool, type Execution } from "./chat-preview";
import { ManagementPreview } from "./management-preview";
import { NavigationPreview } from "./navigation-preview";
import { ComponentPreview } from "./component-preview";
import { WorkdayPreview } from "./workday-preview";
import styles from "./design-preview.module.css";

const ToolsPreview = lazy(() => import("./tools-preview").then(module => ({ default: module.ToolsPreview })));
const LearningPreview = lazy(() => import("./learning-preview"));
const ChoicesPreview = lazy(() => import("./choices-preview"));
const FilesPreview = lazy(() => import("./files-preview"));
const FeedbackPreview = lazy(() => import("./feedback-preview"));

const sections = {
  workbench: { label: "工作台示例", title: "审批面板适配", Icon: Terminal },
  components: { label: "基础组件", title: "会话操作", Icon: Terminal },
  chat: { label: "聊天", title: "聊天与执行过程", Icon: MessagesSquare },
  navigation: { label: "导航与面板", title: "工作区导航", Icon: PanelsTopLeft },
  management: { label: "管理页面", title: "设置与扩展", Icon: Settings2 },
  workday: { label: "今日与资料", title: "今日工作台与资料空间", Icon: CalendarDays },
  tools: { label: "开发工具", title: "文件、代码与运行工具", Icon: CodeXml },
  learning: { label: "导读与学习", title: "代码导读、架构与复习", Icon: BookOpen },
  choices: { label: "选择与定位", title: "对话工具与消息定位", Icon: SlidersHorizontal },
  files: { label: "文件与产物", title: "文件、附件与交互预览", Icon: Files },
  feedback: { label: "授权与反馈", title: "审批、插件与状态反馈", Icon: ShieldCheck },
  audit: { label: "视觉检查", title: "视觉检查", Icon: ScanEye },
} as const;
type PreviewSection = keyof typeof sections;
const sectionOptions = (Object.keys(sections) as PreviewSection[]).map(value => ({
  value, label: sections[value].label,
}));

const themes = { inherit: "跟随工作台", light: "浅色", dark: "深色" };
const densities = { compact: "紧凑", standard: "标准", comfortable: "宽松" };
const widths = { auto: "自适应", medium: "520 px", narrow: "360 px" };
function Options<T extends string>({
  label, options, value, change,
}: {
  label: string;
  options: Record<T, string>;
  value: T;
  change: (id: T) => void;
}) {
  return (
    <div className={styles.field}>
      <span>{label}</span>
      <ManagementFilters label={label} value={value} onChange={change}
        options={(Object.keys(options) as T[]).map(key => ({ value: key, label: options[key] }))} />
    </div>
  );
}

const steps = [
  "读取布局配置", "搜索审批组件", "检查侧栏宽度", "调整按钮间距",
  "运行类型检查", "验证宽屏布局", "验证窄屏布局",
];

function ExecutionSample({ state, change }: { state: Execution; change: (next: Execution) => void }) {
  const [query, setQuery] = useState("");
  const complete = state === "completed";
  if (state === "approval") {
    return (
      <div className={styles.approval}>
        <strong className={styles.warning}><ShieldQuestion aria-hidden />允许执行检查？</strong>
        <code>pnpm run typecheck</code>
        <div className={styles.actions}>
          <Button variant="outline" onClick={() => change("stopped")}>拒绝</Button>
          <Button onClick={() => change("completed")}>允许本次</Button>
        </div>
      </div>
    );
  }
  const tool = previewTool(state);
  if (tool || state === "processing") {
    return (
      <div className={styles.statusRow}>
        {tool ? (
          <ChatActivityGroup steps={[{ ...tool, state: "running" }]} defaultOpen={false}>
            <p className={styles.quiet}>{tool.name}</p>
          </ChatActivityGroup>
        ) : <ReplyProgress />}
        <Button variant="outline" onClick={() => change("stopped")}>停止</Button>
      </div>
    );
  }
  if (state === "stopped" || state === "failed") {
    const failed = state === "failed";
    const Icon = failed ? CircleAlert : CircleStop;
    return (
      <div className={styles.statusRow}>
        <span className={failed ? styles.danger : styles.quiet}>
          <Icon aria-hidden />
          {failed ? "检查失败，预览服务未响应" : "检查已停止"}
        </span>
        <Button variant="outline" onClick={() => change("approval")}>
          {failed ? "重试" : "重新检查"}
        </Button>
      </div>
    );
  }
  const rows = steps.filter(step => step.includes(query.trim()));
  return (
    <>
      <ChatActivityGroup
        defaultOpen={false}
        steps={steps.map(label => ({
          label,
          state: !complete && label === steps.at(-1) ? "failed" : "completed",
        }))}
      >
        <div className={styles.log}>
          <Input type="search" aria-label="筛选示例步骤" placeholder="筛选步骤" value={query}
            onChange={event => setQuery(event.currentTarget.value)} />
          {rows.map(step => {
            const failed = !complete && step === steps.at(-1);
            const Icon = failed ? CircleAlert : Check;
            return (
              <div key={step} className={styles.row}>
                <Icon aria-hidden className={failed ? styles.danger : styles.success} />
                {step}
                <span className={failed ? styles.danger : styles.quiet}>{failed ? "失败" : "已完成"}</span>
              </div>
            );
          })}
          {!rows.length && <p className={styles.quiet}>没有匹配的步骤</p>}
        </div>
      </ChatActivityGroup>
      <p className={styles.reply}>
        {complete ? "宽屏与窄屏检查均已通过，审批按钮完整可见。"
          : "宽屏检查已通过。窄屏下，审批按钮仍有一部分被遮挡。"}
      </p>
      <div className={styles.actions}>
        {complete
          ? <span className={styles.success}><Check aria-hidden />全部通过</span>
          : <Button onClick={() => change("approval")}>重试失败步骤</Button>}
      </div>
    </>
  );
}

const colors = [
  ["主背景", "surface-canvas"], ["侧栏", "surface-sidebar"], ["浮层", "surface-elevated"],
  ["选中", "surface-selected"], ["主文字", "text-primary"], ["辅助文字", "text-muted"],
  ["品牌", "brand"], ["进行中", "progress"], ["成功", "success"], ["警告", "warning"],
  ["失败", "danger"], ["聚焦", "focus"], ["品牌背景", "surface-brand"], ["品牌文字", "brand-title"],
  ["链接", "link"], ["输入边界", "border-input"],
] as const;
const typography = [
  ["页面标题", "title"], ["区块标题", "section"], ["聊天正文", "chat"],
  ["普通正文", "body"], ["操作文字", "control"], ["辅助文字", "caption"], ["const ready = true", "code"],
] as const;

// Measure the example itself. At high zoom even the 360 px preset can shrink.
function PreviewSize() {
  const output = useRef<HTMLSpanElement>(null);
  const [size, setSize] = useState("");
  useLayoutEffect(() => {
    const sample = output.current?.closest<HTMLElement>("[data-width]");
    if (!sample) return;
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(sample);
      const row = style.getPropertyValue("--ev-row-height").trim();
      setSize(`${sample.offsetWidth} px · 行高 ${row}`);
    });
    observer.observe(sample);
    return () => observer.disconnect();
  }, []);
  return <span ref={output}>{size}</span>;
}

function Reference() {
  const types = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState<string[]>([]);
  useLayoutEffect(() => {
    if (!types.current) return;
    setMetrics(Array.from(types.current.querySelectorAll("[data-font-role]"), node => {
      const { fontSize, lineHeight, fontWeight } = getComputedStyle(node);
      return `${fontSize} / ${lineHeight} · ${fontWeight}`;
    }));
  }, []);
  return (
    <div className={styles.reference}>
      <h2>语义色彩</h2>
      <div className={styles.swatches}>
        {colors.map(([name, token]) => (
          <div key={token} className={styles.swatch}>
            <i aria-hidden style={{ background: `var(--ev-${token})` }} />
            <span>{name}<code>--ev-{token}</code></span>
          </div>
        ))}
      </div>
      <h2>Agent 标识</h2>
      <div className={styles.accents}>
        {Array.from({ length: 8 }, (_, i) => (
          <span key={i} title={`--ev-avatar-${i + 1}`} style={{ color: `var(--ev-avatar-${i + 1})` }}>
            {i + 1}
          </span>
        ))}
        <code>--ev-avatar-1 … 8</code>
      </div>
      <h2>文字层级</h2>
      <p className={styles.quiet}>字号 / 行高 · CSS 字重。正文 400，控件 500，标题 600。</p>
      <div ref={types}>
        {typography.map(([label, token], index) => (
          <div key={token} className={styles.type}>
            <span data-font-role={token} style={{ font: `var(--ev-type-${token})` }}>{label}</span>
            <span className={styles.metrics}>{metrics[index]}</span>
            <code>--ev-type-{token}</code>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function DesignPreview({ light }: { light: boolean }) {
  const [section, setSection] = useState<PreviewSection>("workbench");
  const { title, Icon } = sections[section];
  const [theme, setTheme] = useState<keyof typeof themes>("inherit");
  const previewLight = theme === "inherit" ? light : theme === "light";
  const [density, setDensity] = useState<keyof typeof densities>("standard");
  const [width, setWidth] = useState<keyof typeof widths>("auto");
  const [state, setState] = useState<Execution>("partial");
  const [revision, setRevision] = useState(0);
  const top = useRef<HTMLElement>(null);

  function reset() {
    setTheme("inherit");
    setDensity("standard");
    setWidth("auto");
    setState("partial");
    setRevision(value => value + 1);
    top.current?.scrollTo({ top: 0 });
  }

  return (
    <section className={styles.page} aria-label="设计规范预览" ref={top}>
      <div className={styles.content}>
        <header className={styles.header}>
          <h1>设计规范</h1>
          <Button variant="ghost" size="sm" onClick={reset}>
            <RotateCcw aria-hidden />重置预览
          </Button>
        </header>
        <p className={styles.description}>仅预览本页效果，不改变工作台设置，也不会执行命令。</p>
        <div className={styles.tabs}>
          <ManagementFilters<PreviewSection> label="预览内容" value={section} onChange={setSection} options={sectionOptions} />
          <ManagementSelect aria-label="预览内容" value={section}
            onChange={event => setSection(event.target.value as PreviewSection)}>
            {sectionOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </ManagementSelect>
        </div>
        <div className={styles.controls}>
          <Options label="预览主题" options={themes} value={theme} change={setTheme} />
          <Options label="控件密度" options={densities} value={density} change={setDensity} />
          <Options label="预览宽度" options={widths} value={width} change={setWidth} />
          {(section === "workbench" || section === "chat") && <label className={styles.field}>
            执行状态
            <ManagementSelect value={state} onChange={event => {
              setState(event.target.value as Execution);
              setRevision(value => value + 1);
            }}>
              {Object.entries(states).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </ManagementSelect>
          </label>}
        </div>
        <OverlayScope data-design-preview="" light={previewLight}
          density={density} className={styles.preview}>
          <div className={styles.stage}>
            <div className={styles.sample} data-width={width}>
              <div className={styles.toolbar}>
                <Icon aria-hidden />{title}
                <PreviewSize key={density} />
              </div>
              {section === "audit" && <VisualCheck key={revision} light={previewLight} />}
              {section === "feedback" && (
                <Suspense fallback={<FeedbackState tone="loading" title="正在打开授权与反馈…" />}>
                  <FeedbackPreview key={revision} />
                </Suspense>
              )}
              {section === "files" && (
                <Suspense fallback={<FeedbackState tone="loading" title="正在打开文件与产物…" />}>
                  <FilesPreview key={revision} />
                </Suspense>
              )}
              {section === "choices" && (
                <Suspense fallback={<FeedbackState tone="loading" title="正在打开对话工具…" />}>
                  <ChoicesPreview key={revision} />
                </Suspense>
              )}
              {section === "learning" && (
                <Suspense fallback={<FeedbackState tone="loading" title="正在打开导读…" />}>
                  <LearningPreview key={revision} />
                </Suspense>
              )}
              {section === "tools" && (
                <Suspense fallback={<FeedbackState tone="loading" title="正在打开开发工具…" />}>
                  <ToolsPreview key={revision} />
                </Suspense>
              )}
              {section === "workday" && <WorkdayPreview key={revision} />}
              {section === "management" && <ManagementPreview key={revision} />}
              {section === "navigation" && <NavigationPreview key={revision} />}
              {section === "components" && <ComponentPreview key={revision} />}
              {section === "chat" && <ChatPreview key={revision} state={state} change={setState} />}
              {section === "workbench" &&
                <div className={styles.conversation}>
                <ChatQuestion content="检查审批按钮在窄窗口下的显示。" />
                <ChatReplyMeta agent="Everon Cloud" icon={<EveronMark />} />
                <div aria-live="polite">
                  <ExecutionSample key={revision + state} state={state} change={setState} />
                </div>
              </div>}
            </div>
          </div>
          <Reference />
        </OverlayScope>
      </div>
    </section>
  );
}

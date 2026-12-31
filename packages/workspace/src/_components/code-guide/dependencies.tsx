import { Button, IconButton } from "@best/ui/button";
import { ManagementSelect } from "../management";
import { ToolToolbar } from "../tool-panel";
import { useEffect, useId, useMemo, useRef } from "react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  GitBranch,
  MessageSquarePlus,
  MessageSquareText,
  Network,
} from "lucide-react";
import { locationOf, modulesOf, type ModuleView, type Relation } from "./dependencies-model";
import Comparison, { comparisonIndex } from "./dependencies-comparison";
import css from "./dependencies.module.css";

type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  onPosition(next: CodeGuidePosition): void;
  onSource(step: number, file: number, note: number, line?: number, before?: boolean): void;
  onQuote(text: string): void;
};

const MAX_CONTEXT = 3200;

const KIND_LABEL: Record<Relation["kind"], string> = {
  import: "import",
  export: "export",
  dynamic: "动态导入",
  require: "require",
  type: "类型",
};

const STATUS_LABEL: Record<Relation["status"], string> = {
  added: "新增",
  removed: "移除",
  same: "不变",
  unknown: "未知",
};

const SOURCE_LABEL: Record<"turn" | "git", string> = {
  turn: "本轮修改前",
  git: "Git 基线",
};

type SourceInfo = { step: number; file: number; path: string; title: string };

type Focus = {
  moduleIndex: number;
  target: string;
  kind: Relation["kind"];
  status: Relation["status"];
  line: number;
  oldLine?: number;
  before: boolean;
};

const clamp = (v: number, len: number) => Math.max(0, Math.min(v, Math.max(0, len - 1)));

function sourceOf(guide: CodeGuide, index: number): SourceInfo | undefined {
  const source = guide.analysis?.sources?.[index];
  if (!source) return undefined;
  const step = source.step - 1;
  const file = source.file - 1;
  const target = guide.steps[step]?.files[file];
  if (!target) return undefined;
  return { step, file, path: target.path, title: guide.steps[step]?.title ?? `步骤 ${source.step}` };
}

function buildWholeQuote(guide: CodeGuide, model: ModuleView | undefined, view: "dependencies" | "changes"): string {
  const lines: string[] = [];
  lines.push("请结合本次代码导读，解释当前文件与其他文件的依赖关系及其影响，并说明这样设计是否合理：");
  lines.push("");
  if (model) {
    const info = sourceOf(guide, model.index);
    lines.push(`当前文件：${info?.path ?? model.path ?? "未知文件"}`);
    lines.push(`来源基线：${model.baseline ? SOURCE_LABEL[model.baseline] : "无基线"}`);
    const relations = view === "changes" ? model.relations : model.relations.filter((r) => !r.oldOnly);
    lines.push(`分析的引用关系共 ${relations.length} 项，导读内有 ${model.incoming.length} 个文件直接依赖当前文件。`);
    const outgoing = relations.map((r) => {
      const before = r.status === "removed" || r.oldOnly === true;
      const lineLabel =
        view === "changes" && !before && r.oldLine !== undefined
          ? r.oldLine !== r.line
            ? `旧行 ${r.oldLine}，新行 ${r.line}`
            : `新旧行 ${r.line}`
          : `${before ? "旧" : "新"}行 ${r.line}`;
      const status = view === "changes" ? `，${STATUS_LABEL[r.status]}` : "";
      return `${KIND_LABEL[r.kind]} ${r.target}（${lineLabel}${status}）`;
    });
    lines.push(`依赖列表：${outgoing.length ? outgoing.join("；") : "无"}`);
    const incoming = model.incoming
      .map((idx) => sourceOf(guide, idx)?.path)
      .filter((p): p is string => Boolean(p));
    lines.push(`导读内直接引用本文件的模块：${incoming.length ? incoming.join("、") : "无"}`);
  } else {
    lines.push("当前未选择依赖模块。");
  }
  const text = lines.join("\n");
  if (text.length <= MAX_CONTEXT) return text;
  const suffix = "\n…（已截断）";
  return text.slice(0, MAX_CONTEXT - suffix.length) + suffix;
}

function buildRelationQuote(guide: CodeGuide, focus: Focus): string {
  const info = sourceOf(guide, focus.moduleIndex);
  const file = info?.path ?? "未知文件";
  const lines: string[] = [];
  lines.push("请结合本次代码导读，解释下面这条依赖关系的来源、影响与潜在风险：");
  lines.push("");
  lines.push(`文件：${file}`);
  lines.push(
    `关系：${KIND_LABEL[focus.kind]} ${file} → ${focus.target}（${STATUS_LABEL[focus.status]}，${focus.before ? "旧" : "新"}行 ${focus.line}${
      focus.oldLine !== undefined && focus.oldLine !== focus.line ? `，旧行 ${focus.oldLine}` : ""
    }）`,
  );
  const loc = locationOf(guide, focus.moduleIndex, focus.line, focus.before);
  if (loc) {
    const target = guide.steps[loc.step]?.files[loc.file];
    const path = target?.path ?? file;
    const title = guide.steps[loc.step]?.title ?? `步骤 ${loc.step + 1}`;
    lines.push(`来源：步骤 ${loc.step + 1}「${title}」/ ${path} ${loc.before ? "旧" : "新"}行 ${loc.line}（${loc.before ? "旧版本" : "新版本"}）`);
  } else {
    lines.push(`来源：步骤 ${info ? info.step + 1 : "未知"} / ${file} 行 ${focus.line}（片段外）`);
  }
  const text = lines.join("\n");
  return text.length > MAX_CONTEXT ? text.slice(0, MAX_CONTEXT) : text;
}

function Jump({
  guide,
  moduleIndex,
  line,
  before,
  active,
  onSource,
}: {
  guide: CodeGuide;
  moduleIndex: number;
  line: number;
  before: boolean;
  active: boolean;
  onSource: Props["onSource"];
}) {
  const loc = locationOf(guide, moduleIndex, line, before);
  const path = sourceOf(guide, moduleIndex)?.path;
  if (!loc) {
    const label = `${path ?? "文件"} ${before ? "旧" : "新"}行 ${line}，片段外`;
    return (
      <span className={css.jumpOff} title={label} aria-label={label}>
        {before ? "旧" : "新"}行 {line} · 片段外
      </span>
    );
  }
  const label = `跳转到 ${path ?? "文件"} ${before ? "旧" : "新"}行 ${line}`;
  return (
    <Button
      type="button" variant="outline"
      className={css.jump}
      disabled={!active}
      title={label}
      aria-label={label}
      onClick={() => {
        if (!active) return;
        onSource(loc.step, loc.file, loc.note, loc.line, loc.before);
      }}
    >
      {before ? "旧" : "新"}行 {line}
    </Button>
  );
}

export default function DependenciesPanel({ guide, position, active, onPosition, onSource, onQuote }: Props) {
  const selectId = useId();
  const modules = useMemo(() => modulesOf(guide), [guide]);
  const view: "dependencies" | "changes" = position.view === "changes" ? "changes" : "dependencies";

  const currentIndex =
    modules.length === 0
      ? -1
      : view === "changes"
        ? comparisonIndex(modules, position.dependency)
        : clamp(position.dependency ?? 0, modules.length);
  const current = currentIndex >= 0 ? (modules[currentIndex] ?? undefined) : undefined;
  const currentInfo = current ? sourceOf(guide, current.index) : undefined;
  const mainRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = mainRef.current;
    if (el) el.scrollTop = 0;
  }, [currentIndex]);

  const openModule = (index: number) => {
    if (!active) return;
    if (index < 0 || index >= modules.length) return;
    onPosition({ ...position, dependency: index });
  };

  const activeRelations = current ? current.relations.filter((r) => (view === "changes" ? true : !r.oldOnly)) : [];

  if (modules.length === 0) {
    return (
      <div className={css.panel} data-active={active ? "true" : "false"} data-view={view}>
        <section className={css.empty} aria-label="暂无依赖分析">
          <Network size={18} className={css.emptyIcon} aria-hidden="true" />
          <p className={css.emptyText}>
            {guide.analysis?.incomplete
              ? "本次导读未能完成依赖分析，请缩小文件范围后重试。"
              : "本次导读还没有依赖分析数据。生成包含导入/导出关系的源码片段后，这里会展示模块依赖与变化对比。"}
          </p>
        </section>
      </div>
    );
  }

  const focusOf = (moduleIndex: number, r: Relation): Focus => ({
    moduleIndex,
    target: r.target,
    kind: r.kind,
    status: r.status,
    line: r.line,
    oldLine: r.oldLine,
    before: r.status === "removed" || r.oldOnly === true,
  });

  const askRelation = (moduleIndex: number, r: Relation) => {
    if (!active) return;
    onQuote(buildRelationQuote(guide, focusOf(moduleIndex, r)));
  };

  const askWhole = () => {
    if (!active) return;
    onQuote(buildWholeQuote(guide, current, view));
  };

  const relationRow = (m: ModuleView, r: Relation, key: string) => {
    const destinationValid = r.destination !== undefined && modules.some((x) => x.index === r.destination);
    const destinationPath = destinationValid ? sourceOf(guide, r.destination as number)?.path ?? r.target : r.target;
    const oldOnly = r.oldOnly === true;
    const focus = focusOf(m.index, r);
    const rowPath = sourceOf(guide, m.index)?.path ?? m.path;
    const askLine = focus.before && focus.oldLine !== undefined ? focus.oldLine : focus.line;
    const askLabel = `追问 ${rowPath} → ${r.target} ${focus.before ? "旧" : "新"}行 ${askLine}`;
    return (
      <li key={key} className={css.rel} data-status={r.status}>
        <div className={css.relHead}>
          <span className={css.kind} data-kind={r.kind}>
            {KIND_LABEL[r.kind]}
          </span>
          {destinationValid && r.destination !== m.index ? (
            <Button
              type="button" variant="link"
              className={css.targetLink}
              disabled={!active}
              title={`打开 ${destinationPath}`}
              aria-label={`切换到模块 ${destinationPath}`}
              onClick={() => openModule(r.destination as number)}
            >
              {r.target}
            </Button>
          ) : (
            <span className={css.target} title="目标未收录在导读文件中">
              {r.target}
            </span>
          )}
          {view === "changes" ? (
            <span className={css.status} data-status={r.status}>
              {STATUS_LABEL[r.status]}
            </span>
          ) : null}
          <IconButton
            type="button"
            className={css.iconBtn}
            disabled={!active}
            title={askLabel}
            aria-label={askLabel}
            onClick={() => askRelation(m.index, r)}
          >
            <MessageSquareText size={13} aria-hidden="true" />
          </IconButton>
        </div>
        <div className={css.relFoot}>
          {view === "changes" ? (
            oldOnly ? (
              <Jump guide={guide} moduleIndex={m.index} line={r.oldLine ?? r.line} before active={active} onSource={onSource} />
            ) : (
              <>
                {r.oldLine !== undefined ? (
                  <Jump guide={guide} moduleIndex={m.index} line={r.oldLine} before active={active} onSource={onSource} />
                ) : (
                  <span className={css.dash}>旧行 —</span>
                )}
                {r.status !== "removed" ? (
                  <Jump guide={guide} moduleIndex={m.index} line={r.line} before={false} active={active} onSource={onSource} />
                ) : (
                  <span className={css.dash}>新行 —</span>
                )}
              </>
            )
          ) : (
            <Jump
              guide={guide}
              moduleIndex={m.index}
              line={r.oldOnly === true ? r.oldLine ?? r.line : r.line}
              before={r.status === "removed" || r.oldOnly === true}
              active={active}
              onSource={onSource}
            />
          )}
        </div>
      </li>
    );
  };

  const fileList = (m: ModuleView, relations: Relation[]) => (
    <ul className={css.rels}>
      {relations.length === 0 ? (
        <li className={css.muted}>{view === "changes" ? "该模块没有解析到依赖关系。" : "该模块没有解析到当前依赖关系。"}</li>
      ) : (
        relations.map((r, i) => relationRow(m, r, `${m.index}:${i}:${r.target}:${r.line}:${r.status}:${r.oldOnly ? "o" : "n"}`))
      )}
    </ul>
  );

  return (
    <div className={css.panel} data-active={active ? "true" : "false"} data-view={view}>
      <ToolToolbar density="inherit" className={css.head}>
        <label className={css.pickLabel} htmlFor={selectId}>
          文件（{modules.length}）
        </label>
        <ManagementSelect
          id={selectId}
          className={css.select}
          value={currentIndex}
          disabled={!active || modules.length === 0}
          aria-label="选择导读文件模块"
          onChange={(e) => openModule(Number(e.target.value))}
        >
          {modules.map((m) => {
            const info = sourceOf(guide, m.index);
            return (
              <option key={m.index} value={m.index}>
                {info?.path ?? m.path ?? `模块 ${m.index}`}（{m.relations.filter((r) => !r.oldOnly).length} 依赖 / {m.incoming.length} 被依赖）
              </option>
            );
          })}
        </ManagementSelect>
      </ToolToolbar>

      <div ref={mainRef} className={css.main}>
        {view === "changes" ? (
          current ? (
            <Comparison
              modules={modules}
              current={current}
              active={active}
              onOpen={openModule}
              renderRow={relationRow}
            />
          ) : null
        ) : (
          <div className={css.flow}>
            <section className={css.section} aria-label="来源：被谁依赖">
              <h4 className={css.sectionTitle}>
                <ArrowDownLeft size={13} aria-hidden="true" />
                被谁依赖 <span className={css.count}>{current?.incoming.length ?? 0}</span>
              </h4>
              {!current || current.incoming.length === 0 ? (
                <p className={css.muted}>在已分析的文件中未发现直接引用。</p>
              ) : (
                <ul className={css.links}>
                  {current.incoming.map((idx) => {
                    const info = sourceOf(guide, idx);
                    if (!info) return null;
                    return (
                      <li key={idx}>
                        <Button
                          type="button" variant="ghost"
                          className={css.inLink}
                          disabled={!active}
                          title={`打开 ${info.path}`}
                          aria-label={`切换到来源模块 ${info.path}`}
                          onClick={() => openModule(idx)}
                        >
                          <span className={css.path}>{info.path}</span>
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <ArrowRight size={14} className={css.flowArrow} aria-hidden="true" />

            <section className={css.section} aria-label="当前模块">
              <h4 className={css.sectionTitle}>
                <GitBranch size={13} aria-hidden="true" />
                当前文件
              </h4>
              {current && currentInfo ? (
                <div className={css.currentCard}>
                  <code className={css.path}>{currentInfo.path}</code>
                  <span className={css.stepBadge}>{currentInfo.title}</span>
                  {current.partial ? <span className={css.partial}>部分依赖未识别</span> : null}
                </div>
              ) : (
                <p className={css.muted}>未选择有效模块。</p>
              )}
            </section>

            <ArrowRight size={14} className={css.flowArrow} aria-hidden="true" />

            <section className={css.section} aria-label="依赖：依赖了谁">
              <h4 className={css.sectionTitle}>
                <ArrowUpRight size={13} aria-hidden="true" />
                依赖了谁 <span className={css.count}>{activeRelations.length}</span>
              </h4>
              {current ? fileList(current, activeRelations) : <p className={css.muted}>当前文件没有解析到依赖关系。</p>}
            </section>
          </div>
        )}
        <p className={css.footNote}>关系只表示源码中的引用，不代表运行时执行顺序。</p>
      </div>

      <div className={css.draft}>
        <Button
          type="button" variant="outline"
          className={css.primaryBtn}
          disabled={!active}
          aria-label="追问 AI"
          title="将当前文件的依赖关系和准确行号发送到聊天框"
          onClick={askWhole}
        >
          <MessageSquarePlus size={13} aria-hidden="true" />
          <span>追问 AI</span>
        </Button>
      </div>
    </div>
  );
}

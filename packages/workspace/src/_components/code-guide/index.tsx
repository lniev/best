import { useId, useMemo, useState } from "react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Cog,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileJson,
  FileText,
  Globe,
  Hash,
  Quote,
} from "lucide-react";
import { Button } from "@best/ui/button";
import { ToolTabs, ToolTabButton } from "../tool-panel";
import { ManagementSelect } from "../management";
import { GuideCode } from "./surface";
import {
  buildQuote,
  buildRows,
  type GuideFile,
  type GuideRow,
  type GuideSelection,
  type Mode,
} from "./rows";
import {
  isNoteOpen,
  mapNotes,
  quoteNote,
  toggleFolded,
  type NoteMode,
} from "./inline-notes";
import css from "./reader.module.css";

type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  onPosition(value: CodeGuidePosition): void;
  onQuote(text: string): void;
  active: boolean;
};

const MAX_QUOTE_LENGTH = 6000;
const SOURCE_LABEL: Record<"turn" | "git", string> = {
  turn: "本轮变更",
  git: "Git 基线",
};
const NOTE_MODES: NoteMode[] = ["open", "closed", "hidden"];

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function dirName(path: string): string {
  const parts = path.split(/[\\/]/);
  parts.pop();
  return parts.join("/");
}

function defaultMode(file: GuideFile | undefined): Mode {
  if (!file?.before) return "after";
  if (file.before.code === "") return "diff";
  if (file.before.code === file.code) return "after";
  return "diff";
}

function noteModeOf(position: CodeGuidePosition): NoteMode {
  const value = position.annotations;
  return NOTE_MODES.includes(value as NoteMode) ? (value as NoteMode) : "open";
}

function foldedOf(position: CodeGuidePosition): number[] {
  const raw = position.folded;
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const n of raw) {
    if (Number.isInteger(n) && n >= 0 && !out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

function FileIcon({ path, size = 14 }: { path: string; size?: number }) {
  const ext = (path.split(".").at(-1) ?? "").toLowerCase();
  if (/^[cm]?[jt]sx?$/.test(ext)) return <FileCode2 size={size} aria-hidden="true" />;
  if (ext === "json" || ext === "jsonc") return <FileJson size={size} aria-hidden="true" />;
  if (ext === "html" || ext === "htm" || ext === "vue" || ext === "svg")
    return <Globe size={size} aria-hidden="true" />;
  if (ext === "css" || ext === "scss" || ext === "less" || ext === "md")
    return <Hash size={size} aria-hidden="true" />;
  if (ext === "py" || ext === "sh" || ext === "go" || ext === "rs" || ext === "java")
    return <Cog size={size} aria-hidden="true" />;
  if (ext === "txt") return <FileText size={size} aria-hidden="true" />;
  return <File size={size} aria-hidden="true" />;
}

// 隐藏/显示时折叠列表的基准含义随 annotations 变化：
// open 基准下 folded 记录“收起”的例外索引，closed 基准下记录“展开”的例外索引。
// 两者互为在 [0,count) 内的补集，因此翻转即可在改变基准时保持每条批注的展开/收起状态。
function flipExceptions(list: readonly number[], count: number): number[] {
  const set = new Set(list);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    if (!set.has(i)) out.push(i);
  }
  return out;
}

function ModeSwitch({
  mode,
  hasBefore,
  isNewFile,
  identical,
  onChange,
}: {
  mode: Mode;
  hasBefore: boolean;
  isNewFile: boolean;
  identical: boolean;
  onChange(mode: Mode): void;
}) {
  const options: { key: Mode; label: string }[] = [
    { key: "diff", label: "对比" },
    { key: "before", label: "改前" },
    { key: "after", label: "改后" },
  ];
  if (!hasBefore || identical) return null;
  return (
    <ToolTabs className={css.modes} label="查看方式">
      {options.map((opt) => (
        <ToolTabButton
          key={opt.key}
          selected={mode === opt.key}
          disabled={
            opt.key === "diff"
              ? !hasBefore || identical
              : opt.key === "before"
                ? !hasBefore || isNewFile
                : false
          }
          onClick={() => onChange(opt.key)}
        >
          {opt.label}
        </ToolTabButton>
      ))}
    </ToolTabs>
  );
}

/** 选择状态单元：以 guide/step/file/mode 为 key，切换时重置行选区与焦点；批注显示状态由父级 position 持有。 */
function GuideBody({
  file,
  fileIndex,
  fileCount,
  mode,
  onChangeMode,
  note,
  onNote,
  onQuote,
  active,
  annotations,
  folded,
  onAnnotations,
  onFolded,
  line,
}: {
  file: GuideFile;
  fileIndex: number;
  fileCount: number;
  mode: Mode;
  onChangeMode(mode: Mode): void;
  note: number;
  onNote(index: number): void;
  onQuote(text: string): void;
  active: boolean;
  annotations: NoteMode;
  folded: readonly number[];
  onAnnotations(mode: NoteMode): void;
  onFolded(folded: number[]): void;
  line?: number;
}) {
  const rows = useMemo<GuideRow[]>(() => buildRows(file, mode), [file, mode]);
  const notes = file.notes;
  const [selection, setSelection] = useState<GuideSelection | undefined>(undefined);
  const [focusKey, setFocusKey] = useState(0);
  const [askWarn, setAskWarn] = useState(false);

  const safeNote = clamp(note, 0, Math.max(0, notes.length - 1));
  const before = file.before;
  const isNewFile = !!before && before.code === "";
  const identical = !!before && before.code === file.code;
  const sourceLabel = before ? (SOURCE_LABEL[before.source] ?? before.source) : "源码";

  const mapped = useMemo(() => mapNotes(file, mode, rows), [file, mode, rows]);
  const mappedCount = mapped.reduce((sum, list) => sum + list.length, 0);
  const hasLine = line !== undefined && Number.isInteger(line) && line > 0;
  const lineInSnapshot =
    !hasLine ||
    (mode !== "before" || !!before) &&
      rows.some((r) =>
        mode === "before" ? r.oldLine === line : r.newLine === line,
      );

  const toggleNote = (index: number) => {
    // 单条切换只增删该批注索引，不影响其它批注。
    onFolded(toggleFolded(folded, index));
  };

  const selectNote = (index: number) => {
    setSelection(undefined);
    setFocusKey((k) => k + 1);
    setAskWarn(false);
    onNote(index);
  };

  const askNote = (index: number) => {
    if (!active) return;
    const oldLine =
      mode === "before"
        ? rows[mapped.findIndex((list) => list.includes(index))]?.oldLine
        : undefined;
    const text = quoteNote(file, index, oldLine);
    if (!text) {
      setAskWarn(true);
      return;
    }
    setAskWarn(false);
    onQuote(text);
  };

  const changeMode = (next: Mode) => {
    if (next === mode) return;
    if (next !== "after" && (!before || identical || (isNewFile && next === "before"))) return;
    onChangeMode(next);
  };

  const sel = selection && selection.to > selection.from ? selection : undefined;
  const quote = sel ? buildQuote(file, mode, safeNote, sel, rows) : undefined;
  const canQuote = active && !!quote;
  const badge = sel
    ? `${Math.max(1, sel.text.split("\n").length - (sel.text.endsWith("\n") ? 1 : 0))} 行`
    : null;

  let warn = "";
  if (sel && !quote) {
    if (sel.text.trim() === "") warn = "选区内没有可引用内容，请重新选择代码。";
    else if (sel.text.length > MAX_QUOTE_LENGTH) warn = "选区过长，请缩短选区后再引用。";
    else warn = "选区超出可引用范围，请重新选择代码后再引用。";
  }

  const allOpen =
    annotations !== "hidden" && notes.every((_, i) => isNoteOpen(annotations, folded, i));
  const allClosed =
    annotations !== "hidden" && notes.every((_, i) => !isNoteOpen(annotations, folded, i));
  const countLabel =
    mode === "before" && before
      ? mappedCount === 0
        ? "该版本没有对应批注"
        : mappedCount < notes.length
          ? `批注 ${notes.length}（已匹配 ${mappedCount}/${notes.length}）`
          : `批注 ${notes.length}`
      : `批注 ${notes.length}`;
  const hidden = annotations === "hidden";
  const modeToggleLabel = hidden ? "显示批注" : "隐藏批注";

  const fullPath = file.path;
  const label = fileName(fullPath);
  const dir = dirName(fullPath);

  return (
    <>
      <section className={css.codeCol} aria-label="代码">
        <div className={css.codeHead}>
          <div className={css.codeTop}>
            <div className={css.codeFile} title={fullPath}>
              <FileIcon path={fullPath} />
              <bdi>{dir && <span>{dir}/</span>}{label}</bdi>
            </div>
            <ModeSwitch
              mode={mode}
              hasBefore={!!before}
              isNewFile={isNewFile}
              identical={identical}
              onChange={changeMode}
            />
          </div>

          <div className={css.meta}>
            {isNewFile ? (
              <span className={css.added}>新增文件</span>
            ) : before ? (
              <span>{sourceLabel}</span>
            ) : (
              <span>源码</span>
            )}
            <span>
              第 {fileIndex + 1}/{Math.max(1, fileCount)} 个文件
            </span>
          </div>
        </div>
        <div className={css.toolbar} role="group" aria-label="批注工具">
          <span className={css.noteCount} title={countLabel}>
            {countLabel}
          </span>
          <div className={css.tools}>
            <Button variant="ghost"
              type="button"
              className={css.toolBtn}
              aria-pressed={hidden}
              aria-label={modeToggleLabel}
              title={modeToggleLabel}
              onClick={() => onAnnotations(hidden ? "open" : "hidden")}
            >
              {hidden ? (
                <Eye size={13} aria-hidden="true" />
              ) : (
                <EyeOff size={13} aria-hidden="true" />
              )}
              <span>{modeToggleLabel}</span>
            </Button>
            <Button variant="ghost"
              type="button"
              className={css.toolBtn}
              aria-pressed={allOpen}
              aria-label="全部展开"
              title="全部展开"
              disabled={mappedCount === 0 || hidden}
              onClick={() => onAnnotations("open")}
            >
              <ChevronsUpDown size={13} aria-hidden="true" />
              <span>全部展开</span>
            </Button>
            <Button variant="ghost"
              type="button"
              className={css.toolBtn}
              aria-pressed={allClosed}
              aria-label="全部收起"
              title="全部收起"
              disabled={mappedCount === 0 || hidden}
              onClick={() => onAnnotations("closed")}
            >
              <ChevronsDownUp size={13} aria-hidden="true" />
              <span>全部收起</span>
            </Button>
          </div>
        </div>
        <div className={css.code}>
          {mode === "before" && before && before.code === "" ? (
            <div className={css.editEmpty}>新增文件没有改前内容</div>
          ) : (
            <GuideCode
              file={file}
              mode={mode}
              rows={rows}
              note={safeNote}
              annotations={annotations}
              folded={folded}
              anchors={mapped}
              onSelectNote={selectNote}
              onSelection={setSelection}
              onToggle={toggleNote}
              onAsk={askNote}
              active={active}
              focusKey={focusKey}
              line={lineInSnapshot ? line : undefined}
            />
          )}
        </div>
        <div className={css.quoteFoot}>
          <Button variant="ghost"
            type="button"
            className={css.quoteBtn}
            disabled={!canQuote}
            aria-label="引用到聊天"
            title="引用到聊天"
            onClick={() => {
              if (canQuote && quote) onQuote(quote);
            }}
          >
            <Quote size={14} aria-hidden="true" />
            <span>引用选区到聊天</span>
            {badge ? <span className={css.badge}>{badge}</span> : null}
          </Button>
          {warn ? (
            <p className={css.quoteWarn} role={sel ? "alert" : undefined}>
              {warn}
            </p>
          ) : null}
          {hasLine && !lineInSnapshot ? (
            <p className={css.quoteWarn} role="status">
              第 {line} 行不在此快照中
            </p>
          ) : null}
          {askWarn ? (
            <p className={css.quoteWarn} role="alert">
              批注内容过长，无法生成引用。请缩短选区后再引用。
            </p>
          ) : null}
        </div>
        <div className={css.legend}>
          {mode === "diff" ? (
            <>
              <span>
                <i className={css.gAdd} />
                新增
              </span>
              <span>
                <i className={css.gDel} />
                移除
              </span>
              {hidden ? null : (
                <span>
                  <i className={css.gNote} />
                  关键代码
                </span>
              )}
            </>
          ) : (
            <span>
              {mode === "before" ? "改前 · 仅显示未改动代码的批注" : before ? "改后内容" : "源码"}
            </span>
          )}
          {hidden ? null : <span className={css.link}>点击代码行可定位批注</span>}
        </div>
        <div className={css.sr} aria-live="polite">
          {rows.length === 0 ? "没有可显示的内容" : `${rows.length} 行，${notes.length} 条批注`}
        </div>
      </section>
    </>
  );
}

export function CodeGuideReader({ guide, position, onPosition, onQuote, active }: Props) {
  const overviewId = useId();
  const [overviewOpen, setOverviewOpen] = useState(true);
  const steps = guide.steps ?? [];
  // Older guides and locally inferred guides only have explanations per step.
  // Keep the fallback within the authorized guide, never the task or its logs.
  const summary = guide.summary ?? guide.architecture?.summary;
  const overview = summary ? [summary] : [...new Set(steps.map((entry) => entry.summary))];
  const fileCount = new Set(steps.flatMap((entry) => entry.files.map((f) => f.path))).size;
  const stepIndex = clamp(position.step, 0, Math.max(0, steps.length - 1));
  const step = steps[stepIndex];
  const files = step?.files ?? [];
  const fileIndex = clamp(position.file, 0, Math.max(0, files.length - 1));
  const file = files[fileIndex];

  const rawMode: Mode =
    position.mode === "before" || position.mode === "after" ? position.mode : "diff";
  const hasBefore = !!file?.before;
  const isNewFile = hasBefore && file!.before!.code === "";
  const identical = hasBefore && file.before!.code === file.code;
  const mode: Mode =
    !hasBefore || identical
      ? "after"
      : rawMode === "before"
        ? isNewFile
          ? "after"
          : "before"
        : rawMode === "diff"
          ? "diff"
          : "after";
  const noteCount = file?.notes?.length ?? 0;
  const safeNote = clamp(position.note, 0, Math.max(0, noteCount - 1));
  const annotations = noteModeOf(position);
  const folded = foldedOf(position);

  const normalized = (): CodeGuidePosition => ({
    ...position,
    step: stepIndex,
    file: fileIndex,
    mode,
    note: safeNote,
    annotations,
    folded,
  });

  const changeMode = (next: Mode) => {
    if (next === mode) return;
    if (next !== "after" && (!hasBefore || identical || (isNewFile && next === "before"))) return;
    onPosition({ ...normalized(), mode: next, line: undefined });
  };

  const switchTo = (step: number, fileIdx: number) => {
    const nextFile = steps[step]?.files?.[fileIdx];
    onPosition({
      ...position,
      step,
      file: fileIdx,
      mode: defaultMode(nextFile),
      note: 0,
      annotations,
      folded: [],
      line: undefined,
    });
  };

  const goStep = (delta: number) => {
    const next = clamp(stepIndex + delta, 0, Math.max(0, steps.length - 1));
    if (next === stepIndex) return;
    switchTo(next, 0);
  };

  const selectStep = (index: number) => {
    if (index === stepIndex) return;
    switchTo(index, 0);
  };

  const selectFile = (index: number) => {
    if (index === fileIndex) return;
    switchTo(stepIndex, index);
  };

  const changeNote = (next: number) => {
    const note = clamp(next, 0, Math.max(0, noteCount - 1));
    // 记住点击的批注；若批注已收起则展开，不从 hidden 主动显示，也不退出 before。
    const nextFolded =
      annotations !== "hidden" && !isNoteOpen(annotations, folded, note)
        ? toggleFolded(folded, note)
        : folded;
    onPosition({ ...normalized(), note, folded: nextFolded, line: undefined });
  };

  const changeAnnotations = (next: NoteMode) => {
    // 非 hidden 模式切换基准时 folded 重置为空，保证“全部展开/收起”始终生效；
    // 进入 hidden 统一按 open 基准保存 folded（从 closed 进入则翻转当前展开例外），
    // 从 hidden 恢复直接回到 open 基准并保留 folded。
    if (next === "hidden") {
      const nextFolded = annotations === "closed" ? flipExceptions(folded, noteCount) : folded;
      onPosition({ ...normalized(), annotations: "hidden", folded: nextFolded });
      return;
    }
    if (annotations === "hidden") {
      onPosition({ ...normalized(), annotations: "open", folded });
      return;
    }
    onPosition({ ...normalized(), annotations: next, folded: [] });
  };

  const changeFolded = (next: number[]) => {
    const seen = new Set<number>();
    const clean: number[] = [];
    for (const n of next) {
      if (!Number.isInteger(n) || n < 0 || seen.has(n)) continue;
      seen.add(n);
      clean.push(n);
    }
    clean.sort((a, b) => a - b);
    onPosition({ ...normalized(), folded: clean });
  };

  const fileLabel = (index: number): string => {
    const f = files[index];
    if (!f) return "";
    const base = fileName(f.path);
    const dup = files.some((g, j) => j !== index && fileName(g.path) === base);
    return dup ? f.path : base;
  };

  const totalSteps = steps.length;
  const stepNo = totalSteps === 0 ? 0 : stepIndex + 1;

  return (
    <div className={css.root} data-guide-reader="">
      {overview.length > 0 && (
        <section className={css.overview} aria-label="导读概要">
          <Button variant="ghost"
            type="button"
            className={css.overviewToggle}
            aria-expanded={overviewOpen}
            aria-controls={overviewId}
            onClick={() => setOverviewOpen((open) => !open)}
          >
            <ChevronRight size={14} aria-hidden="true" />
            <strong>导读概要</strong>
            <span>{totalSteps} 个步骤 · {fileCount} 个文件</span>
          </Button>
          <div id={overviewId} className={css.overviewBody} hidden={!overviewOpen}>
            {overview.map((paragraph, i) => <p key={i}>{paragraph}</p>)}
          </div>
        </section>
      )}
      <div className={css.bar}>
        <nav className={css.rail} aria-label="实现步骤与相关文件">
          <div className={css.railWrap}>
            <p className={css.railTitle}>
              实现步骤 {stepNo}/{totalSteps}
            </p>
            <div className={css.steps} role="group" aria-label="实现步骤">
              {steps.map((s, i) => (
                <Button variant="ghost"
                  key={i}
                  type="button"
                  className={css.step}
                  aria-current={i === stepIndex ? "step" : undefined}
                  title={s.title}
                  onClick={() => selectStep(i)}
                >
                  <span className={css.seq} aria-hidden="true">
                    {i + 1}
                  </span>
                  <span className={css.stepText}>{s.title}</span>
                </Button>
              ))}
            </div>
            <p className={css.filesLabel}>相关文件 {files.length}</p>
            <div className={css.files} role="group" aria-label="相关文件">
              {files.map((f, i) => {
                const base = fileName(f.path);
                const dup = files.some((g, j) => j !== i && fileName(g.path) === base);
                return (
                  <Button variant="ghost"
                    key={i}
                    type="button"
                    className={css.file}
                    aria-pressed={i === fileIndex}
                    aria-label={f.path}
                    title={f.path}
                    onClick={() => selectFile(i)}
                  >
                    <FileIcon path={f.path} />
                    <span className={css.fileText}>
                      <span className={css.fileName}>{base}</span>
                      {dup ? <span className={css.fileDir}>{dirName(f.path)}</span> : null}
                    </span>
                    <span className={css.fileNum} aria-hidden="true">
                      {(f.notes ?? []).length}
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
        </nav>

        <div className={css.pickers}>
          <label className={css.picker}>
            <span>步骤</span>
            <ManagementSelect
              value={stepIndex}
              disabled={totalSteps <= 1}
              onChange={(e) => selectStep(Number(e.target.value))}
            >
              {steps.map((s, i) => (
                <option key={i} value={i}>
                  {i + 1}. {s.title}
                </option>
              ))}
            </ManagementSelect>
          </label>
          <label className={css.picker}>
            <span>文件</span>
            <ManagementSelect
              value={fileIndex}
              disabled={files.length <= 1}
              onChange={(e) => selectFile(Number(e.target.value))}
            >
              {files.map((f, i) => (
                <option key={i} value={i}>
                  {fileLabel(i)}
                </option>
              ))}
            </ManagementSelect>
          </label>
        </div>

        {step && file ? (
          <div className={css.main}>
            <header className={css.head}>
              <div className={css.headText}>
                <h2 className={css.stepTitle}>{step.title}</h2>
                {step.summary && !(overviewOpen && overview.includes(step.summary)) && (
                  <p className={css.summary}>{step.summary}</p>
                )}
              </div>
              <div className={css.headNav} role="group" aria-label="步骤切换">
                <Button variant="ghost"
                  type="button"
                  className={css.nav}
                  aria-label="上一步"
                  disabled={stepIndex <= 0}
                  onClick={() => goStep(-1)}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>上一步</span>
                </Button>
                <Button variant="ghost"
                  type="button"
                  className={css.nav}
                  aria-label="下一步"
                  disabled={stepIndex >= totalSteps - 1}
                  onClick={() => goStep(1)}
                >
                  <span>下一步</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </Button>
              </div>
            </header>
            <div className={css.body}>
              <GuideBody
                key={`${guide.id}:${stepIndex}:${fileIndex}:${mode}`}
                file={file}
                fileIndex={fileIndex}
                fileCount={files.length}
                mode={mode}
                onChangeMode={changeMode}
                note={safeNote}
                onNote={changeNote}
                onQuote={onQuote}
                active={active}
                annotations={annotations}
                folded={folded}
                onAnnotations={changeAnnotations}
                onFolded={changeFolded}
                line={
                  position.line === undefined
                    ? undefined
                    : Number.isInteger(position.line) && position.line > 0
                      ? position.line
                      : 0
                }
              />
            </div>
          </div>
        ) : (
          <div className={css.main}>
            <div className={css.editEmpty}>此导读没有可显示的内容</div>
          </div>
        )}
      </div>
    </div>
  );
}

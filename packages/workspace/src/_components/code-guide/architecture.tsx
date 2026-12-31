import { Button } from "@best/ui/button";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ManagementSelect } from "../management";
import { ToolToolbar } from "../tool-panel";
import { EvidenceBadge, EvidenceLegend, SourceActions } from "./architecture-parts";
import { useId, useState } from "react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import { ArchitectureDiagram } from "./architecture-diagram";
import { edgeLocation, resolveFlow, selectModule } from "./architecture-state";
import css from "./architecture.module.css";

type Edge = NonNullable<CodeGuide["architecture"]>["edges"][number];
type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  onPosition(next: CodeGuidePosition): void;
  onSource(step: number, file: number, note: number): void;
  onAsk(step: number): void;
};

const titleOf = (guide: CodeGuide, id: number) => guide.steps[id - 1]?.title ?? `模块 ${id}`;
const clamp = (v: number, len: number) => Math.max(0, Math.min(v, Math.max(0, len - 1)));

function SummaryBar({ summary }: { summary: string }) {
  const [folded, setFolded] = useState(false);
  return (
    <section className={css.summaryBar} data-folded={folded ? "true" : "false"}>
      <Button type="button" variant="ghost" className={css.foldBtn} aria-expanded={!folded} onClick={() => setFolded((v) => !v)}>
        <span className={css.foldTitle}>架构摘要</span>
        {folded ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
      </Button>
      {folded ? null : <p className={css.summaryText}>{summary}</p>}
    </section>
  );
}

type Detail = { guide: CodeGuide; step: number; file: number; note: number; edge: Edge | null; onSource: Props["onSource"]; onAsk: Props["onAsk"] };

function DetailPanel({ guide, step, file, note, edge, onSource, onAsk }: Detail) {
  const current = guide.steps[step];
  const targetFile = current?.files[file];
  const targetNote = targetFile?.notes[note];
  const endLine = targetNote?.endLine && targetNote.endLine > targetNote.line ? `-${targetNote.endLine}` : "";
  return (
    <section className={css.detail} aria-label="详情">
      <header className={css.detailHead}>
        <h3 className={css.detailTitle}>{current?.title}</h3>
        <SourceActions onSource={() => onSource(step, file, note)} onAsk={() => onAsk(step)} />
      </header>
      <p className={css.summary}>{current?.summary}</p>
      {edge ? (
        <div className={css.section}>
          <h4 className={css.sectionTitle}>调用关系</h4>
          <p className={css.edgeSummary}>
            <span className={css.edgeEndpoints}>{`${titleOf(guide, edge.from)} → ${titleOf(guide, edge.to)}`}</span>
            <span className={css.edgeLabelText}>{edge.label}</span>
            <EvidenceBadge verified={edge.verified} />
          </p>
          {edge.symbol ? (
            <p className={css.symbol}>
              <span className={css.symbolLabel}>涉及符号</span>
              <code className={css.code}>{edge.symbol}</code>
            </p>
          ) : null}
        </div>
      ) : null}
      {targetFile && targetNote ? (
        <div className={css.section}>
          <span className={css.location}>{`${targetFile.path}:${targetNote.line}${endLine}`}</span>
          <span className={css.noteTitle}>{targetNote.title}</span>
          <p className={css.evidenceBody}>{targetNote.body}</p>
        </div>
      ) : null}
    </section>
  );
}

export default function ArchitecturePanel({ guide, position, active, onPosition, onSource, onAsk }: Props) {
  const selectId = useId();
  const [selectedEdge, setSelectedEdge] = useState<number | null>(null);
  const architecture = guide.architecture;
  const edges = architecture?.edges ?? [];
  const flows = architecture?.flows ?? [];
  const mode = position.view === "flow" ? "flow" : "graph";
  const flow = resolveFlow(guide, position);
  const step = mode === "flow" ? flow.step : position.step;
  const flowFallback = mode === "flow" && !flow.steps.includes(position.step);

  if (!architecture) {
    return (
      <div className={css.panel} data-active={active ? "true" : "false"} data-view={mode}>
        <p className={css.panelEmpty}>这份导读没有架构信息</p>
      </div>
    );
  }

  const current = guide.steps[step];
  const file = clamp(flowFallback ? 0 : position.file, current?.files.length ?? 0);
  const note = clamp(flowFallback ? 0 : position.note, current?.files[file]?.notes.length ?? 0);

  // 选中边需同时匹配当前展示的模块与 position 的 step/file/note，否则视为陈旧。
  const selectedLocation = selectedEdge === null ? undefined : edgeLocation(guide, selectedEdge);
  const activeIndex =
    selectedEdge !== null &&
    selectedLocation &&
    edges[selectedEdge] &&
    selectedLocation.step === step &&
    selectedLocation.step === position.step &&
    selectedLocation.file === position.file &&
    selectedLocation.note === position.note
      ? selectedEdge
      : null;
  const activeEdge = activeIndex === null ? null : (edges[activeIndex] ?? null);

  const pickEdge = (edgeIndex: number) => {
    const loc = edgeLocation(guide, edgeIndex);
    if (!edges[edgeIndex] || !loc) return;
    setSelectedEdge(edgeIndex);
    onPosition(selectModule(position, loc.step, loc.file, loc.note));
  };
  const pickModule = (stepIndex: number) => {
    setSelectedEdge(null);
    onPosition(selectModule(position, stepIndex));
  };
  const changeFlow = (flowIndex: number) => {
    if (!flows[flowIndex]) return;
    const first = resolveFlow(guide, { ...position, flow: flowIndex }).steps[0] ?? 0;
    setSelectedEdge(null);
    onPosition({ ...selectModule(position, first), flow: flowIndex });
  };

  return (
    <div className={css.panel} data-active={active ? "true" : "false"} data-view={mode}>
      <div className={css.content}>
        {mode === "flow" ? (
          <div className={css.flowWrap}>
            <ToolToolbar density="inherit" className={css.flowPicker}>
              {flows.length > 1 ? (
                <>
                  <label className={css.flowLabel} htmlFor={selectId}>
                    流程
                  </label>
                  <ManagementSelect
                    id={selectId}
                    className={css.select}
                    value={flow.index}
                    onChange={(event) => changeFlow(Number(event.target.value))}
                  >
                    {flows.map((item, index) => (
                      <option key={index} value={index}>
                        {item.title}
                      </option>
                    ))}
                  </ManagementSelect>
                </>
              ) : (
                <span className={css.flowLabel}>{flows[flow.index]?.title ?? "流程"}</span>
              )}
            </ToolToolbar>
            <ol className={css.timeline}>
              {flow.steps.map((stepIndex, order) => {
                const prev = order > 0 ? flows[flow.index]?.steps[order - 1] : undefined;
                const edgeIndex =
                  prev === undefined ? -1 : edges.findIndex((e) => e.from === prev && e.to === stepIndex + 1);
                const edge = edgeIndex >= 0 ? edges[edgeIndex] : undefined;
                return (
                  <li key={order} className={css.timelineItem}>
                    {order > 0 ? (
                      <div className={css.edgeBetween}>
                        <span className={css.betweenArrow} aria-hidden="true">
                          ↓
                        </span>
                        {edge ? (
                          <>
                            <span className={css.betweenLabel}>{edge.label}</span>
                            <EvidenceBadge verified={edge.verified} />
                            <Button
                              type="button" variant="outline"
                              className={css.edgeEvidenceBtn}
                              aria-label={`查看调用关系 #${edgeIndex + 1} ${titleOf(guide, edge.from)} → ${titleOf(guide, edge.to)} ${edge.label}`}
                              aria-pressed={activeIndex === edgeIndex}
                              title={`调用关系 #${edgeIndex + 1}：${titleOf(guide, edge.from)} → ${titleOf(guide, edge.to)} ${edge.label}`}
                              onClick={() => pickEdge(edgeIndex)}
                            >
                              {`#${edgeIndex + 1}`}
                            </Button>
                          </>
                        ) : (
                          <EvidenceBadge verified={false} />
                        )}
                      </div>
                    ) : null}
                    <Button
                      type="button" variant="ghost"
                      className={css.stepBtn}
                      aria-label={`模块 ${guide.steps[stepIndex]?.title ?? ""}`}
                      aria-pressed={stepIndex === step}
                      onClick={() => pickModule(stepIndex)}
                    >
                      <span className={css.stepIndex}>{order + 1}</span>
                      <span className={css.stepTitle}>{guide.steps[stepIndex]?.title}</span>
                    </Button>
                  </li>
                );
              })}
            </ol>
          </div>
        ) : (
          <div className={css.graphWrap}>
            <SummaryBar summary={architecture.summary} />
            <div className={css.diagramArea}>
              <EvidenceLegend />
              <div className={css.diagram}>
                <ArchitectureDiagram
                  guide={guide}
                  position={position}
                  active={active}
                  onPosition={onPosition}
                  onNode={pickModule}
                  onEdge={pickEdge}
                  selectedEdge={activeIndex}
                />
              </div>
            </div>
            <details className={css.edgesBox} open>
              <summary className={css.edgesSummary}>调用关系</summary>
              <ol className={css.edgesList}>
                {edges.map((item, index) => (
                  <li key={index} className={css.edgeItem}>
                    <Button
                      type="button" variant="ghost"
                      className={css.edgeRow}
                      aria-pressed={activeIndex === index}
                      aria-label={`调用关系 #${index + 1} ${titleOf(guide, item.from)} → ${titleOf(guide, item.to)} ${item.label}`}
                      title={`调用关系 #${index + 1}：${titleOf(guide, item.from)} → ${titleOf(guide, item.to)} ${item.label}`}
                      onClick={() => pickEdge(index)}
                    >
                      <span className={css.edgeIndex} aria-hidden="true">
                        {`#${index + 1}`}
                      </span>
                      <span className={css.edgeEndpoints}>{`${titleOf(guide, item.from)} → ${titleOf(guide, item.to)}`}</span>
                      <EvidenceBadge verified={item.verified} />
                      <span className={css.edgeLabel}>{item.label}</span>
                    </Button>
                  </li>
                ))}
              </ol>
            </details>
          </div>
        )}
        <DetailPanel key={`${mode}:${guide.id}:${step}:${file}:${note}:${activeIndex ?? "none"}`} guide={guide} step={step} file={file} note={note} edge={activeEdge} onSource={onSource} onAsk={onAsk} />
      </div>
    </div>
  );
}

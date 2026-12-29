import { useEffect, useRef, type CSSProperties } from "react";
import { ArrowRight } from "lucide-react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import { traceHops, tracePosition, traceQuestion, type Hop } from "./trace-state";
import css from "./trace.module.css";

type Props = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  onPosition(next: CodeGuidePosition): void;
  onSource(step: number, file: number, note: number, line?: number, before?: boolean): void;
  onQuote(text: string): void;
};

type Mod = { id: number; title: string };

export function TracePanel({ guide, position, active, onPosition, onSource, onQuote }: Props) {
  const flows = guide.architecture?.flows ?? [];
  const flow = position.flow ?? 0;
  const flowIndex = Number.isInteger(flow) && flow >= 0 && flow < flows.length ? flow : 0;
  const hops = traceHops(guide, flowIndex);
  const rawHop = position.hop ?? 0;
  const hopIndex = Number.isInteger(rawHop) && rawHop >= 0 && rawHop < hops.length ? rawHop : 0;
  const hop: Hop | undefined = hops[hopIndex];
  const sequence = position.view === "sequence";
  const selectedBtnRef = useRef<HTMLButtonElement>(null);
  const seqScrollRef = useRef<HTMLDivElement>(null);
  const dataScrollRef = useRef<HTMLDivElement>(null);
  const seqHeadRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    const button = selectedBtnRef.current;
    if (!button) return;
    const container = sequence ? seqScrollRef.current : dataScrollRef.current;
    if (!container) return;
    const box = container.getBoundingClientRect();
    const target = button.getBoundingClientRect();
    const head = sequence ? seqHeadRef.current?.getBoundingClientRect().height ?? 0 : 0;
    const top = target.top - box.top - head;
    const bottom = target.bottom - box.top;
    if (top < 0) container.scrollTop += top;
    else if (bottom > container.clientHeight) container.scrollTop += bottom - container.clientHeight;
    const left = target.left - box.left;
    const right = target.right - box.left;
    if (left < 0) container.scrollLeft += left;
    else if (right > container.clientWidth) container.scrollLeft += right - container.clientWidth;
  }, [active, sequence, flowIndex, hopIndex, hops.length]);
  const selectFlow = (next: number) => {
    const first = traceHops(guide, next)[0];
    if (first) onPosition(tracePosition(position, next, first));
  };
  const selectHop = (next: Hop) => onPosition(tracePosition(position, flowIndex, next));
  const mods: Mod[] = [];
  const col = new Map<number, number>();
  for (const h of hops) {
    for (const id of [h.from, h.to]) {
      if (!col.has(id)) {
        col.set(id, mods.length);
        mods.push({ id, title: guide.steps[id]?.title ?? `模块 ${id + 1}` });
      }
    }
  }
  const cell = (i: number) => `calc(var(--col) * ${i + 0.5})`;

  const sequenceView = sequence && (
    <div key={flowIndex} className={css.seqScroll} ref={seqScrollRef}>
      <div className={css.seq} style={{ "--cols": mods.length } as CSSProperties}>
        <div className={css.seqHead} ref={seqHeadRef}>
          {mods.map((m) => (
            <div key={m.id} className={css.seqMod} title={m.title}><span>{m.title}</span></div>
          ))}
        </div>
        <div className={css.seqBody}>
          {mods.map((m, i) => (
            <span key={m.id} className={css.life} style={{ left: cell(i) }} aria-hidden="true" />
          ))}
          {hops.map((h, hi) => {
            const a = col.get(h.from) ?? 0;
            const b = col.get(h.to) ?? 0;
            const kind = h.edge?.verified ? "verified" : "inferred";
            const self = a === b;
            const [x1, x2] = a < b ? [a, b] : [b, a];
            const center = cell((a + b) / 2);
            const label = h.edge?.label ?? "待核实";
            const rawSymbol = h.edge?.symbol?.trim();
            const shortLabel =
              rawSymbol && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(rawSymbol)
                ? rawSymbol.endsWith("()")
                  ? rawSymbol
                  : `${rawSymbol}()`
                : label;
            const pressed = hi === hopIndex;
            return (
              <div key={hi} className={css.row} data-kind={kind}>
                <span
                  className={css.line}
                  data-kind={kind}
                  data-dir={a < b ? "right" : a > b ? "left" : "self"}
                  style={self ? { left: cell(a), width: "25px" } : { left: cell(x1), width: `calc(var(--col) * ${x2 - x1})` }}
                  aria-hidden="true"
                />
                <button
                  type="button"
                  ref={pressed ? selectedBtnRef : undefined}
                  className={css.hopBtn}
                  data-kind={kind}
                  aria-pressed={pressed}
                  aria-label={`第 ${hi + 1} 步 ${mods[a].title} → ${mods[b].title}`}
                  title={label}
                  onClick={() => selectHop(h)}
                  style={{ left: center }}
                >
                  <span className={css.num}>{hi + 1}</span>
                  <span className={css.label}>{shortLabel}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  const dataView = !sequence && (
    <div key={flowIndex} className={css.dataScroll} ref={dataScrollRef}>
      <ol className={css.dataList}>
        {hops.map((h, hi) => {
          const from = guide.steps[h.from]?.title ?? `模块 ${h.from + 1}`;
          const to = guide.steps[h.to]?.title ?? `模块 ${h.to + 1}`;
          const data = h.edge?.data;
          const result = h.edge?.result;
          const kind = h.edge?.verified ? "verified" : "inferred";
          const pressed = hi === hopIndex;
          const label = h.edge?.label ?? "待核实";
          return (
            <li key={hi} className={css.dataItem}>
              <button
                type="button"
                ref={pressed ? selectedBtnRef : undefined}
                className={css.card}
                data-kind={kind}
                aria-pressed={pressed}
                aria-label={`第 ${hi + 1} 步 ${from} → ${to}`}
                onClick={() => selectHop(h)}
              >
                <span className={css.cardHead}>
                  <span className={css.num}>{hi + 1}</span>
                  <span className={css.route}>{from} <ArrowRight size={12} aria-hidden="true" /> {to}</span>
                  <span className={css.badge} data-verified={h.edge?.verified ? "true" : "false"}>
                    {h.edge?.verified ? "源码匹配" : "AI 推断"}
                  </span>
                </span>
                <span className={css.label}>{label}</span>
                {data !== undefined && <span className={css.field}><b>输入与处理</b>{data}</span>}
                {result !== undefined && <span className={css.field}><b>输出</b>{result}</span>}
                {data === undefined && result === undefined && (
                  <span className={css.hint}>这份导读未说明输入和输出，可追问 AI。</span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );

  const from = hop ? guide.steps[hop.from]?.title ?? `模块 ${hop.from + 1}` : "";
  const to = hop ? guide.steps[hop.to]?.title ?? `模块 ${hop.to + 1}` : "";
  const target = hop?.target;
  const note = target ? guide.steps[target.step]?.files[target.file]?.notes[target.note] : undefined;
  const detailKey = [flowIndex, hopIndex, position.view].join(":");

  return (
    <div className={css.root} data-active={active ? "true" : "false"} data-view={sequence ? "sequence" : "data"}>
      <div className={css.top}>
        <select
          className={css.select}
          aria-label="选择流程"
          value={flowIndex}
          onChange={(e) => selectFlow(Number(e.target.value))}
        >
          {flows.map((f, i) => (
            <option key={i} value={i}>{f.title}</option>
          ))}
        </select>
        <span className={css.notice}>按导读推演，非运行记录</span>
      </div>
      <div className={css.legend}>
        <span><i className={css.solid} />源码匹配</span>
        <span><i className={css.dashed} />AI 推断</span>
      </div>
      {!hop ? (
        <p className={css.empty}>该流程暂无可推演的步骤。</p>
      ) : (
        <div className={css.body}>
          <section className={css.diagram} aria-label={sequence ? "时序图" : "数据流图"}>
            {sequenceView || dataView}
          </section>
          <aside className={css.detail} aria-label="步骤详情" key={detailKey}>
            <div className={css.detailHead}>
              <h3 className={css.title}>{from} → {to}</h3>
              <span className={css.badge}>第 {hopIndex + 1} 步</span>
              <span className={css.badge} data-verified={hop.edge?.verified ? "true" : "false"}>
                {hop.edge?.verified ? "源码匹配" : "AI 推断"}
              </span>
            </div>
            <div className={css.actions}>
              <button
                type="button"
                className={css.primaryBtn}
                aria-label="查看源码"
                disabled={!target}
                onClick={() => target && onSource(target.step, target.file, target.note)}
              >
                查看源码
              </button>
              <button
                type="button"
                className={css.primaryBtn}
                aria-label="追问 AI"
                onClick={() => onQuote(traceQuestion(guide, flowIndex, hop))}
              >
                追问 AI
              </button>
            </div>
            <div className={css.section}>
              <span className={css.sectionTitle}>步骤</span>
              <p className={css.text}>{hop.edge?.label ?? "待核实"}</p>
              {hop.edge?.symbol && <code className={css.code}>{hop.edge.symbol}</code>}
            </div>
            {hop.edge?.data !== undefined && (
              <div className={css.section}><span className={css.sectionTitle}>输入与处理</span><p className={css.text}>{hop.edge.data}</p></div>
            )}
            {hop.edge?.result !== undefined && (
              <div className={css.section}><span className={css.sectionTitle}>输出</span><p className={css.text}>{hop.edge.result}</p></div>
            )}
            {featureMissing(hop) && (
              <p className={css.hint}>这份导读未说明输入和输出，可追问 AI。</p>
            )}
            {target ? (
              <div className={css.section}>
                <span className={css.sectionTitle}>源码证据</span>
                <span className={css.where}>
                  {guide.steps[target.step]?.title} · {guide.steps[target.step]?.files[target.file]?.path}
                  {note ? (note.endLine !== undefined && note.endLine > note.line ? `:${note.line}-${note.endLine}` : `:${note.line}`) : ""}
                </span>
                {note && (
                  <p className={css.text}>
                    <strong>{note.title}</strong>{"\n"}{note.body}
                    {note.detail ? `\n${note.detail}` : ""}
                  </p>
                )}
              </div>
            ) : (
              <p className={css.hint}>暂无对应的源码批注位置。</p>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

function featureMissing(hop: Hop): boolean {
  return !hop.edge || (hop.edge.data === undefined && hop.edge.result === undefined);
}

export default TracePanel;
